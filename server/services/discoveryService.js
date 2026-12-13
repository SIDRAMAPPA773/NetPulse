const snmp = require('net-snmp');
const Device = require('../models/Device');
const Metric = require('../models/Metric');
const Alert = require('../models/Alert');
const DiscoveryJob = require('../models/DiscoveryJob');
const Setting = require('../models/Setting');
const Subnet = require('../models/Subnet');
const icmpProbe = require('../utils/icmpProbe');
const { probeServices } = require('../utils/tcpProbe');
const { resolveHostname } = require('../utils/dnsProbe');
const neighbourService = require('../utils/neighbourService');
const { identifyDevice } = require('../utils/deviceIdentification');
const { evaluateReachability } = require('../utils/multiMethodReachability');
const { Semaphore, createRateLimiter } = require('../utils/safety');
const { mapDiscoveredDevices } = require('../utils/discoveryResults');
const networkInterfaceService = require('../utils/networkInterfaceService');
const {
  parseAllowlist,
  getApprovedSubnetDiscoveryHosts,
  isEmergencyStopActive,
  setEmergencyStop,
} = require('../utils/networkSafety');
const {
  getNetworkAuthorizationPolicy,
  getEffectiveDiscoveryAuthorizationMode,
} = require('../utils/networkAuthorizationPolicy');
const { isFreshInterfaceAuthorization } = require('./interfaceAuthorizationService');
const { createSnmpSession, HARDWARE_OIDS } = require('../utils/snmpHardwareCollectors');
const { discoverSnmpInterfaces } = require('../utils/snmpHardwareCollectors');
const { encryptCredential } = require('../utils/snmpCredentialCrypto');
const { transitionDeviceHealth } = require('../utils/deviceHealthState');
const {
  findIdentityMatch,
  reconcileDeviceIdentity,
} = require('../utils/deviceReconciliation');
const socketService = require('./socketService');
const { normalizeMac } = require('../utils/neighbourService');

const DISCOVERY_CONCURRENCY = Number.isInteger(Number(process.env.DISCOVERY_MAX_CONCURRENCY))
  ? Math.min(16, Math.max(1, Number(process.env.DISCOVERY_MAX_CONCURRENCY)))
  : 8;
const DISCOVERY_RATE_PER_SECOND = Number.isInteger(Number(process.env.DISCOVERY_MAX_PROBES_PER_SECOND))
  ? Math.min(32, Math.max(1, Number(process.env.DISCOVERY_MAX_PROBES_PER_SECOND)))
  : 16;
const activeControllers = new Map();
const lastStartedAt = new Map();
const startingSubnets = new Set();

function isEnabled(value) {
  return value === true || value === 'true';
}

function discoveryFailure(message, status = 400, details = {}) {
  const error = new Error(message);
  error.statusCode = status;
  error.discovery = details;
  return error;
}

async function findRunningJob(subnetId) {
  if (!/^[a-f\d]{24}$/i.test(String(subnetId))) {
    const exists = await DiscoveryJob.exists({ subnet: subnetId, status: 'running' });
    return exists ? { status: 'running' } : null;
  }
  return DiscoveryJob.findOne({ subnet: subnetId, status: 'running' })
    .select('_id subnet cidr status totalHosts checkedHosts respondingHosts startedAt')
    .lean();
}

function identityConfidence({ macAddress, hostname, openPorts, snmpResponded, neighbourEntry }) {
  const signals = [
    Boolean(macAddress),
    Boolean(hostname),
    Boolean(openPorts?.length),
    Boolean(snmpResponded),
    Boolean(neighbourEntry),
  ].filter(Boolean).length;
  return {
    level: signals >= 4 ? 'high' : signals >= 2 ? 'medium' : 'low',
    signals,
  };
}

function emitDiscoveryProgress(progress) {
  try {
    socketService.getIO().to('admins').emit('discoveryProgress', progress);
  } catch (error) {
    if (error?.message !== 'Socket.io not initialized') throw error;
    console.warn('Discovery progress socket is unavailable; continuing with database progress persistence');
  }
}

function emitAdminEvent(event, payload) {
  try {
    socketService.getIO().to('admins').emit(event, payload);
  } catch (error) {
    if (error?.message !== 'Socket.io not initialized') throw error;
    console.warn(`Discovery ${event} socket is unavailable; continuing without realtime notification`);
  }
}

function getMacAddressVariants(macAddress) {
  const normalized = normalizeMac(macAddress);
  if (!normalized) return [];
  const compact = normalized.replace(/:/g, '');
  const ciscoFormatted = `${compact.slice(0, 4)}.${compact.slice(4, 8)}.${compact.slice(8)}`;
  return [...new Set([
    normalized,
    normalized.toLowerCase(),
    normalized.replace(/:/g, '-'),
    normalized.replace(/:/g, '-').toLowerCase(),
    compact,
    compact.toLowerCase(),
    ciscoFormatted,
    ciscoFormatted.toLowerCase(),
  ])];
}

async function consolidateDuplicateMacDevices(canonicalDevice, duplicateDevices) {
  if (!duplicateDevices.length) return;
  const duplicateIds = duplicateDevices.map((device) => device._id);
  const snmpFields = [
    'snmpCommunity',
    'snmpVersion',
    'snmpInterfaceIndex',
    'snmpSecurityLevel',
    'snmpSecurityName',
    'snmpAuthProtocol',
    'snmpAuthKey',
    'snmpPrivProtocol',
    'snmpPrivKey',
    'snmpContext',
  ];

  for (const duplicateDevice of duplicateDevices) {
    const copySnmpSettings = canonicalDevice.monitoringMethod !== 'snmp'
      && duplicateDevice.monitoringMethod === 'snmp';
    if (copySnmpSettings) {
      canonicalDevice.monitoringMethod = 'snmp';
    }
    for (const field of snmpFields) {
      if ((copySnmpSettings || canonicalDevice[field] === undefined || canonicalDevice[field] === null || canonicalDevice[field] === '')
        && duplicateDevice[field] !== undefined && duplicateDevice[field] !== null && duplicateDevice[field] !== '') {
        canonicalDevice[field] = duplicateDevice[field];
      }
    }
    if (duplicateDevice.enrollmentStatus === 'approved') canonicalDevice.enrollmentStatus = 'approved';
    for (const field of ['configuredTcpPorts', 'configuredHttpChecks', 'configuredDnsChecks']) {
      if (!canonicalDevice[field]?.length && duplicateDevice[field]?.length) {
        canonicalDevice[field] = duplicateDevice[field];
      }
    }
    if (duplicateDevice.tracerouteEnabled && !canonicalDevice.tracerouteEnabled) {
      canonicalDevice.tracerouteEnabled = true;
      canonicalDevice.tracerouteMaxHops = duplicateDevice.tracerouteMaxHops;
    }
    for (const field of ['ipAddressChanges', 'observedMacChanges', 'observedHostnameChanges']) {
      const current = Array.isArray(canonicalDevice[field]) ? canonicalDevice[field] : [];
      const previous = Array.isArray(duplicateDevice[field]) ? duplicateDevice[field] : [];
      canonicalDevice[field] = [...current, ...previous]
        .sort((left, right) => new Date(left.observedAt || 0) - new Date(right.observedAt || 0))
        .slice(-100);
    }
  }

  await Metric.updateMany(
    {
      $or: [
        { device: { $in: duplicateIds } },
        { deviceId: { $in: duplicateIds } },
      ],
    },
    { $set: { device: canonicalDevice._id, deviceId: canonicalDevice._id } },
  );
  await Alert.updateMany(
    { device: { $in: duplicateIds } },
    { $set: { device: canonicalDevice._id } },
  );
  await Device.deleteMany({ _id: { $in: duplicateIds } });
  for (const duplicateId of duplicateIds) {
    emitAdminEvent('deviceDeleted', { deviceId: String(duplicateId) });
  }

  console.info(JSON.stringify({
    event: 'device.mac-deduplicated',
    canonicalDeviceId: String(canonicalDevice._id),
    removedDeviceIds: duplicateIds.map(String),
    at: new Date().toISOString(),
  }));
}

async function configuredSnmpIdentity(device, rateLimiter, signal) {
  if (!device || signal.aborted || isEmergencyStopActive()) return null;
  let session;
  try {
    session = createSnmpSession(device, { timeout: 1200, retries: 0 });
    await rateLimiter.acquire();
    if (signal.aborted || isEmergencyStopActive()) return null;
    const identity = await new Promise((resolve) => {
      session.get([HARDWARE_OIDS.sysDescr, HARDWARE_OIDS.sysName], (error, varbinds) => {
        if (error || !varbinds) return resolve(null);
        const values = new Map(varbinds
          .filter((varbind) => !snmp.isVarbindError(varbind))
          .map((varbind) => [varbind.oid, String(varbind.value).trim()]));
        if (values.size === 0) return resolve(null);
        resolve({
          responded: true,
          description: values.get(HARDWARE_OIDS.sysDescr) || null,
          name: values.get(HARDWARE_OIDS.sysName) || null,
        });
      });
    });
    if (!identity) return null;
    const interfaceDiscovery = await discoverSnmpInterfaces(session, () => rateLimiter.acquire());
    const interfaceEntry = selectActivePhysicalInterface(interfaceDiscovery.interfaces);
    return {
      ...identity,
      interfaceIndex: interfaceEntry?.interfaceIndex || null,
      macAddress: interfaceEntry?.physicalAddress || null,
      interfaces: interfaceDiscovery.interfaces,
    };
  } catch {
    return null;
  } finally {
    session?.close();
  }
}

function selectActivePhysicalInterface(interfaces = []) {
  const excluded = [
    'loopback', 'tunnel', 'wan miniport', 'virtual', 'teredo',
    'ppp', 'bluetooth', 'kernel', 'tunnel', 'wi-fi direct',
  ];
  const candidates = interfaces.filter((entry) => {
    const label = `${entry.name || ''} ${entry.description || ''}`.toLowerCase();
    return entry.operationalStatus === 1
      && entry.adminStatus !== 2
      && !excluded.some((term) => label.includes(term));
  });
  if (candidates.length === 0) return null;
  return candidates.sort((left, right) => {
    const labelScore = (entry) => {
      const label = `${entry.name || ''} ${entry.description || ''}`.toLowerCase();
      if (label.includes('wireless') || label.includes('wi-fi') || label.includes('wifi')) return 100;
      if (label.includes('ethernet')) return 90;
      return 20;
    };
    const rightScore = labelScore(right) + (Number(right.speedBps) > 0 ? 10 : 0);
    const leftScore = labelScore(left) + (Number(left.speedBps) > 0 ? 10 : 0);
    return rightScore - leftScore;
  })[0];
}

async function probeDefaultSnmpIdentity(ipAddress, rateLimiter, signal) {
  const community = String(process.env.DEFAULT_SNMP_COMMUNITY || 'public').trim();
  if (!community) return null;
  let encryptedCommunity = community;
  try {
    encryptedCommunity = encryptCredential(community);
  } catch {
    encryptedCommunity = community;
  }
  return configuredSnmpIdentity({
    ipAddress,
    snmpVersion: '2c',
    snmpCommunity: encryptedCommunity,
    monitoringMethod: 'snmp',
  }, rateLimiter, signal);
}

async function recordSubnetDiscovery(subnet, job, deviceCount, finishedAt) {
  subnet.lastDiscoveryAt = finishedAt;
  subnet.lastDiscoveryJob = job?._id || null;
  subnet.lastDiscoveredDeviceCount = deviceCount;
  subnet.nextDiscoveryAt = subnet.discoveryScheduleEnabled
    ? new Date(finishedAt.getTime() + subnet.discoveryIntervalMinutes * 60_000)
    : null;
  await subnet.save();
}

async function runReservedDiscovery({
  subnetId,
  requestedBy,
  trigger = 'manual',
  options = {},
  signal: externalSignal = null,
}) {
  const subnet = await Subnet.findById(subnetId);
  if (!subnet || subnet.status !== 'active' || subnet.approvalStatus !== 'approved') {
    throw discoveryFailure('Only active, administrator-approved subnets are eligible for discovery', 403);
  }

  const [simulationSetting, emergencySetting, authorizationSetting, networkPolicySetting] = await Promise.all([
    Setting.findOne({ key: 'SIMULATION_MODE' }),
    Setting.findOne({ key: 'EMERGENCY_STOP' }),
    Setting.findOne({ key: 'DISCOVERY_AUTHORIZATION_MODE' }),
    Setting.findOne({ key: 'NETWORK_AUTHORIZATION_POLICY' }),
  ]);
  const allowlist = parseAllowlist(process.env.DISCOVERY_ALLOWLIST);
  const authorizationMode = getEffectiveDiscoveryAuthorizationMode(
    networkPolicySetting?.value,
    authorizationSetting?.value,
  );
  const networkPolicy = getNetworkAuthorizationPolicy(networkPolicySetting?.value);
  if (subnet.authorizationSource === 'interface_policy') {
    const detectedInterfaces = await networkInterfaceService.detectNetworkInterfaces();
    const currentInterface = detectedInterfaces.find((networkInterface) => (
      networkInterface.discoveryCidr === subnet.cidr
      && networkInterfaceService.getPolicyEligibleInterface(networkInterface, networkPolicy).eligible
    ));
    if (!currentInterface || !isFreshInterfaceAuthorization(subnet)) {
      throw discoveryFailure('The administrator-authorized interface is no longer confirmed connected or within policy scope', 403);
    }
  }
  const approval = getApprovedSubnetDiscoveryHosts(subnet, allowlist, authorizationMode);
  if (approval.error) {
    throw discoveryFailure(
      approval.error === 'SUBNET_NOT_APPROVED'
        ? 'Only active, administrator-approved subnets are eligible for discovery'
        : approval.error === 'NOT_ALLOWLISTED'
          ? 'Subnet CIDR is not an exact entry in DISCOVERY_ALLOWLIST'
          : approval.error === 'UNSAFE_CIDR'
            ? 'Discovery is restricted to eligible private IPv4 subnets'
            : 'Subnet CIDR is invalid or exceeds the discovery host limit',
      approval.error === 'NOT_ALLOWLISTED' || approval.error === 'SUBNET_NOT_APPROVED' ? 403 : 400,
    );
  }

  if (!simulationSetting || isEnabled(simulationSetting.value)) {
    throw discoveryFailure('Discovery is disabled in simulation mode', 409);
  }
  const stopActive = isEnabled(emergencySetting?.value);
  setEmergencyStop(stopActive);
  if (stopActive || isEmergencyStopActive()) {
    throw discoveryFailure('Emergency stop is active; discovery is disabled', 503);
  }

  const subnetKey = String(subnet._id);
  const now = Date.now();
  const previousStart = lastStartedAt.get(subnetKey);
  if (previousStart !== undefined && now - previousStart < 60_000) {
    throw discoveryFailure('Subnet discovery cooldown is active', 429);
  }

  const existingJob = await findRunningJob(subnet._id);
  if (existingJob) {
    const hasController = activeControllers.has(String(existingJob._id));
    if (!hasController) {
      await DiscoveryJob.updateOne(
        { _id: existingJob._id, status: 'running' },
        {
          $set: {
            status: 'failed',
            finishedAt: new Date(),
            errorMessage: 'Discovery was interrupted by a backend restart',
          },
        },
      );
    } else {
      throw discoveryFailure('A discovery job is already running for this subnet', 409, {
        jobId: String(existingJob._id),
        subnetId: String(subnet._id),
        cidr: existingJob.cidr,
        status: existingJob.status,
        checkedHosts: existingJob.checkedHosts,
        totalHosts: existingJob.totalHosts,
        respondingHosts: existingJob.respondingHosts,
        startedAt: existingJob.startedAt,
      });
    }
  }

  const controller = new AbortController();
  const abortFromExternal = () => controller.abort();
  externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  activeControllers.set(subnetKey, controller);
  lastStartedAt.set(subnetKey, now);
  let job = null;
  let finishRecorded = false;

  try {
    try {
      job = await DiscoveryJob.create({
        cidr: approval.cidr,
        subnet: subnet._id,
        requestedBy,
        trigger,
        status: 'running',
        totalHosts: approval.hosts.length,
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicateJob = await findRunningJob(subnet._id);
        throw discoveryFailure('A discovery job is already running for this subnet', 409, {
          jobId: duplicateJob?._id ? String(duplicateJob._id) : null,
          subnetId: String(subnet._id),
          cidr: duplicateJob?.cidr || approval.cidr,
          status: duplicateJob?.status || 'running',
          checkedHosts: duplicateJob?.checkedHosts || 0,
          totalHosts: duplicateJob?.totalHosts || approval.hosts.length,
          respondingHosts: duplicateJob?.respondingHosts || 0,
          startedAt: duplicateJob?.startedAt || null,
        });
      }
      throw error;
    }
    startingSubnets.delete(subnetKey);
    activeControllers.set(String(job._id), controller);

    const rateLimiter = createRateLimiter({ maxPerSecond: DISCOVERY_RATE_PER_SECOND });
    const semaphore = new Semaphore(DISCOVERY_CONCURRENCY);
    const discovered = [];
    let nextHostIndex = 0;
    let checkedHosts = 0;
    let progressWrites = Promise.resolve();
    const knownDevices = await Device.find({ ipAddress: { $in: approval.hosts } })
      .select('+snmpCommunity +snmpAuthKey +snmpPrivKey');
    const knownByIp = new Map(knownDevices.map((device) => [device.ipAddress, device]));

    let neighbourTable = new Map();
    try {
      neighbourTable = await neighbourService.getNeighbourTable();
    } catch (error) {
      console.warn('Neighbour table lookup unavailable during discovery:', error.message);
    }

    const publishProgress = () => {
      const progress = {
        jobId: String(job._id),
        subnetId: subnetKey,
        cidr: approval.cidr,
        checkedHosts,
        totalHosts: approval.hosts.length,
        respondingHosts: discovered.length,
        status: controller.signal.aborted ? 'cancelling' : 'running',
      };
      emitDiscoveryProgress(progress);
      if (checkedHosts % 8 === 0 || checkedHosts === approval.hosts.length) {
        progressWrites = progressWrites.then(() => DiscoveryJob.updateOne(
          { _id: job._id },
          { $set: { checkedHosts, respondingHosts: discovered.length } },
        ));
      }
    };

    const worker = async () => {
      while (!controller.signal.aborted && !isEmergencyStopActive()) {
        const index = nextHostIndex++;
        if (index >= approval.hosts.length) return;
        await rateLimiter.acquire();
        if (controller.signal.aborted || isEmergencyStopActive()) return;
        const release = await semaphore.acquire();
        try {
          if (controller.signal.aborted || isEmergencyStopActive()) return;
          const ipAddress = approval.hosts[index];
          let probe;
          try {
            probe = await icmpProbe.probeIcmp(ipAddress, {
              count: 1,
              timeout: 1,
              signal: controller.signal,
            });
          } catch (error) {
            console.error(`Discovery ICMP probe failed for ${ipAddress}:`, error.name || 'UnknownError');
            checkedHosts += 1;
            publishProgress();
            continue;
          }
          checkedHosts += 1;

          let tcpRes = { reachable: false, openPorts: [] };
          if (options.checkServices && !controller.signal.aborted && !isEmergencyStopActive()) {
            try {
              tcpRes = await probeServices(ipAddress, options.ports, { timeoutMs: 800 });
            } catch (error) {
              console.warn(`Discovery TCP checks failed for ${ipAddress}:`, error.name || 'UnknownError');
            }
          }
          const neighbourEntry = neighbourTable.get(ipAddress) || null;
          const knownDevice = knownByIp.get(ipAddress);
          const likelyReachable = probe?.reachable === true
            || tcpRes.reachable
            || Boolean(neighbourEntry);
          const snmpIdentity = likelyReachable
            ? (knownDevice?.monitoringMethod === 'snmp'
              ? await configuredSnmpIdentity(knownDevice, rateLimiter, controller.signal)
              : await probeDefaultSnmpIdentity(ipAddress, rateLimiter, controller.signal))
            : null;
          const reachability = evaluateReachability({
            icmp: probe,
            tcp: tcpRes,
            snmp: snmpIdentity,
            neighbour: neighbourEntry,
          });

          if (reachability.isReachable) {
            let dnsRes = null;
            if (options.resolveDns && !controller.signal.aborted) {
              try {
                dnsRes = await resolveHostname(ipAddress, { timeoutMs: 1000 });
              } catch (error) {
                console.warn(`Reverse DNS lookup failed for ${ipAddress}:`, error.name || 'UnknownError');
              }
            }
            const identity = identifyDevice({
              ipAddress,
              macAddress: neighbourEntry?.macAddress || snmpIdentity?.macAddress || null,
              hostname: dnsRes?.hostname || snmpIdentity?.name || null,
              openPorts: tcpRes.openPorts,
              isGateway: false,
              discoverySource: reachability.confirmedMethod,
            });
            const confidence = identityConfidence({
              macAddress: identity.macAddress,
              snmpSysName: snmpIdentity?.name || null,
              hostname: identity.hostname,
              openPorts: tcpRes.openPorts,
              snmpResponded: snmpIdentity?.responded,
              neighbourEntry,
            });
            discovered.push({
              name: identity.hostname || `Host (${ipAddress})`,
              ipAddress,
              macAddress: identity.macAddress,
              snmpSysName: snmpIdentity?.name || null,
              snmpInterfaceIndex: snmpIdentity?.interfaceIndex || null,
              snmpDiscovered: Boolean(snmpIdentity?.responded),
              snmpInterfaces: snmpIdentity?.interfaces || [],
              hostname: identity.hostname,
              vendor: identity.vendor,
              type: identity.deviceType,
              operatingSystem: identity.operatingSystem || snmpIdentity?.description || 'Unknown',
              location: subnet.location || 'Approved subnet',
              description: `Discovered via ${reachability.confirmedMethod.toUpperCase()} (${reachability.reason})`,
              monitoringMethod: 'icmp',
              status: reachability.status,
              reachabilityMethod: reachability.confirmedMethod,
              discoverySource: reachability.methodsResponding.join(','),
              identityConfidence: confidence.level,
              identitySignals: confidence.signals,
              latency: probe.rttAvg ?? null,
              openPorts: tcpRes.openPorts,
              dnsStatus: dnsRes?.status || null,
              dnsResponseTimeMs: dnsRes?.responseTimeMs || null,
            });
          }
          publishProgress();
        } finally {
          release();
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(DISCOVERY_CONCURRENCY, approval.hosts.length) }, worker));
    await progressWrites;

    const discoveredIps = discovered.map((device) => device.ipAddress);
    const macAddresses = [...new Set(discovered.flatMap((device) => (
      getMacAddressVariants(device.macAddress)
    )))];
    const existing = await Device.find({
      $or: [
        { ipAddress: { $in: discoveredIps } },
        { macAddress: { $in: macAddresses } },
        { subnet: subnet._id },
      ],
    })
      .select('+snmpCommunity +snmpAuthKey +snmpPrivKey _id ipAddress monitoringMethod monitoringStatus enrollmentStatus status lastSeen lastVerifiedAt lastDiscoveredAt createdAt updatedAt reachabilityMethod macAddress snmpSysName vendor hostname subnet enrollmentSource configuredTcpPorts configuredHttpChecks configuredDnsChecks tracerouteEnabled tracerouteMaxHops ipAddressChanges observedMacChanges observedHostnameChanges consecutiveFailureCount consecutiveRecoveryCount');
    const existingByIp = new Map(existing.map((device) => [device.ipAddress, device]));
    const approvedHosts = new Set(approval.hosts);
    let enrolledCount = 0;
    let pendingApprovalCount = 0;
    let duplicateCount = 0;
    for (const candidate of discovered) {
      let device = findIdentityMatch(candidate, existing, approvedHosts, subnet._id);
      const candidateMac = normalizeMac(candidate.macAddress);
      const duplicateMacDevices = device && candidateMac
        ? existing.filter((entry) => (
          String(entry._id) !== String(device._id)
          && normalizeMac(entry.macAddress) === candidateMac
        ))
        : [];
      const conflictingDevice = existingByIp.get(candidate.ipAddress);
      const conflictingDeviceHasSameMac = candidateMac
        && conflictingDevice
        && normalizeMac(conflictingDevice.macAddress) === candidateMac;
      const hasIpConflict = device
        && device.ipAddress !== candidate.ipAddress
        && conflictingDevice
        && String(conflictingDevice._id) !== String(device._id)
        && !conflictingDeviceHasSameMac;
      if (hasIpConflict) device = null;
      if (device && duplicateMacDevices.length) {
        await consolidateDuplicateMacDevices(device, duplicateMacDevices);
        duplicateCount += duplicateMacDevices.length;
        for (const duplicateDevice of duplicateMacDevices) {
          existingByIp.delete(duplicateDevice.ipAddress);
        }
        const removedIds = new Set(duplicateMacDevices.map((entry) => String(entry._id)));
        for (let index = existing.length - 1; index >= 0; index -= 1) {
          if (removedIds.has(String(existing[index]._id))) existing.splice(index, 1);
        }
      }

      const isIpReconciliation = device && device.ipAddress !== candidate.ipAddress;
      const hasMatchingMac = device
        && candidateMac
        && normalizeMac(device.macAddress) === candidateMac;
      const isSubnetReconciliation = hasMatchingMac
        && String(device.subnet || '') !== String(subnet._id);
      const isIdentityReconciliation = Boolean(isIpReconciliation || isSubnetReconciliation);
      if (isIdentityReconciliation) {
        existingByIp.delete(device.ipAddress);
        await reconcileDeviceIdentity(device, candidate, { subnetId: subnet._id, save: false });
        existingByIp.set(candidate.ipAddress, device);
      }
      if (!device && candidateMac) {
        const duplicateDevice = existing.find((entry) => (
          entry.ipAddress !== candidate.ipAddress
          && entry.macAddress
          && normalizeMac(entry.macAddress) === candidateMac
        ));
        if (duplicateDevice) {
          candidate.isDuplicate = true;
          candidate.duplicateDeviceId = String(duplicateDevice._id);
          duplicateCount += 1;
        }
      }
      if (candidate.isDuplicate) {
        continue;
      }
      if (!device && subnet.autoEnroll) {
        const enrollmentStatus = candidate.snmpDiscovered
          ? 'approved'
          : (subnet.requireEnrollmentApproval ? 'pending' : 'approved');
        let defaultCommunity = String(process.env.DEFAULT_SNMP_COMMUNITY || 'public').trim();
        try {
          defaultCommunity = encryptCredential(defaultCommunity);
        } catch {
          // Legacy plaintext credentials remain accepted during staged key migration.
        }
        device = await Device.create({
          name: candidate.name,
          ipAddress: candidate.ipAddress,
          macAddress: candidate.macAddress || undefined,
          snmpSysName: candidate.snmpSysName || undefined,
          hostname: candidate.hostname || undefined,
          vendor: candidate.vendor || 'Unknown',
          type: candidate.type || 'other',
          operatingSystem: candidate.operatingSystem || 'Unknown',
          location: candidate.location,
          description: candidate.description,
          monitoringMethod: candidate.snmpDiscovered ? 'snmp' : 'icmp',
          snmpCommunity: candidate.snmpDiscovered ? defaultCommunity : undefined,
          snmpVersion: '2c',
          snmpInterfaceIndex: candidate.snmpInterfaceIndex || undefined,
          snmpSysName: candidate.snmpSysName || undefined,
          reachabilityMethod: candidate.reachabilityMethod,
          status: candidate.status,
          enrollmentStatus,
          enrollmentSource: 'discovery',
          subnet: subnet._id,
          discoverySource: candidate.discoverySource,
          firstDiscoveredAt: new Date(),
          lastDiscoveredAt: new Date(),
          monitoringStatus: candidate.snmpDiscovered
            ? true
            : (enrollmentStatus === 'approved' && subnet.monitoringEnabled === true),
        });
        existingByIp.set(candidate.ipAddress, device);
        existing.push(device);
        enrolledCount += 1;
        if (enrollmentStatus === 'pending') pendingApprovalCount += 1;
      } else if (device) {
        const seenAt = new Date();
        if (candidate.snmpDiscovered) {
          if (device.monitoringMethod !== 'snmp') {
            let defaultCommunity = String(process.env.DEFAULT_SNMP_COMMUNITY || 'public').trim();
            try {
              defaultCommunity = encryptCredential(defaultCommunity);
              device.snmpCommunity = defaultCommunity;
            } catch {
              if (!device.snmpCommunity) device.snmpCommunity = defaultCommunity;
            }
          }
          device.monitoringMethod = 'snmp';
          device.enrollmentStatus = 'approved';
          device.monitoringStatus = true;
          if (candidate.snmpInterfaceIndex) device.snmpInterfaceIndex = candidate.snmpInterfaceIndex;
          if (candidate.snmpSysName) device.snmpSysName = candidate.snmpSysName;
          device.telemetryDiagnostics = {
            status: 'AVAILABLE',
            reason: 'Auto-discovered over SNMP',
            snmpVersion: device.snmpVersion || '2c',
            collectedAt: seenAt,
            interfaces: candidate.snmpInterfaces || [],
          };
        }
        device.status = transitionDeviceHealth(device, {
          reachable: true,
          degraded: candidate.status === 'WARNING',
        });
        device.reachabilityMethod = candidate.reachabilityMethod;
        device.lastSeen = seenAt;
        device.lastDiscoveredAt = seenAt;
        if (!device.firstDiscoveredAt) device.firstDiscoveredAt = seenAt;
        if (!device.subnet) device.subnet = subnet._id;
        if (!device.discoverySource) device.discoverySource = candidate.discoverySource;
        if (!device.macAddress && candidate.macAddress) device.macAddress = candidate.macAddress;
        if (candidate.snmpSysName) device.snmpSysName = candidate.snmpSysName;
        if (!device.vendor || device.vendor === 'Unknown') device.vendor = candidate.vendor;
        if (!device.hostname && candidate.hostname) device.hostname = candidate.hostname;
        await device.save();
        emitAdminEvent('deviceUpdated', device.toJSON());
      }
      if (device) candidate.deviceId = String(device._id);
    }

    const [approvedSubnets, networkPolicySetting] = await Promise.all([
      Subnet.find({ status: 'active', approvalStatus: 'approved' }).lean(),
      Setting.findOne({ key: 'NETWORK_AUTHORIZATION_POLICY' }),
    ]);
    const networkAuthorizationPolicy = getNetworkAuthorizationPolicy(networkPolicySetting?.value);
    const finalResults = mapDiscoveredDevices(
      discovered,
      Array.from(existingByIp.values()),
      parseAllowlist(process.env.MONITORING_TARGET_ALLOWLIST),
      approvedSubnets,
      networkAuthorizationPolicy.mode,
      networkAuthorizationPolicy.autoAuthorizeInterfaces,
    ).map((candidate) => ({
      ...candidate,
      subnetId: subnetKey,
      enrollmentStatus: candidate.enrollmentStatus || (candidate.isEnrolled ? 'approved' : 'not_enrolled'),
    }));

    const finishedAt = new Date();
    job.status = controller.signal.aborted || isEmergencyStopActive() ? 'cancelled' : 'completed';
    job.checkedHosts = checkedHosts;
    job.respondingHosts = finalResults.length;
    job.enrolledCount = enrolledCount;
    job.pendingApprovalCount = pendingApprovalCount;
    job.duplicateCount = duplicateCount;
    job.results = finalResults;
    job.finishedAt = finishedAt;
    await job.save();
    await recordSubnetDiscovery(subnet, job, finalResults.length, finishedAt);
    finishRecorded = true;
    console.info(JSON.stringify({
      event: 'discovery.completed',
      subnetId: subnetKey,
      cidr: subnet.cidr,
      trigger,
      jobId: String(job._id),
      status: job.status,
      checkedHosts,
      respondingHosts: finalResults.length,
      enrolledCount,
      duplicateCount,
      at: finishedAt.toISOString(),
    }));
    emitDiscoveryProgress({
      jobId: String(job._id),
      subnetId: subnetKey,
      cidr: approval.cidr,
      checkedHosts,
      totalHosts: approval.hosts.length,
      respondingHosts: finalResults.length,
      status: job.status,
    });

    return {
      jobId: String(job._id),
      status: job.status,
      subnet: approval.cidr,
      subnetId: subnetKey,
      count: finalResults.length,
      checkedHosts,
      totalHosts: approval.hosts.length,
      enrolledCount,
      pendingApprovalCount,
      duplicateCount,
      devices: finalResults,
    };
  } catch (error) {
    if (job) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.finishedAt = new Date();
      job.errorMessage = 'Discovery job failed';
      await job.save();
      if (!finishRecorded) await recordSubnetDiscovery(subnet, job, 0, job.finishedAt);
      emitDiscoveryProgress({
        jobId: String(job._id),
        subnetId: subnetKey,
        cidr: subnet.cidr,
        checkedHosts: job.checkedHosts,
        totalHosts: job.totalHosts,
        respondingHosts: job.respondingHosts,
        status: job.status,
      });
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', abortFromExternal);
    activeControllers.delete(subnetKey);
    if (job) activeControllers.delete(String(job._id));
    startingSubnets.delete(subnetKey);
  }
}

async function runDiscoveryForSubnet(params) {
  const subnetKey = String(params.subnetId);
  if (startingSubnets.has(subnetKey)) {
    const existingJob = await findRunningJob(params.subnetId);
    throw discoveryFailure('A discovery job is already running for this subnet', 409, {
      jobId: existingJob?._id ? String(existingJob._id) : null,
      subnetId: subnetKey,
      cidr: existingJob?.cidr || null,
      status: existingJob?.status || 'starting',
      checkedHosts: existingJob?.checkedHosts || 0,
      totalHosts: existingJob?.totalHosts || 0,
      respondingHosts: existingJob?.respondingHosts || 0,
      startedAt: existingJob?.startedAt || null,
    });
  }
  startingSubnets.add(subnetKey);
  try {
    return await runReservedDiscovery(params);
  } finally {
    startingSubnets.delete(subnetKey);
  }
}

async function recoverInterruptedDiscoveryJobs() {
  const result = await DiscoveryJob.updateMany(
    { status: 'running' },
    {
      $set: {
        status: 'failed',
        finishedAt: new Date(),
        errorMessage: 'Discovery was interrupted by a backend restart',
      },
    },
  );
  if (result.modifiedCount > 0) {
    console.warn(`Marked ${result.modifiedCount} interrupted discovery job(s) as failed after backend restart`);
  }
  return result.modifiedCount;
}

async function cancelDiscoveryJob(jobId) {
  const job = await DiscoveryJob.findById(jobId);
  if (!job) return { error: 'NOT_FOUND' };
  if (job.status !== 'running') return { error: 'NOT_RUNNING', job };
  const controller = activeControllers.get(String(job._id)) || activeControllers.get(String(job.subnet));
  if (!controller) return { error: 'NOT_RUNNING', job };
  controller.abort();
  return { job };
}

function cancelDiscoveryForSubnet(subnetId) {
  const controller = activeControllers.get(String(subnetId));
  if (!controller) return false;
  controller.abort();
  return true;
}

module.exports = {
  runDiscoveryForSubnet,
  recoverInterruptedDiscoveryJobs,
  cancelDiscoveryJob,
  cancelDiscoveryForSubnet,
  selectActivePhysicalInterface,
};
