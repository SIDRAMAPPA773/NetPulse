function normalizeMethod(method) {
  const normalized = String(method || '').trim().toUpperCase();
  if (normalized.includes('ICMP')) return 'ICMP';
  if (normalized.includes('TCP')) return 'TCP';
  if (normalized.includes('SNMP')) return 'SNMP';
  if (normalized.includes('NEIGHBOUR') || normalized.includes('NEIGHBOR') || normalized.includes('ARP')) {
    return 'NEIGHBOUR';
  }
  return null;
}

export function summarizeReachabilityMethods(devices) {
  const counts = { ICMP: 0, TCP: 0, SNMP: 0, NEIGHBOUR: 0 };

  devices.forEach((device) => {
    const reachability = device.latestMetric?.reachability;
    const methods = Array.isArray(reachability?.methodsResponding)
      ? reachability.methodsResponding
      : [device.reachabilityMethod];
    const respondingMethods = new Set(methods.map(normalizeMethod).filter(Boolean));
    const passiveMethods = Array.isArray(reachability?.passiveObservations)
      ? reachability.passiveObservations
      : [];
    passiveMethods.map(normalizeMethod).filter(Boolean).forEach((method) => respondingMethods.add(method));

    respondingMethods.forEach((method) => {
      counts[method] += 1;
    });
  });

  return counts;
}
