export function summarizeHealthDistribution(devices) {
  const distribution = { healthy: 0, warning: 0, critical: 0, unknown: 0 };

  devices.forEach((device) => {
    const status = String(device.healthStatus || 'UNKNOWN').trim().toUpperCase();
    if (status === 'HEALTHY') distribution.healthy += 1;
    else if (status === 'WARNING') distribution.warning += 1;
    else if (status === 'CRITICAL') distribution.critical += 1;
    else distribution.unknown += 1;
  });

  return distribution;
}
