const { normalizeMac } = require('./neighbourService');

function normalizeSysName(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

function isDeviceInApprovedSubnet(device, approvedHosts, subnetId) {
  return (device?.subnet && String(device.subnet) === String(subnetId))
    || approvedHosts.has(device?.ipAddress);
}

function compareMacMatchRecency(left, right) {
  const leftManual = left.enrollmentSource === 'manual' ? 1 : 0;
  const rightManual = right.enrollmentSource === 'manual' ? 1 : 0;
  if (leftManual !== rightManual) return rightManual - leftManual;

  const leftTime = new Date(left.lastDiscoveredAt || left.updatedAt || left.createdAt || 0).getTime();
  const rightTime = new Date(right.lastDiscoveredAt || right.updatedAt || right.createdAt || 0).getTime();
  return rightTime - leftTime || String(left._id).localeCompare(String(right._id));
}

function findIdentityMatch(candidate, devices, approvedHosts, subnetId) {
  const candidateMac = normalizeMac(candidate?.macAddress);
  const candidateSysName = normalizeSysName(candidate?.snmpSysName);
  const eligibleDevices = devices.filter((device) => (
    isDeviceInApprovedSubnet(device, approvedHosts, subnetId)
  ));
  const macMatches = candidateMac
    ? devices.filter((device) => normalizeMac(device.macAddress) === candidateMac)
    : [];
  const latestMacMatch = macMatches.sort(compareMacMatchRecency)[0];

  const subnetMacMatch = candidateMac
    ? eligibleDevices
      .filter((device) => normalizeMac(device.macAddress) === candidateMac)
      .sort(compareMacMatchRecency)[0]
    : null;

  return subnetMacMatch
    || latestMacMatch
    || eligibleDevices.find((device) => device.ipAddress === candidate.ipAddress)
    || (candidateSysName && eligibleDevices.find((device) => (
      normalizeSysName(device.snmpSysName) === candidateSysName
    )))
    || null;
}

async function reconcileDeviceIdentity(device, candidate, {
  subnetId,
  reason = 'approved-subnet-discovery',
  now = new Date(),
  save = true,
} = {}) {
  if (!device || !candidate?.ipAddress) return { changed: false, device };

  const previousIpAddress = device.ipAddress;
  const previousSubnetId = device.subnet ? String(device.subnet) : null;
  const nextMacAddress = normalizeMac(candidate.macAddress);
  const nextSysName = normalizeSysName(candidate.snmpSysName);
  const ipChanged = previousIpAddress !== candidate.ipAddress;
  const subnetChanged = Boolean(subnetId && previousSubnetId !== String(subnetId));

  if (ipChanged) {
    device.ipAddressChanges = [
      ...(Array.isArray(device.ipAddressChanges) ? device.ipAddressChanges : []),
      {
        previousIpAddress,
        newIpAddress: candidate.ipAddress,
        reason,
        observedAt: now,
      },
    ].slice(-100);
    device.ipAddress = candidate.ipAddress;
    console.info(JSON.stringify({
      event: 'device.ip-reconciled',
      deviceId: String(device._id),
      previousIpAddress,
      newIpAddress: candidate.ipAddress,
      reason,
      at: now.toISOString(),
    }));
  }

  if (!device.macAddress && nextMacAddress) device.macAddress = nextMacAddress;
  if (nextSysName) device.snmpSysName = candidate.snmpSysName.trim();
  if (subnetChanged) {
    device.subnet = subnetId;
    console.info(JSON.stringify({
      event: 'device.subnet-reconciled',
      deviceId: String(device._id),
      previousSubnetId,
      newSubnetId: String(subnetId),
      at: now.toISOString(),
    }));
  }
  device.lastSeen = now;
  device.lastVerifiedAt = now;
  device.lastDiscoveredAt = now;
  if (save) await device.save();

  return { changed: ipChanged || subnetChanged, device };
}

module.exports = {
  normalizeSysName,
  findIdentityMatch,
  reconcileDeviceIdentity,
};
