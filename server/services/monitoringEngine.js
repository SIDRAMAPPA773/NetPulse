const cron = require('node-cron');
const snmp = require('net-snmp');
const Device = require('../models/Device');
const Subnet = require('../models/Subnet');
const Metric = require('../models/Metric');
const Alert = require('../models/Alert');
const Setting = require('../models/Setting');
const Collector = require('../models/Collector');
const { getIO } = require('./socketService');
const { probeIcmp, computeJitter } = require('../utils/icmpProbe');
const {
  computeCounterDelta,
  computeThroughputBps,
  computeStats,
} = require('../utils/metricUtils');
const { Semaphore, createRateLimiter } = require('../utils/safety');
const { isDeviceDueForPolling } = require('../utils/pollSchedule');
const {
  calculateInterfaceRates,
  readWindowsInterfaceCounters,
} = require('../utils/windowsInterfaceCounters');
const {
  parseAllowlist,
  getApprovedSubnetDiscoveryHosts,
  setEmergencyStop,
  isEmergencyStopActive,
} = require('../utils/networkSafety');
const {
  HARDWARE_OIDS,
  createSnmpSession,
  collectHardwareTables,
  discoverSnmpInterfaces,
  parseHardwareVarbinds,
} = require('../utils/snmpHardwareCollectors');
const { calculateOverallHealthScore } = require('../utils/healthScoreEngine');
const { authorizeMonitoringDevice } = require('../utils/subnetAuthorization');
const { runDiscoveryForSubnet } = require('./discoveryService');
const { synchronizeConnectedInterfaces, isFreshInterfaceAuthorization } = require('./interfaceAuthorizationService');
const {
  getNetworkAuthorizationPolicy,
  getEffectiveDiscoveryAuthorizationMode,
} = require('../utils/networkAuthorizationPolicy');
const { transitionDeviceHealth } = require('../utils/deviceHealthState');
const { probeServices } = require('../utils/tcpProbe');
const { probeDnsIntelligence, probeDnsQuery } = require('../utils/dnsProbe');
const { probeHttp } = require('../utils/httpProbe');
const { runTraceroute } = require('../utils/tracerouteProbe');
const { computeLatencyMetrics, computePacketLossMetrics } = require('../utils/latencyStatsEngine');
const { evaluateReachability } = require('../utils/multiMethodReachability');
const { processDeviceAnomalies } = require('./anomalyDetectionService');
const { syncPassiveInventory } = require('./passiveIntelligenceService');

const telemetryTestTimes = new Map();
const SNMP_TEST_COOLDOWN_MS = 60_000;
let telemetryTestInProgress = false;
let lastTelemetryTestStartedAt = 0;
const diagnosticRateLimiter = createRateLimiter({ maxPerSecond: 1 });

const POLL_INTERVAL_SECONDS = 10;
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_MAX_PROBES_PER_SECOND = 5;
const COLLECTOR_STALE_MS = 5 * 60 * 1000;
const snmpState = new Map();
const lastPolledAt = new Map();
const localInterfaceCounterBaselines = new Map();

let simulationMode = false;
let downDeviceMonitoringMode = 'all_devices';
let monitoringStarted = false;
let cycleRunning = false;
let monitoringTask = null;
let discoveryTask = null;
let interfaceAuthorizationTask = null;
let passiveSyncTask = null;

function isCollectorFresh(collector, now = Date.now()) {
  if (!collector || collector.status !== 'active') return false;
  const timestamps = [collector.lastHeartbeatAt, collector.lastReportAt]
    .filter(Boolean)
    .map((timestamp) => new Date(timestamp).getTime())
    .filter((timestamp) => Number.isFinite(timestamp));
  if (timestamps.length === 0) return false;
  return now - Math.max(...timestamps) <= COLLECTOR_STALE_MS;
}

function shouldPollDeviceLocally(device, collectorsById, now = Date.now()) {
  if (!device.collectorId) return true;
  const collector = collectorsById.get(String(device.collectorId));
  return !isCollectorFresh(collector, now);
}
let currentCyclePromise = null;
let scheduledDiscoveryRunning = false;
let thresholds = {
  LATENCY_WARNING: 100,
  LATENCY_CRITICAL: 250,
  PACKET_LOSS_WARNING: 5,
  PACKET_LOSS_CRITICAL: 15,
  CPU_WARNING: 80,
  CPU_CRITICAL: 95,
  MEMORY_WARNING: 85,
  MEMORY_CRITICAL: 95,
  INTERFACE_UTILIZATION_WARNING: 80,
  INTERFACE_UTILIZATION_CRITICAL: 90,
  HEALTH_CRITICAL: 50,
  TLS_CERTIFICATE_WARNING_DAYS: 30,
  DEVICE_DOWN_FAILURE_THRESHOLD: 3,
  DEVICE_UP_RECOVERY_THRESHOLD: 2,
};

function isEnabled(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true';
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

async function updateSettingsCache() {
  const settings = await Setting.find({
    key: { $in: ['SIMULATION_MODE', 'EMERGENCY_STOP', 'DOWN_DEVICE_MONITORING_MODE', ...Object.keys(thresholds)] },
  });
  const values = new Map(settings.map((setting) => [setting.key, setting.value]));
  simulationMode = isEnabled(values.get('SIMULATION_MODE'), false);
  setEmergencyStop(isEnabled(values.get('EMERGENCY_STOP')));
  downDeviceMonitoringMode = values.get('DOWN_DEVICE_MONITORING_MODE') === 'up_devices_only'
    ? 'up_devices_only'
    : 'all_devices';
  for (const key of Object.keys(thresholds)) {
    const value = Number(values.get(key));
    if (Number.isFinite(value)) thresholds[key] = value;
  }
}

function numericValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function exactCounterValue(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) && value.length === 8) return value.readBigUInt64BE().toString();
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

function physicalAddressValue(value) {
  if (Buffer.isBuffer(value)) {
    const hex = value.toString('hex');
    return hex.length > 0 ? hex.match(/.{1,2}/g).join(':').toUpperCase() : null;
  }
  if (typeof value !== 'string') return null;
  const compact = value.replace(/[^0-9a-f]/gi, '');
  return compact.length === 12 ? compact.match(/.{1,2}/g).join(':').toUpperCase() : null;
}

function classifySnmpError(error) {
  if (error?.code === 'SNMP_CREDENTIAL_ENCRYPTION_KEY_MISSING'
    || error?.code === 'SNMP_CREDENTIAL_ENCRYPTION_KEY_INVALID'
    || error?.code === 'SNMP_CREDENTIAL_CIPHERTEXT_INVALID') {
    return 'CREDENTIAL_CONFIGURATION_ERROR';
  }
  const message = String(error?.message || error || '').toLowerCase();
  if (message.includes('timeout') || message.includes('timed out')) return 'TIMEOUT';
  if (message.includes('auth') || message.includes('usm')) return 'AUTHENTICATION_FAILED';
  if (message.includes('nosuchname') || message.includes('no such name')) return 'UNSUPPORTED';
  return 'COLLECTION_ERROR';
}

function metricIdForOid(oid) {
  if (oid === HARDWARE_OIDS.sysDescr) return 'system_description';
  if (oid === HARDWARE_OIDS.sysUpTime) return 'device_uptime';
  if (oid === HARDWARE_OIDS.sysName) return 'system_name';
  if (oid.startsWith('1.3.6.1.4.1.2021.11.') || oid.startsWith('1.3.6.1.4.1.9.9.109.')) return 'cpu_utilization';
  if (oid.startsWith('1.3.6.1.4.1.2021.4.')) return 'memory_utilization';
  if (oid.startsWith('1.3.6.1.4.1.9.9.13.')) return 'temperature';

  const ifMibColumn = oid.match(/^1\.3\.6\.1\.2\.1\.2\.2\.1\.(\d+)\.\d+$/)?.[1];
  const highCapacityColumn = oid.match(/^1\.3\.6\.1\.2\.1\.31\.1\.1\.1\.(\d+)\.\d+$/)?.[1];
  const column = highCapacityColumn || ifMibColumn;
  const metricByColumn = {
    5: 'interface_speed',
    6: 'inbound_throughput',
    7: 'inbound_packet_rate',
    8: 'interface_operational_status',
    10: highCapacityColumn ? 'outbound_throughput' : 'inbound_throughput',
    11: highCapacityColumn ? 'outbound_packet_rate' : 'inbound_packet_rate',
    13: 'inbound_dropped_packets',
    14: 'inbound_interface_errors',
    15: 'interface_speed',
    16: 'outbound_throughput',
    17: 'outbound_packet_rate',
    19: 'outbound_dropped_packets',
    20: 'outbound_interface_errors',
  };
  return metricByColumn[column] || 'interface_telemetry';
}

async function collectSnmp(device, options = {}) {
  if (device.snmpVersion === '3') {
    const level = device.snmpSecurityLevel || 'noAuthNoPriv';
    if (!device.snmpSecurityName ||
      (level !== 'noAuthNoPriv' && !device.snmpAuthKey) ||
      (level === 'authPriv' && !device.snmpPrivKey)) {
      return {
        supported: false,
        responded: false,
        errorCode: 'NOT_CONFIGURED',
        reason: 'SNMPv3 security name and required authentication/privacy keys are not configured',
      };
    }
  }

  const ifIndex = Number(device.snmpInterfaceIndex);
  const oids = [
    HARDWARE_OIDS.sysDescr,
    HARDWARE_OIDS.sysUpTime,
    HARDWARE_OIDS.sysName,
  ];
  if (device.snmpVersion !== '1') {
    oids.push(
      HARDWARE_OIDS.ucdCpuIdle,
      HARDWARE_OIDS.ciscoCpu5Min,
      HARDWARE_OIDS.ciscoCpuAvgBusy5,
      HARDWARE_OIDS.ucdMemTotalReal,
      HARDWARE_OIDS.ucdMemAvailReal,
    );
  }
  if (Number.isInteger(ifIndex) && ifIndex > 0) {
    oids.push(
      `1.3.6.1.2.1.2.2.1.10.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.16.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.2.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.11.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.17.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.14.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.20.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.13.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.19.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.5.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.6.${ifIndex}`,
      `1.3.6.1.2.1.2.2.1.8.${ifIndex}`,
      `1.3.6.1.2.1.31.1.1.1.6.${ifIndex}`,
      `1.3.6.1.2.1.31.1.1.1.10.${ifIndex}`,
      `1.3.6.1.2.1.31.1.1.1.7.${ifIndex}`,
      `1.3.6.1.2.1.31.1.1.1.11.${ifIndex}`,
      `1.3.6.1.2.1.31.1.1.1.15.${ifIndex}`,
    );
  }

  let session;
  try {
    session = createSnmpSession(device, { timeout: 1500, retries: 0 });
  } catch (error) {
    const errorCode = classifySnmpError(error);
    return {
      supported: true,
      responded: false,
      errorCode,
      reason: errorCode === 'CREDENTIAL_CONFIGURATION_ERROR'
        ? 'SNMP credential encryption configuration or stored credential format is invalid'
        : 'Unable to initialize the configured SNMP session',
      oidChecks: [{
        oid: HARDWARE_OIDS.sysUpTime,
        metricId: 'device_uptime',
        snmpVersion: device.snmpVersion || '2c',
        collectedAt: new Date(),
        responseStatus: errorCode,
        value: null,
        unit: 'tim-ticks',
        reason: 'Unable to initialize the configured SNMP session',
        deviceId: String(device._id),
        interfaceId: null,
      }],
    };
  }
  const deviceId = String(device._id);

  await options.beforeRequest?.();
  const collectedAt = new Date();
  const getVarbindsWithFallback = (targetOids) => new Promise((resolve) => {
    const getBatch = (batch) => new Promise((batchResolve) => {
      session.get(batch, (error, varbinds) => {
        const message = String(error?.message || error || '').toLowerCase();
        if (error && (message.includes('nosuchname') || message.includes('no such name'))) {
          batchResolve({ unsupportedBatch: true, varbinds: batch.map((oid) => ({ oid, snmpError: true })) });
          return;
        }
        if (error) {
          batchResolve({ unsupportedBatch: false, error, varbinds: [] });
          return;
        }
        batchResolve({ unsupportedBatch: false, error: null, varbinds: varbinds || [] });
      });
    });

    const tryBatch = async (batch) => {
      const response = await getBatch(batch);
      if (!response.unsupportedBatch) return response;
      if (batch.length === 1) return response;
      const midpoint = Math.ceil(batch.length / 2);
      const left = await tryBatch(batch.slice(0, midpoint));
      const right = await tryBatch(batch.slice(midpoint));
      const leftVarbinds = left.varbinds || [];
      const rightVarbinds = right.varbinds || [];
      const error = left.error || right.error || null;
      return {
        unsupportedBatch: false,
        error,
        varbinds: [...leftVarbinds, ...rightVarbinds],
      };
    };

    tryBatch(targetOids).then(resolve);
  });

  const snmpResponse = await getVarbindsWithFallback(oids);
  const result = await (async () => {
    const error = snmpResponse.error;
    const varbinds = snmpResponse.varbinds;
    if (error) {
      session.close();
      const errorCode = classifySnmpError(error);
      const reason = errorCode === 'TIMEOUT'
        ? 'SNMP agent did not respond before the request timeout'
        : errorCode === 'AUTHENTICATION_FAILED'
          ? 'SNMP authentication failed; verify the configured security credentials'
          : 'SNMP collection failed';
      return {
        supported: true,
        responded: errorCode === 'UNSUPPORTED',
        errorCode,
        reason: errorCode === 'UNSUPPORTED'
          ? 'The SNMP agent responded, but one or more requested OIDs are unsupported'
          : reason,
        oidChecks: oids.map((oid) => ({
          oid,
          metricId: metricIdForOid(oid),
          snmpVersion: device.snmpVersion || '2c',
          collectedAt,
          responseStatus: errorCode,
          value: null,
          unit: oid === '1.3.6.1.2.1.1.3.0' ? 'tim-ticks' : null,
          reason: errorCode === 'UNSUPPORTED'
            ? 'The SNMP agent does not expose this OID'
            : reason,
          deviceId,
          interfaceId: Number.isInteger(ifIndex) && ifIndex > 0 ? String(ifIndex) : null,
        })),
      };
    }
    if (!varbinds) {
      session.close();
      return {
        supported: true,
        responded: false,
        errorCode: 'COLLECTION_ERROR',
        reason: 'SNMP collection returned no response',
        oidChecks: [],
      };
    }

      const processResponse = async () => {
      const values = {};
      let interfaceName = null;
      let unsupported = false;
      let highCapacityUnsupported = false;
      const oidChecks = [];
      for (const varbind of varbinds) {
        const isError = snmp.isVarbindError(varbind) || varbind.snmpError === true;
        const oid = varbind.oid;
        const isHighSpeed = oid === `1.3.6.1.2.1.31.1.1.1.15.${ifIndex}`;
        const check = {
          oid,
          metricId: metricIdForOid(oid),
          snmpVersion: device.snmpVersion || '2c',
          collectedAt,
          responseStatus: isError ? 'UNSUPPORTED' : 'AVAILABLE',
          value: null,
          unit: oid === '1.3.6.1.2.1.1.3.0'
            ? 'tim-ticks'
            : isHighSpeed
              ? 'Mbit/s'
              : oid.startsWith('1.3.6.1.4.1.2021.11.') || oid.startsWith('1.3.6.1.4.1.9.9.109.')
                ? '%'
                : oid.startsWith('1.3.6.1.4.1.2021.4.')
                  ? 'kB'
                  : oid.includes('.1.10.') || oid.includes('.1.16.')
                ? 'octets'
                : oid.includes('.1.14.') || oid.includes('.1.20.')
                  ? 'errors'
                  : oid.includes('.1.13.') || oid.includes('.1.19.')
                    ? 'packets'
                    : null,
          reason: isError ? 'The device does not expose this OID for the configured interface' : null,
          deviceId,
          interfaceId: Number.isInteger(ifIndex) && ifIndex > 0 ? String(ifIndex) : null,
        };
        if (isError) {
          oidChecks.push(check);
          if (varbind.oid.startsWith('1.3.6.1.2.1.31.1.1.1.')) highCapacityUnsupported = true;
          else unsupported = true;
          continue;
        }
        if (varbind.oid === `1.3.6.1.2.1.2.2.1.2.${ifIndex}`) {
          interfaceName = String(varbind.value);
        } else {
          const isSystemText = [
            HARDWARE_OIDS.sysDescr,
            HARDWARE_OIDS.sysName,
          ].includes(varbind.oid);
          const isPhysicalAddress = varbind.oid === `1.3.6.1.2.1.2.2.1.6.${ifIndex}`;
          if (isSystemText) {
            values[varbind.oid] = Buffer.isBuffer(varbind.value)
              ? varbind.value.toString()
              : typeof varbind.value === 'string'
                ? varbind.value
                : null;
          } else if (isPhysicalAddress) {
            values[varbind.oid] = physicalAddressValue(varbind.value);
          } else {
            values[varbind.oid] = varbind.oid.startsWith('1.3.6.1.2.1.31.1.1.1.')
              ? exactCounterValue(varbind.value)
              : numericValue(varbind.value);
          }
        }
        check.value = values[varbind.oid] ?? String(varbind.value);
        oidChecks.push(check);
      }

      const read = (suffix) => values[`1.3.6.1.2.1.2.2.1.${suffix}.${ifIndex}`] ?? null;
      const readHighCapacity = (suffix) => values[`1.3.6.1.2.1.31.1.1.1.${suffix}.${ifIndex}`] ?? null;
      const inOctetsHC = readHighCapacity(6);
      const outOctetsHC = readHighCapacity(10);
      const inPacketsHC = readHighCapacity(7);
      const outPacketsHC = readHighCapacity(11);
      const inOctets = inOctetsHC === null ? read(10) : Number(inOctetsHC);
      const outOctets = outOctetsHC === null ? read(16) : Number(outOctetsHC);
      const data = {
        supported: true,
        responded: true,
        sysDescr: values[HARDWARE_OIDS.sysDescr] ?? null,
        sysName: values[HARDWARE_OIDS.sysName] ?? null,
        ifPhysAddress: values[`1.3.6.1.2.1.2.2.1.6.${ifIndex}`] ?? null,
        sysUpTime: values['1.3.6.1.2.1.1.3.0'] ?? null,
        identityVerified: [HARDWARE_OIDS.sysDescr, HARDWARE_OIDS.sysName].some((oid) => (
          typeof values[oid] === 'string' && values[oid].trim().length > 0
        )),
        ifIndex: Number.isInteger(ifIndex) && ifIndex > 0 ? ifIndex : null,
        interfaceName,
        inOctets,
        outOctets,
        inOctetsHC,
        outOctetsHC,
        inPackets: inPacketsHC === null ? read(11) : Number(inPacketsHC),
        outPackets: outPacketsHC === null ? read(17) : Number(outPacketsHC),
        inPacketsHC,
        outPacketsHC,
        inErrors: read(14),
        outErrors: read(20),
        inDiscards: read(13),
        outDiscards: read(19),
        interfaceSpeed: (read(5) > 0 ? read(5) : null)
          ?? (readHighCapacity(15) > 0 ? readHighCapacity(15) * 1_000_000 : null),
        interfaceHighSpeedMbps: readHighCapacity(15),
        operationalStatus: read(8),
        countersSupported: Number.isInteger(ifIndex) && ifIndex > 0
          && inOctets !== null && outOctets !== null,
        highCapacitySupported: !highCapacityUnsupported
          && (inOctetsHC !== null || outOctetsHC !== null),
        oidChecks,
      };
      if (!data.ifIndex) data.reason = 'Configure an interface index to collect interface counters';
      else if (unsupported) data.reason = 'One or more requested interface counters are unsupported';
      else if (highCapacityUnsupported) data.reason = 'High-capacity counters are unsupported; standard interface counters are used';
      else if (data.inOctets !== null && data.outOctets !== null) {
        data.reason = 'Waiting for a second SNMP interface-counter sample';
      }
      const hardwareTables = await collectHardwareTables(session, options.beforeRequest);
      const hardware = parseHardwareVarbinds([...varbinds, ...hardwareTables.varbinds]);
      data.hardware = hardware;
      if (options.discoverInterfaces) {
        const interfaceDiscovery = await discoverSnmpInterfaces(session, options.beforeRequest);
        data.interfaces = interfaceDiscovery.interfaces;
        if (interfaceDiscovery.errors.length > 0) {
          data.interfaceDiscoveryErrors = interfaceDiscovery.errors.map(classifySnmpError);
        }
      }
      const tableMetrics = [
        {
          metricId: 'cpu_utilization',
          oid: HARDWARE_OIDS.hrProcessorLoadTable,
          value: hardware.cpu.source === 'host-resources-processor' ? hardware.cpu.utilization : null,
          unit: '%',
          available: hardware.cpu.source === 'host-resources-processor',
          reason: hardware.cpu.reason,
        },
        {
          metricId: 'cpu_utilization',
          oid: HARDWARE_OIDS.ciscoCpu5MinTable,
          value: hardware.cpu.source === 'cisco-cpm' ? hardware.cpu.utilization : null,
          unit: '%',
          available: hardware.cpu.source === 'cisco-cpm',
          reason: hardware.cpu.reason,
        },
        {
          metricId: 'memory_utilization',
          oid: '1.3.6.1.2.1.25.2.3.1',
          value: hardware.memory.utilization,
          unit: '%',
          available: hardware.memory.utilization !== null,
          reason: hardware.memory.reason,
        },
        {
          metricId: 'temperature',
          oid: '1.3.6.1.4.1.9.9.13.1.3.1',
          value: hardware.temperature.celsius,
          unit: '°C',
          available: hardware.temperature.celsius !== null,
          reason: hardware.temperature.reason,
        },
      ];
      for (const check of tableMetrics) {
        const table = hardwareTables.checks.find((entry) => entry.oid === check.oid);
        oidChecks.push({
          metricId: check.metricId,
          oid: check.oid,
          snmpVersion: device.snmpVersion || '2c',
          collectedAt,
          responseStatus: check.available ? 'AVAILABLE' : table?.error
            ? classifySnmpError(table.error)
            : 'UNSUPPORTED',
          value: check.value,
          unit: check.unit,
          reason: check.available ? null : check.reason,
          deviceId,
          interfaceId: null,
        });
      }
      data.oidChecks = oidChecks;
      session.close();
      return data;
      };
      return processResponse().catch((error) => {
        session.close();
        return {
          supported: true,
          responded: true,
          errorCode: 'COLLECTION_ERROR',
          reason: 'SNMP response processing failed',
          oidChecks: [{
            oid: '1.3.6.1.2.1.1.3.0',
            metricId: 'device_uptime',
            snmpVersion: device.snmpVersion || '2c',
            collectedAt,
            responseStatus: 'COLLECTION_ERROR',
            value: null,
            unit: 'tim-ticks',
            reason: 'SNMP response processing failed',
            deviceId,
            interfaceId: null,
          }],
        };
      });
  })();

  if (!result.supported || !result.ifIndex || result.inOctets === null || result.outOctets === null) {
    return result;
  }

  const stateKey = `${device._id}:${result.ifIndex}:${result.interfaceName || ''}`;
  const now = Date.now();
  const previous = snmpState.get(stateKey);
  if (previous) {
    const elapsedSeconds = (now - previous.timestamp) / 1000;
    const previousInOctets = previous.inOctetsHC ?? previous.inOctets;
    const previousOutOctets = previous.outOctetsHC ?? previous.outOctets;
    const currentInOctets = result.inOctetsHC ?? result.inOctets;
    const currentOutOctets = result.outOctetsHC ?? result.outOctets;
    const inCounterWidth = result.inOctetsHC !== null ? 64 : 32;
    const outCounterWidth = result.outOctetsHC !== null ? 64 : 32;
    const inDelta = previous.inCounterWidth === inCounterWidth
      ? computeCounterDelta(previousInOctets, currentInOctets, elapsedSeconds, inCounterWidth)
      : null;
    const outDelta = previous.outCounterWidth === outCounterWidth
      ? computeCounterDelta(previousOutOctets, currentOutOctets, elapsedSeconds, outCounterWidth)
      : null;
    const inPacketDelta = computeCounterDelta(
      previous.inPacketsHC ?? previous.inPackets,
      result.inPacketsHC ?? result.inPackets,
      elapsedSeconds,
      result.inPacketsHC !== null ? 64 : 32,
    );
    const outPacketDelta = computeCounterDelta(
      previous.outPacketsHC ?? previous.outPackets,
      result.outPacketsHC ?? result.outPackets,
      elapsedSeconds,
      result.outPacketsHC !== null ? 64 : 32,
    );
    result.elapsedSeconds = elapsedSeconds;
    result.inDelta = inDelta;
    result.outDelta = outDelta;
    result.inBps = computeThroughputBps(inDelta, elapsedSeconds);
    result.outBps = computeThroughputBps(outDelta, elapsedSeconds);
    result.inPacketsPerSecond = inPacketDelta === null ? null : inPacketDelta / elapsedSeconds;
    result.outPacketsPerSecond = outPacketDelta === null ? null : outPacketDelta / elapsedSeconds;
    result.counterReset = (
      inDelta === null && previousInOctets !== null && currentInOctets !== null
      && BigInt(currentInOctets) < BigInt(previousInOctets)
    ) || (
      outDelta === null && previousOutOctets !== null && currentOutOctets !== null
      && BigInt(currentOutOctets) < BigInt(previousOutOctets)
    );
    if (result.inBps !== null && result.outBps !== null) result.reason = null;
  }

  snmpState.set(stateKey, {
    inOctets: result.inOctetsHC === null ? result.inOctets : null,
    outOctets: result.outOctetsHC === null ? result.outOctets : null,
    inOctetsHC: result.inOctetsHC,
    outOctetsHC: result.outOctetsHC,
    inPackets: result.inPacketsHC === null ? result.inPackets : null,
    outPackets: result.outPacketsHC === null ? result.outPackets : null,
    inPacketsHC: result.inPacketsHC,
    outPacketsHC: result.outPacketsHC,
    inCounterWidth: result.inOctetsHC !== null ? 64 : 32,
    outCounterWidth: result.outOctetsHC !== null ? 64 : 32,
    timestamp: now,
  });
  return result;
}

async function testDeviceTelemetry(device) {
  const [simulationSetting, emergencySetting, networkPolicySetting] = await Promise.all([
    Setting.findOne({ key: 'SIMULATION_MODE' }),
    Setting.findOne({ key: 'EMERGENCY_STOP' }),
    Setting.findOne({ key: 'NETWORK_AUTHORIZATION_POLICY' }),
  ]);
  if (isEnabled(emergencySetting?.value, false) || isEmergencyStopActive()) {
    return { errorCode: 'EMERGENCY_STOP', message: 'Telemetry diagnostics are disabled while emergency stop is active' };
  }
  if (isEnabled(simulationSetting?.value, true)) {
    return { errorCode: 'SIMULATION_MODE', message: 'Disable simulation mode before testing live device telemetry' };
  }
  const approvedSubnets = await Subnet.find({
    status: 'active',
    approvalStatus: 'approved',
  }).lean();
  const networkAuthorizationPolicy = getNetworkAuthorizationPolicy(networkPolicySetting?.value);
  const authorization = authorizeMonitoringDevice(
    device,
    approvedSubnets,
    parseAllowlist(process.env.MONITORING_TARGET_ALLOWLIST),
    {
      authorizationMode: networkAuthorizationPolicy.mode,
      autoAuthorizeInterfaces: networkAuthorizationPolicy.autoAuthorizeInterfaces,
    },
  );
  if (!authorization.authorized) {
    return { errorCode: authorization.code, message: authorization.reason };
  }
  if (device.monitoringMethod !== 'snmp') {
    return { errorCode: 'NOT_CONFIGURED', message: 'SNMP is not selected for this device' };
  }

  const key = String(device._id);
  const now = Date.now();
  if (telemetryTestInProgress || now - lastTelemetryTestStartedAt < 1_000) {
    return { errorCode: 'TEST_BUSY', message: 'Another telemetry diagnostic is already running' };
  }
  const lastTestAt = telemetryTestTimes.get(key);
  if (lastTestAt !== undefined && now - lastTestAt < SNMP_TEST_COOLDOWN_MS) {
    return { errorCode: 'COOLDOWN', message: 'Wait before running another diagnostic for this device' };
  }

  telemetryTestInProgress = true;
  lastTelemetryTestStartedAt = now;
  telemetryTestTimes.set(key, now);
  const startedAt = Date.now();
  try {
    let snmpData;
    try {
      snmpData = await collectSnmp(device, {
        beforeRequest: () => diagnosticRateLimiter.acquire(),
        discoverInterfaces: true,
      });
    } catch (error) {
      const errorCode = classifySnmpError(error);
      return {
        deviceId: key,
        snmpVersion: device.snmpVersion || '2c',
        status: errorCode,
        reason: 'SNMP collection failed',
        collectedAt: new Date(),
        collectionDurationMs: Date.now() - startedAt,
        snmp: { errorCode, responded: false, oidChecks: [] },
      };
    }
    return {
      deviceId: key,
      snmpVersion: device.snmpVersion || '2c',
      status: snmpData.identityVerified
        ? 'AVAILABLE'
        : snmpData.errorCode || (snmpData.responded ? 'IDENTITY_UNAVAILABLE' : 'UNAVAILABLE'),
      reason: snmpData.responded && !snmpData.identityVerified
        ? 'SNMP responded but sysDescr.0 and sysName.0 were not returned'
        : snmpData.reason || null,
      collectedAt: new Date(),
      collectionDurationMs: Date.now() - startedAt,
      snmp: snmpData,
    };
  } finally {
    telemetryTestInProgress = false;
  }
}

async function upsertAlert(device, type, severity, message) {
  let alert = await Alert.findOne({
    device: device._id,
    type,
    status: { $in: ['ACTIVE', 'ACKNOWLEDGED'] },
  });

  if (alert) {
    alert.lastOccurredAt = new Date();
    alert.occurrenceCount = (alert.occurrenceCount || 1) + 1;
    alert.message = message;
    alert.severity = severity;
    await alert.save();
    return alert;
  }

  alert = await Alert.create({
    device: device._id,
    type,
    severity,
    message,
    firstOccurredAt: new Date(),
    lastOccurredAt: new Date(),
    occurrenceCount: 1,
  });
  const alertWithDevice = await Alert.findById(alert._id).populate('device', 'name ipAddress type location');
  getIO().emit('newAlert', alertWithDevice);
  return alert;
}

async function resolveAlert(device, type) {
  await Alert.updateMany(
    { device: device._id, type, status: { $in: ['ACTIVE', 'ACKNOWLEDGED'] } },
    { $set: { status: 'RESOLVED', resolvedAt: new Date() } },
  );
}

function httpAlertType(prefix, targetUrl) {
  return `${prefix}:${String(targetUrl || 'unknown')}`;
}

async function processHttpAlerts(device, httpResults = [], tlsWarningDays = thresholds.TLS_CERTIFICATE_WARNING_DAYS) {
  if (!device || !Array.isArray(httpResults)) return;

  const warningDays = Number.isFinite(Number(tlsWarningDays))
    ? Math.max(0, Number(tlsWarningDays))
    : 30;

  for (const result of httpResults) {
    const targetUrl = result?.targetUrl || 'unknown';
    const failureType = httpAlertType('HTTP_ENDPOINT_FAILURE', targetUrl);
    if (result?.available === true) {
      await resolveAlert(device, failureType);
    } else {
      const severity = result?.status === 'TLS_ERROR' ? 'CRITICAL' : 'HIGH';
      await upsertAlert(
        device,
        failureType,
        severity,
        `${device.name || device.ipAddress} HTTP check failed for ${targetUrl}: ${result?.error || result?.status || 'unavailable'}`,
      );
    }

    const remainingDays = Number(result?.tls?.remainingValidityDays);
    const certificateType = httpAlertType('TLS_CERTIFICATE_EXPIRING', targetUrl);
    if (Number.isFinite(remainingDays) && remainingDays <= warningDays) {
      const severity = remainingDays <= 7 ? 'CRITICAL' : 'HIGH';
      await upsertAlert(
        device,
        certificateType,
        severity,
        `${device.name || device.ipAddress} TLS certificate for ${targetUrl} expires in ${remainingDays} day(s)`,
      );
    } else {
      await resolveAlert(device, certificateType);
    }
  }
}

async function saveUnavailable(device, reason, collectionStatus = 'blocked') {
  const stateChanged = device.status !== 'UNKNOWN'
    || device.consecutiveFailureCount !== 0
    || device.consecutiveRecoveryCount !== 0
    || (device.healthStatus != null && device.healthStatus !== 'Unknown')
    || device.healthScore != null;
  if (stateChanged) {
    device.status = 'UNKNOWN';
    device.healthStatus = 'Unknown';
    device.healthScore = null;
    device.consecutiveFailureCount = 0;
    device.consecutiveRecoveryCount = 0;
    await device.save();
    getIO().emit('deviceUpdated', device.toJSON());
  }
  const metric = await Metric.create({
    device: device._id,
    metricSchemaVersion: 2,
    status: device.status,
    measurementSource: 'real',
    monitoringMode: 'real',
    availabilityStatus: 'unavailable',
    validity: 'unknown',
    collectionStatus,
    reasonUnavailable: reason,
    observationWindowStart: new Date(),
    observationWindowEnd: new Date(),
    cpuUtilization: null,
    memoryUtilization: null,
    incomingTraffic: null,
    outgoingTraffic: null,
    incomingThroughputBps: null,
    outgoingThroughputBps: null,
    derived: {
      unavailableMetrics: {
        deviceReachability: reason,
        cpuUtilization: 'No supported device-specific OID or authorized agent is configured',
        memoryUtilization: 'No supported device-specific OID or authorized agent is configured',
        inboundThroughput: reason,
        outboundThroughput: reason,
      },
    },
  });
  getIO().emit('metricAdded', metric);
  return metric;
}

async function processDevice(
  device,
  rateLimiter,
  localCounterSnapshot = null,
  approvedSubnets = null,
  networkAuthorizationMode = 'legacy_allowlists',
  autoAuthorizeInterfaces = false,
) {
  if (isEmergencyStopActive()) {
    await saveUnavailable(device, 'Emergency stop is active');
    return;
  }

  const allowlist = parseAllowlist(process.env.MONITORING_TARGET_ALLOWLIST);
  if (!simulationMode) {
    const activeSubnets = approvedSubnets || await Subnet.find({
      status: 'active',
      approvalStatus: 'approved',
    }).lean();
    const authorization = authorizeMonitoringDevice(
      device,
      activeSubnets,
      allowlist,
      { authorizationMode: networkAuthorizationMode, autoAuthorizeInterfaces },
    );
    if (!authorization.authorized) {
      await saveUnavailable(device, authorization.reason);
      return;
    }
  }

  const startedAt = Date.now();
  let reachable;
  let latency = null;
  let packetLoss = null;
  let rttMin = null;
  let rttMax = null;
  let rttStddev = null;
  let jitter = null;
  let cpuUtilization = null;
  let memoryUtilization = null;
  let incomingThroughputBps = null;
  let outgoingThroughputBps = null;
  let snmpData = null;
  let tcpData = null;
  let dnsData = null;
  let httpData = [];
  let tracerouteData = null;
  let reachabilityEval = null;
  let localInterface = null;
  let localInterfaceRates = null;
  let rawProbes = [];
  let collectionStatus = 'success';
  let reasonUnavailable = null;
  let availability = null;
  let downDeviceReachabilityOnly = false;

  if (simulationMode) {
    reachable = Math.random() > 0.05;
    latency = reachable ? Math.floor(Math.random() * 50) + 10 : null;
    packetLoss = reachable ? Math.floor(Math.random() * 3) : 100;
    if (reachable && Math.random() > 0.95) latency = Math.floor(Math.random() * 200) + 100;
    cpuUtilization = reachable ? Math.floor(Math.random() * 40) + 10 : null;
    memoryUtilization = reachable ? Math.floor(Math.random() * 30) + 20 : null;
    incomingThroughputBps = reachable ? Math.floor(Math.random() * 100000) : null;
    outgoingThroughputBps = reachable ? Math.floor(Math.random() * 80000) : null;
    availability = reachable ? 100 : 0;
    collectionStatus = 'simulated';
    reachabilityEval = {
      confirmedMethod: reachable ? (device.monitoringMethod === 'snmp' ? 'snmp' : 'icmp') : 'none',
      isReachable: Boolean(reachable),
      methodsChecked: [device.monitoringMethod === 'snmp' ? 'snmp' : 'icmp'],
      methodsResponding: reachable ? [device.monitoringMethod === 'snmp' ? 'snmp' : 'icmp'] : [],
      reason: reachable ? 'Simulated reachable' : 'Simulated unreachable',
    };
  } else {
    const probe = await probeIcmp(device.ipAddress, {
      count: 5,
      timeout: 1,
      intervalMs: 250,
      beforeProbe: async () => {
        if (isEmergencyStopActive()) return false;
        await rateLimiter.acquire();
        return !isEmergencyStopActive();
      },
    });
    if (probe.cancelled && isEmergencyStopActive()) {
      await saveUnavailable(device, 'Emergency stop became active during polling');
      return;
    }

    reachable = probe.reachable;
    latency = probe.rttAvg;
    packetLoss = probe.error ? null : probe.packetLoss;
    rttMin = probe.rttMin;
    rttMax = probe.rttMax;
    rttStddev = probe.rttStddev;
    availability = probe.error ? null : probe.availability;
    rawProbes = probe.probes;
    if (probe.error) {
      collectionStatus = 'error';
      reasonUnavailable = 'One or more ICMP probes failed to execute';
    } else if (probe.probeCount === 0) {
      collectionStatus = 'timeout';
    }

    const stats = computeStats(rawProbes.filter((sample) => sample.success).map((sample) => sample.rttMs));
    if (stats.count > 1) {
      jitter = computeJitter(rawProbes).jitterAvg;
    }

    downDeviceReachabilityOnly = downDeviceMonitoringMode === 'up_devices_only'
      && device.status === 'DOWN'
      && !probe.reachable;
    if (downDeviceReachabilityOnly) {
      reasonUnavailable = 'Device is DOWN; non-ICMP telemetry is skipped by the UP-only monitoring policy.';
    }

    if (!isEmergencyStopActive() && !downDeviceReachabilityOnly) {
      try {
        snmpData = await collectSnmp(device, { beforeRequest: () => rateLimiter.acquire() });
      } catch (error) {
        const errorCode = classifySnmpError(error);
        console.error(`SNMP collection failed for device ${device._id}: ${errorCode}`);
        snmpData = {
          supported: true,
          responded: false,
          errorCode,
          reason: 'SNMP collection failed',
        };
      }
      if (snmpData.responded) reachable = true;
      cpuUtilization = snmpData.hardware?.cpu?.utilization ?? null;
      memoryUtilization = snmpData.hardware?.memory?.utilization ?? null;
      if (snmpData.supported) {
        incomingThroughputBps = snmpData.inBps ?? null;
        outgoingThroughputBps = snmpData.outBps ?? null;
        if (!snmpData.countersSupported && !reasonUnavailable) {
          reasonUnavailable = snmpData.reason;
        }
      } else {
        if (!reasonUnavailable) {
          reasonUnavailable = snmpData.reason || 'SNMP telemetry is unavailable';
        }
      }
    }

    if (!downDeviceReachabilityOnly && device.configuredTcpPorts && device.configuredTcpPorts.length > 0) {
      const activePorts = device.configuredTcpPorts
        .filter((p) => p.enabled !== false)
        .map((p) => p.port)
        .slice(0, 10);
      if (activePorts.length > 0) {
        tcpData = await probeServices(device.ipAddress, activePorts, { timeoutMs: 1000 });
      }
    }

    if (!downDeviceReachabilityOnly) {
      try {
        dnsData = await probeDnsIntelligence(device.ipAddress, { timeoutMs: 1500, checkForward: false });
      } catch {}
    }
    if (!downDeviceReachabilityOnly && Array.isArray(device.configuredDnsChecks)) {
      const checks = device.configuredDnsChecks
        .filter((check) => check.enabled !== false && check.server && check.domain)
        .slice(0, 5);
      if (checks.length > 0) {
        const results = await Promise.all(checks.map((check) => probeDnsQuery(
          check.server,
          check.domain,
          { timeoutMs: check.timeoutMs, recordType: check.recordType },
        )));
        dnsData = { ...(dnsData || {}), queryResults: results };
      }
    }

    if (!downDeviceReachabilityOnly && Array.isArray(device.configuredHttpChecks)) {
      const checks = device.configuredHttpChecks
        .filter((check) => check.enabled !== false && typeof check.url === 'string')
        .slice(0, 5);
      if (checks.length > 0) {
        httpData = await Promise.all(checks.map((check) => probeHttp(check.url, {
          method: check.method,
          timeoutMs: check.timeoutMs,
          allowedHosts: [device.ipAddress, device.hostname],
        })));
        await processHttpAlerts(device, httpData);
      }
    }
    if (!downDeviceReachabilityOnly && device.tracerouteEnabled && !isEmergencyStopActive()) {
      await rateLimiter.acquire();
      tracerouteData = await runTraceroute(device.ipAddress, {
        maxHops: device.tracerouteMaxHops,
        timeoutMs: 15000,
      });
    }

    reachabilityEval = evaluateReachability({
      icmp: { reachable: probe.reachable, packetLoss: probe.packetLoss, error: probe.error },
      tcp: tcpData,
      snmp: snmpData,
    });
    reachable = reachabilityEval.isReachable;
    if (reachable && (latency === null || latency === undefined) && tcpData?.responseTimeMs) {
      latency = tcpData.responseTimeMs;
    }

    localInterface = downDeviceReachabilityOnly
      ? null
      : localCounterSnapshot?.interfaces.find(
        (entry) => entry.ipAddresses.includes(device.ipAddress),
      ) || null;
    if (localInterface) {
      const currentCounter = {
        ...localInterface,
        observedAt: localCounterSnapshot.observedAt,
      };
      const stateKey = `${device._id}:${localInterface.interfaceName}`;
      const previousCounter = localInterfaceCounterBaselines.get(stateKey);
      localInterfaceRates = previousCounter
        ? calculateInterfaceRates(previousCounter, currentCounter)
        : {
          incomingThroughputBps: null,
          outgoingThroughputBps: null,
          elapsedSeconds: null,
          inboundReason: 'Waiting for a second local interface-counter sample',
          outboundReason: 'Waiting for a second local interface-counter sample',
        };
      localInterfaceCounterBaselines.set(stateKey, currentCounter);

      if (!snmpData || (incomingThroughputBps === null && outgoingThroughputBps === null)) {
        incomingThroughputBps = localInterfaceRates.incomingThroughputBps;
        outgoingThroughputBps = localInterfaceRates.outgoingThroughputBps;
      }
    }
  }

  const useLocalInterfaceCounters = Boolean(
    localInterface
    && (!snmpData || (snmpData.inBps == null && snmpData.outBps == null)),
  );
  const trafficInterface = useLocalInterfaceCounters
    ? {
      interfaceId: `windows:${localInterface.interfaceName}`,
      source: 'windows-interface-counters',
      sourceProtocol: 'windows-netadapter',
      unit: 'bit/s',
      metadata: {
        interfaceName: localInterface.interfaceName,
        localIpAddress: device.ipAddress,
        elapsedSeconds: localInterfaceRates.elapsedSeconds,
        receivedBytes: localInterface.receivedBytes,
        sentBytes: localInterface.sentBytes,
      },
    }
    : snmpData?.ifIndex
      ? {
        interfaceId: `${snmpData.ifIndex}:${snmpData.interfaceName || 'unknown'}`,
        source: 'snmp-if-mib',
        sourceProtocol: 'snmp',
        unit: 'bit/s',
        metadata: { interfaceName: snmpData.interfaceName, interfaceIndex: snmpData.ifIndex },
      }
      : null;

  const previousStatus = device.status || 'UNKNOWN';
  const degraded = reachable && (
    (latency !== null && latency >= thresholds.LATENCY_WARNING) ||
    (packetLoss !== null && packetLoss >= thresholds.PACKET_LOSS_WARNING)
  );
  const currentStatus = transitionDeviceHealth(device, {
    reachable,
    degraded,
    collectionError: collectionStatus === 'error' && !reachable,
  }, {
    failureThreshold: thresholds.DEVICE_DOWN_FAILURE_THRESHOLD,
    recoveryThreshold: thresholds.DEVICE_UP_RECOVERY_THRESHOLD,
  });
  if (currentStatus !== previousStatus) {
    const transitionAt = new Date();
    device.statusTransitions = [
      ...(Array.isArray(device.statusTransitions) ? device.statusTransitions : []),
      { from: previousStatus, to: currentStatus, at: transitionAt },
    ].slice(-100);
    if (currentStatus === 'DOWN' && !device.downtimeStartedAt) {
      device.downtimeStartedAt = transitionAt;
    } else if (currentStatus === 'UP' && device.downtimeStartedAt) {
      const downtimeMs = Math.max(0, transitionAt.getTime() - new Date(device.downtimeStartedAt).getTime());
      device.totalDowntimeMs = (Number(device.totalDowntimeMs) || 0) + downtimeMs;
      device.lastRecoveryAt = transitionAt;
      device.downtimeStartedAt = null;
    }
  }

  // Calculate device health score components
  const healthResult = calculateOverallHealthScore({
    deviceStatus: currentStatus,
    availabilityPercent: availability,
    latency,
    packetLoss,
    jitter,
    inBps: incomingThroughputBps,
    outBps: outgoingThroughputBps,
    speedBps: snmpData ? snmpData.interfaceSpeed : null,
    inErrors: snmpData ? snmpData.inErrors : null,
    outErrors: snmpData ? snmpData.outErrors : null,
    inDiscards: snmpData ? snmpData.inDiscards : null,
    outDiscards: snmpData ? snmpData.outDiscards : null,
    cpuUtilization,
    memoryUtilization,
    temperatureCelsius: snmpData?.hardware?.temperature?.celsius ?? null,
    temperatureThreshold: snmpData?.hardware?.temperature?.thresholdCelsius ?? null,
  });

  const successfulRttSamples = rawProbes.filter((sample) => sample.success).map((sample) => sample.rttMs);
  const latencyMetrics = computeLatencyMetrics(successfulRttSamples.length > 0 ? successfulRttSamples : (latency !== null ? [latency] : []));
  const medianRtt = latencyMetrics.median;
  const p95Rtt = latencyMetrics.p95;
  const p99Rtt = latencyMetrics.p99;

  device.status = currentStatus;
  device.healthScore = healthResult.overallScore;
  device.healthStatus = healthResult.healthStatus;
  device.reachabilityMethod = reachabilityEval?.confirmedMethod || (reachable ? (snmpData?.responded ? 'snmp' : 'icmp') : 'none');
  if (snmpData?.sysName) device.snmpSysName = snmpData.sysName;
  if (!device.macAddress && snmpData?.ifPhysAddress) device.macAddress = snmpData.ifPhysAddress;
  device.latencyStats = latencyMetrics;
  if (dnsData) device.dnsIntelligence = dnsData;
  if (reachable) {
    device.lastSeen = new Date();
    device.lastVerifiedAt = new Date();
  }
  await device.save();

  const endedAt = new Date();
  const unavailableMetrics = {};
  const hardwareStatus = (metricId, value) => {
    if (simulationMode) return 'SIMULATED';
    if (value !== null && value !== undefined) return 'AVAILABLE';
    const failedCheck = snmpData?.oidChecks?.find((check) => (
      check.metricId === metricId
      && ['AUTHENTICATION_FAILED', 'TIMEOUT', 'COLLECTION_ERROR'].includes(check.responseStatus)
    ));
    return failedCheck?.responseStatus || snmpData?.errorCode || 'UNSUPPORTED';
  };
  if (!simulationMode) {
    if (cpuUtilization === null) {
      unavailableMetrics.cpuUtilization = (downDeviceReachabilityOnly && reasonUnavailable)
        || snmpData?.hardware?.cpu?.reason
        || snmpData?.reason
        || 'No supported CPU OID or authorized host agent is available';
    }
    if (memoryUtilization === null) {
      unavailableMetrics.memoryUtilization = (downDeviceReachabilityOnly && reasonUnavailable)
        || snmpData?.hardware?.memory?.reason
        || snmpData?.reason
        || 'No supported physical-memory OID or authorized host agent is available';
    }
    if (snmpData?.hardware?.temperature?.celsius == null) {
      unavailableMetrics.temperature = (downDeviceReachabilityOnly && reasonUnavailable)
        || snmpData?.hardware?.temperature?.reason
        || (!snmpData ? 'SNMP is not configured for this device' : null)
        || 'No supported environmental sensor OID responded';
    }
    if (latency === null) unavailableMetrics.rtt = 'No successful ICMP round-trip sample was collected';
    if (packetLoss === null) unavailableMetrics.packetLoss = reasonUnavailable || 'No valid packet-loss measurement was collected';
    if (!snmpData) {
      unavailableMetrics.deviceUptime = downDeviceReachabilityOnly
        ? reasonUnavailable
        : 'SNMP is not configured for this device';
      unavailableMetrics.interfaceErrors = downDeviceReachabilityOnly
        ? reasonUnavailable
        : 'SNMP interface telemetry is not configured';
      unavailableMetrics.interfaceDrops = downDeviceReachabilityOnly
        ? reasonUnavailable
        : 'SNMP interface telemetry is not configured';
    } else {
      if (snmpData.sysUpTime == null) unavailableMetrics.deviceUptime = snmpData.reason || 'Device did not provide sysUpTime';
      if (snmpData.inErrors === null || snmpData.outErrors === null) unavailableMetrics.interfaceErrors = snmpData.reason || 'Interface error counters are unsupported';
      if (snmpData.inDiscards === null || snmpData.outDiscards === null) unavailableMetrics.interfaceDrops = snmpData.reason || 'Interface discard counters are unsupported';
    }
    const remoteInterfaceReason = (downDeviceReachabilityOnly && reasonUnavailable)
      || snmpData?.reason
      || (device.monitoringMethod === 'snmp'
        ? 'Configure a supported SNMP community and interface index for this device'
        : 'No local interface has this device IP; configure SNMP interface counters for remote throughput');
    if (incomingThroughputBps === null) {
      unavailableMetrics.inboundThroughput = localInterfaceRates?.inboundReason || remoteInterfaceReason;
    }
    if (outgoingThroughputBps === null) {
      unavailableMetrics.outboundThroughput = localInterfaceRates?.outboundReason || remoteInterfaceReason;
    }
  }
  const metric = await Metric.create({
    device: device._id,
    metricSchemaVersion: 2,
    latency,
    rttMin,
    rttMax,
    rttStddev,
    medianRtt,
    p95Rtt,
    p99Rtt,
    jitter,
    packetLoss,
    availability,
    tcp: tcpData,
    dns: dnsData,
    http: httpData,
    traceroute: tracerouteData,
    monitoringTier: device.monitoringTier || 'authorized',
    status: currentStatus,
    cpuUtilization,
    memoryUtilization,
    incomingTraffic: incomingThroughputBps,
    outgoingTraffic: outgoingThroughputBps,
    incomingThroughputBps,
    outgoingThroughputBps,
    inboundPacketRate: snmpData ? snmpData.inPacketsPerSecond ?? null : null,
    outboundPacketRate: snmpData ? snmpData.outPacketsPerSecond ?? null : null,
    interfaceId: trafficInterface?.interfaceId,
    source: trafficInterface?.source || (simulationMode ? 'simulation' : 'icmp'),
    sourceProtocol: trafficInterface?.sourceProtocol || (simulationMode ? 'simulation' : 'icmp'),
    unit: trafficInterface?.unit || (simulationMode ? 'bit/s' : undefined),
    collectionStatus,
    reasonUnavailable,
    measurementSource: simulationMode ? 'simulated' : 'real',
    monitoringMode: simulationMode ? 'simulation' : 'real',
    availabilityStatus: latency === null && packetLoss === null && !snmpData?.responded
      ? 'unavailable'
      : 'available',
    validity: collectionStatus === 'error' ? 'unknown' : 'valid',
    observationWindowStart: new Date(startedAt),
    observationWindowEnd: endedAt,
    sampleCount: rawProbes.length,
    snmp: snmpData,
    hardware: {
      cpu: {
        utilization: cpuUtilization,
        load: snmpData?.hardware?.cpu?.load ?? null,
        perCore: snmpData?.hardware?.cpu?.perCore || [],
        source: simulationMode ? 'simulation' : snmpData?.hardware?.cpu?.source || null,
        reason: simulationMode
          ? 'Simulated value; not measured from this device'
          : unavailableMetrics.cpuUtilization || null,
      },
      memory: {
        utilization: memoryUtilization,
        totalBytes: snmpData?.hardware?.memory?.totalBytes ?? null,
        usedBytes: snmpData?.hardware?.memory?.usedBytes ?? null,
        freeBytes: snmpData?.hardware?.memory?.freeBytes ?? null,
        source: simulationMode ? 'simulation' : snmpData?.hardware?.memory?.source || null,
        reason: simulationMode
          ? 'Simulated value; not measured from this device'
          : unavailableMetrics.memoryUtilization || null,
      },
      system: {
        sysDescr: snmpData?.hardware?.system?.sysDescr ?? null,
        sysUpTime: snmpData?.sysUpTime ?? null,
        sysName: snmpData?.hardware?.system?.sysName ?? null,
        sysLocation: snmpData?.hardware?.system?.sysLocation ?? null,
      },
      temperature: {
        celsius: snmpData?.hardware?.temperature?.celsius ?? null,
        thresholdCelsius: snmpData?.hardware?.temperature?.thresholdCelsius ?? null,
        source: simulationMode ? null : snmpData?.hardware?.temperature?.source || null,
        reason: simulationMode
          ? 'Temperature is not simulated or measured'
          : unavailableMetrics.temperature || null,
      },
      availability: {
        cpu: hardwareStatus('cpu_utilization', cpuUtilization),
        memory: hardwareStatus('memory_utilization', memoryUtilization),
        temperature: simulationMode ? 'UNSUPPORTED'
          : hardwareStatus('temperature', snmpData?.hardware?.temperature?.celsius),
        uptime: simulationMode ? 'UNSUPPORTED'
          : hardwareStatus('device_uptime', snmpData?.sysUpTime),
      },
    },
    telemetryChecks: snmpData?.oidChecks || [],
    health: {
      overallScore: healthResult.overallScore,
      coveragePercent: healthResult.coveragePercent,
      healthStatus: healthResult.healthStatus,
      availabilityScore: healthResult.components.availability,
      performanceScore: healthResult.components.performance,
      trafficScore: healthResult.components.traffic,
      hardwareScore: healthResult.components.hardware,
      breakdown: healthResult.breakdown,
      explanation: healthResult.explanation,
    },
    reachability: {
      confirmedMethod: reachabilityEval?.confirmedMethod || 'none',
      isReachable: Boolean(reachable),
      methodsChecked: reachabilityEval?.methodsChecked || [],
      methodsResponding: reachabilityEval?.methodsResponding || [],
      reason: reachabilityEval?.reason || (reachable ? 'Reachable' : 'Unreachable'),
    },
    metadata: trafficInterface?.metadata,
    raw: rawProbes.length > 0 ? { probes: rawProbes } : undefined,
    derived: {
      pollingDurationMs: Date.now() - startedAt,
      inboundInterfaceErrors: snmpData ? snmpData.inErrors : null,
      outboundInterfaceErrors: snmpData ? snmpData.outErrors : null,
      inboundDroppedPackets: snmpData ? snmpData.inDiscards : null,
      outboundDroppedPackets: snmpData ? snmpData.outDiscards : null,
      interfaceSpeedBps: snmpData ? snmpData.interfaceSpeed : null,
      interfaceHighSpeedMbps: snmpData ? snmpData.interfaceHighSpeedMbps : null,
      interfaceOperationalStatus: snmpData ? snmpData.operationalStatus : null,
      deviceUptimeSeconds: snmpData && snmpData.sysUpTime !== null ? snmpData.sysUpTime / 100 : null,
      inboundInterfaceUtilizationPercent: snmpData && snmpData.interfaceSpeed > 0 && incomingThroughputBps !== null
        ? (incomingThroughputBps / snmpData.interfaceSpeed) * 100
        : null,
      outboundInterfaceUtilizationPercent: snmpData && snmpData.interfaceSpeed > 0 && outgoingThroughputBps !== null
        ? (outgoingThroughputBps / snmpData.interfaceSpeed) * 100
        : null,
      unavailableMetrics,
      interface: trafficInterface?.metadata,
    },
  });

  try {
    await processDeviceAnomalies({
      device,
      currentMetric: metric,
      thresholds,
    });
  } catch (anomalyErr) {
    console.error('Anomaly evaluation error:', anomalyErr.message);
  }

  // 1. Device Offline / Recovered Alerts
  if (currentStatus === 'DOWN') {
    await upsertAlert(device, 'DEVICE_DOWN', 'CRITICAL', `${device.name} is unreachable`);
  } else if (currentStatus === 'UP' || currentStatus === 'WARNING') {
    await resolveAlert(device, 'DEVICE_DOWN');
    if (previousStatus === 'DOWN') {
      const occurredAt = new Date();
      await Alert.create({
        device: device._id,
        type: 'DEVICE_RECOVERED',
        severity: 'LOW',
        message: `${device.name} has recovered`,
        status: 'RESOLVED',
        firstOccurredAt: occurredAt,
        lastOccurredAt: occurredAt,
        resolvedAt: occurredAt,
      });
    }
  }

  // 2. Latency / Packet Loss Alerts
  if (reachable && (
    (latency !== null && latency >= thresholds.LATENCY_CRITICAL) ||
    (packetLoss !== null && packetLoss >= thresholds.PACKET_LOSS_CRITICAL)
  )) {
    await upsertAlert(device, 'PERFORMANCE_DEGRADATION', 'HIGH', `${device.name} exceeded a critical latency or packet-loss threshold`);
  } else if (reachable && (
    (latency !== null && latency >= thresholds.LATENCY_WARNING) ||
    (packetLoss !== null && packetLoss >= thresholds.PACKET_LOSS_WARNING)
  )) {
    await upsertAlert(device, 'PERFORMANCE_DEGRADATION', 'MEDIUM', `${device.name} exceeded a warning latency or packet-loss threshold`);
  } else if (currentStatus !== 'UNKNOWN') {
    await resolveAlert(device, 'PERFORMANCE_DEGRADATION');
  }

  // 3. High CPU Alerts
  if (reachable && cpuUtilization !== null && cpuUtilization >= thresholds.CPU_CRITICAL) {
    await upsertAlert(device, 'HIGH_CPU', 'CRITICAL', `${device.name} CPU utilization is critical at ${cpuUtilization}%`);
  } else if (reachable && cpuUtilization !== null && cpuUtilization >= thresholds.CPU_WARNING) {
    await upsertAlert(device, 'HIGH_CPU', 'HIGH', `${device.name} CPU utilization is elevated at ${cpuUtilization}%`);
  } else if (currentStatus !== 'UNKNOWN' && cpuUtilization !== null) {
    await resolveAlert(device, 'HIGH_CPU');
  }

  // 4. High Memory Alerts
  if (reachable && memoryUtilization !== null && memoryUtilization >= thresholds.MEMORY_CRITICAL) {
    await upsertAlert(device, 'HIGH_MEMORY', 'CRITICAL', `${device.name} memory utilization is critical at ${memoryUtilization}%`);
  } else if (reachable && memoryUtilization !== null && memoryUtilization >= thresholds.MEMORY_WARNING) {
    await upsertAlert(device, 'HIGH_MEMORY', 'HIGH', `${device.name} memory utilization is elevated at ${memoryUtilization}%`);
  } else if (currentStatus !== 'UNKNOWN' && memoryUtilization !== null) {
    await resolveAlert(device, 'HIGH_MEMORY');
  }

  // 5. Interface Errors
  if (reachable && snmpData && ((snmpData.inErrors || 0) > 0 || (snmpData.outErrors || 0) > 0)) {
    await upsertAlert(device, 'INTERFACE_ERRORS', 'MEDIUM', `${device.name} detected interface errors (In: ${snmpData.inErrors || 0}, Out: ${snmpData.outErrors || 0})`);
  } else if (currentStatus !== 'UNKNOWN' && snmpData && snmpData.inErrors === 0 && snmpData.outErrors === 0) {
    await resolveAlert(device, 'INTERFACE_ERRORS');
  }

  // 6. Critical Device Health Alerts
  if (reachable && healthResult.overallScore !== null && healthResult.overallScore < thresholds.HEALTH_CRITICAL) {
    await upsertAlert(device, 'CRITICAL_DEVICE_HEALTH', 'CRITICAL', `${device.name} overall health score is critical (${healthResult.overallScore}/100)`);
  } else if (currentStatus !== 'UNKNOWN' && healthResult.overallScore !== null && healthResult.overallScore >= thresholds.HEALTH_CRITICAL) {
    await resolveAlert(device, 'CRITICAL_DEVICE_HEALTH');
  }

  const publicDevice = device.toJSON();
  const authorization = authorizeMonitoringDevice(
    device,
    approvedSubnets || [],
    parseAllowlist(process.env.MONITORING_TARGET_ALLOWLIST),
    {
      authorizationMode: networkAuthorizationMode,
      autoAuthorizeInterfaces,
    },
  );
  getIO().emit('deviceUpdated', {
    ...publicDevice,
    monitoringAuthorized: authorization.authorized,
    monitoringAuthorizationCode: authorization.code,
    monitoringAuthorizationReason: authorization.reason,
  });
  getIO().emit('metricAdded', metric);
}

function startMonitoring() {
  if (monitoringStarted) {
    console.log('Monitoring engine already started; skipping duplicate scheduler');
    return;
  }
  monitoringStarted = true;
  const concurrency = boundedInteger(process.env.MONITORING_MAX_CONCURRENCY, DEFAULT_CONCURRENCY, 1, 10);
  const maxProbesPerSecond = boundedInteger(process.env.MONITORING_MAX_PROBES_PER_SECOND, DEFAULT_MAX_PROBES_PER_SECOND, 1, 10);
  const semaphore = new Semaphore(concurrency);
  const rateLimiter = createRateLimiter({ maxPerSecond: maxProbesPerSecond });

  const runScheduledDiscovery = async () => {
    if (scheduledDiscoveryRunning || simulationMode || isEmergencyStopActive()) return;
    scheduledDiscoveryRunning = true;
    try {
      const dueSubnets = await Subnet.find({
        status: 'active',
        approvalStatus: 'approved',
        discoveryScheduleEnabled: true,
        nextDiscoveryAt: { $lte: new Date() },
      }).sort({ nextDiscoveryAt: 1 }).limit(10).lean();
      const discoveryAllowlist = parseAllowlist(process.env.DISCOVERY_ALLOWLIST);
      const [authorizationSetting, networkPolicySetting] = await Promise.all([
        Setting.findOne({ key: 'DISCOVERY_AUTHORIZATION_MODE' }),
        Setting.findOne({ key: 'NETWORK_AUTHORIZATION_POLICY' }),
      ]);
      const authorizationMode = getEffectiveDiscoveryAuthorizationMode(
        networkPolicySetting?.value,
        authorizationSetting?.value,
      );
      const subnet = dueSubnets.find((candidate) => (
        Boolean(candidate.scheduleConfiguredBy || candidate.approvedBy)
        && (candidate.authorizationSource !== 'interface_policy'
          || getNetworkAuthorizationPolicy(networkPolicySetting?.value).autoAuthorizeInterfaces)
        && isFreshInterfaceAuthorization(candidate)
        && Boolean(getApprovedSubnetDiscoveryHosts(candidate, discoveryAllowlist, authorizationMode).hosts)
      ));
      if (!subnet) return;
      await runDiscoveryForSubnet({
        subnetId: subnet._id,
        requestedBy: subnet.scheduleConfiguredBy || subnet.approvedBy,
        trigger: 'scheduled',
        options: { resolveDns: false, checkServices: false, ports: [] },
      });
    } catch (error) {
      if (error.statusCode !== 409 && error.statusCode !== 429) {
        console.error('Scheduled discovery failed:', error.statusCode || error.name || 'UnknownError');
      }
    } finally {
      scheduledDiscoveryRunning = false;
    }
  };

  const runCycle = async () => {
    try {
      await updateSettingsCache();
      if (isEmergencyStopActive()) {
        console.warn('Emergency stop is active; skipping monitoring cycle');
        return;
      }

      const now = Date.now();
      const [approvedSubnets, networkPolicySetting, activeCollectors] = await Promise.all([
        Subnet.find({ status: 'active', approvalStatus: 'approved' }).lean(),
        Setting.findOne({ key: 'NETWORK_AUTHORIZATION_POLICY' }),
        Collector.find({ status: 'active' })
          .select('_id lastHeartbeatAt lastReportAt status')
          .lean(),
      ]);
      const assignedDevices = await Device.find({
        monitoringStatus: true,
        enrollmentStatus: 'approved',
      }).select('+snmpCommunity +snmpAuthKey +snmpPrivKey');
      const collectorsById = new Map(activeCollectors.map((collector) => [
        String(collector._id),
        collector,
      ]));
      const devices = assignedDevices.filter((device) => (
        shouldPollDeviceLocally(device, collectorsById, now)
      ));
      const networkAuthorizationPolicy = getNetworkAuthorizationPolicy(networkPolicySetting?.value);
      const monitoringAllowlist = parseAllowlist(process.env.MONITORING_TARGET_ALLOWLIST);
      const dueDevices = devices.filter((device) => {
        const previousPoll = lastPolledAt.get(String(device._id)) || 0;
        if (!isDeviceDueForPolling(device, now, previousPoll) || isEmergencyStopActive()) return false;
        lastPolledAt.set(String(device._id), now);
        return true;
      });

      let localCounterSnapshot = null;
      const hasAuthorizedTargets = dueDevices.some((device) => (
        authorizeMonitoringDevice(
          device,
          approvedSubnets,
          monitoringAllowlist,
          {
            authorizationMode: networkAuthorizationPolicy.mode,
            autoAuthorizeInterfaces: networkAuthorizationPolicy.autoAuthorizeInterfaces,
          },
        ).authorized
      ));
      if (!simulationMode && process.platform === 'win32' && hasAuthorizedTargets) {
        try {
          localCounterSnapshot = await readWindowsInterfaceCounters();
        } catch (error) {
          console.error('Local Windows interface-counter collection failed:', error.message);
        }
      }

      await Promise.all(dueDevices.map(async (device) => {
        const release = await semaphore.acquire();
        try {
          if (!isEmergencyStopActive()) {
            await processDevice(
              device,
              rateLimiter,
              localCounterSnapshot,
              approvedSubnets,
              networkAuthorizationPolicy.mode,
              networkAuthorizationPolicy.autoAuthorizeInterfaces,
            );
          }
        } finally {
          release();
        }
      }));
    } catch (error) {
      console.error('Monitoring cycle failed:', error);
    }
  };

  monitoringTask = cron.schedule(`*/${POLL_INTERVAL_SECONDS} * * * * *`, () => {
    if (cycleRunning) return;
    cycleRunning = true;
    currentCyclePromise = runCycle().finally(() => {
      cycleRunning = false;
      currentCyclePromise = null;
    });
    return currentCyclePromise;
  });
  discoveryTask = cron.schedule('*/30 * * * * *', runScheduledDiscovery);
  interfaceAuthorizationTask = cron.schedule('*/1 * * * *', () => {
    synchronizeConnectedInterfaces()
      .catch((error) => console.error('Connected interface authorization sync failed:', error.name || 'UnknownError'));
  });
  passiveSyncTask = cron.schedule('*/1 * * * *', () => {
    if (!isEmergencyStopActive()) {
      syncPassiveInventory().catch(() => {});
    }
  });
  console.log('Monitoring engine started');
}

async function stopMonitoring() {
  if (monitoringTask) monitoringTask.stop();
  monitoringTask = null;
  if (discoveryTask) discoveryTask.stop();
  discoveryTask = null;
  if (interfaceAuthorizationTask) interfaceAuthorizationTask.stop();
  interfaceAuthorizationTask = null;
  if (passiveSyncTask) passiveSyncTask.stop();
  passiveSyncTask = null;
  monitoringStarted = false;
  if (currentCyclePromise) await currentCyclePromise;
}

module.exports = {
  startMonitoring,
  stopMonitoring,
  processDevice,
  processHttpAlerts,
  upsertAlert,
  resolveAlert,
  updateSettingsCache,
  collectSnmp,
  classifySnmpError,
  testDeviceTelemetry,
  isCollectorFresh,
  shouldPollDeviceLocally,
};
