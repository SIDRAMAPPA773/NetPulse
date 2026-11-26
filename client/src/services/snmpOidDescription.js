const METRIC_DESCRIPTIONS = {
  system_description: 'Device model, operating system, and SNMP agent details.',
  device_uptime: 'Time since the device or SNMP agent last restarted.',
  system_name: 'The device hostname configured in its SNMP agent.',
  cpu_utilization: 'CPU usage reported by a device-specific or host-resources MIB.',
  memory_utilization: 'Memory usage reported by the device.',
  temperature: 'Temperature from a supported hardware sensor.',
  interface_speed: 'Link speed or capacity of the selected network interface.',
  inbound_throughput: 'Cumulative bytes received; used to calculate inbound throughput.',
  outbound_throughput: 'Cumulative bytes sent; used to calculate outbound throughput.',
  inbound_packet_rate: 'Cumulative count of packets received on the interface.',
  outbound_packet_rate: 'Cumulative count of packets sent on the interface.',
  interface_operational_status: 'Whether the interface is currently up, down, or in another state.',
  inbound_dropped_packets: 'Packets discarded while arriving on the interface.',
  outbound_dropped_packets: 'Packets discarded while leaving the interface.',
  inbound_interface_errors: 'Receive errors reported for the interface.',
  outbound_interface_errors: 'Transmit errors reported for the interface.',
  interface_telemetry: 'Additional details about the selected network interface.',
};

const IF_MIB_DESCRIPTIONS = {
  2: 'Interface name or description.',
  5: METRIC_DESCRIPTIONS.interface_speed,
  6: METRIC_DESCRIPTIONS.inbound_throughput,
  7: METRIC_DESCRIPTIONS.inbound_packet_rate,
  8: METRIC_DESCRIPTIONS.interface_operational_status,
  10: METRIC_DESCRIPTIONS.inbound_throughput,
  11: METRIC_DESCRIPTIONS.inbound_packet_rate,
  13: METRIC_DESCRIPTIONS.inbound_dropped_packets,
  14: METRIC_DESCRIPTIONS.inbound_interface_errors,
  16: METRIC_DESCRIPTIONS.outbound_throughput,
  17: METRIC_DESCRIPTIONS.outbound_packet_rate,
  19: METRIC_DESCRIPTIONS.outbound_dropped_packets,
  20: METRIC_DESCRIPTIONS.outbound_interface_errors,
};

const HIGH_CAPACITY_IF_MIB_DESCRIPTIONS = {
  1: 'Interface name.',
  6: METRIC_DESCRIPTIONS.inbound_throughput,
  7: METRIC_DESCRIPTIONS.inbound_packet_rate,
  10: METRIC_DESCRIPTIONS.outbound_throughput,
  11: METRIC_DESCRIPTIONS.outbound_packet_rate,
  15: METRIC_DESCRIPTIONS.interface_speed,
};

export function describeSnmpOid(check) {
  const oid = String(check?.oid || '');
  if (oid === '1.3.6.1.2.1.1.1.0') return METRIC_DESCRIPTIONS.system_description;
  if (oid === '1.3.6.1.2.1.1.3.0') {
    return 'Time since the device or SNMP agent last restarted, measured in hundredths of a second.';
  }
  if (oid === '1.3.6.1.2.1.1.5.0') return METRIC_DESCRIPTIONS.system_name;
  if (oid === '1.3.6.1.4.1.2021.11.9.0') return 'Percentage of CPU time spent in user mode.';
  if (oid === '1.3.6.1.4.1.2021.11.10.0') return 'Percentage of CPU time spent in system mode.';
  if (oid === '1.3.6.1.4.1.2021.11.11.0') {
    return 'Percentage of CPU time spent idle; used to derive overall CPU utilization.';
  }
  if (oid === '1.3.6.1.4.1.2021.4.5.0') return 'Total physical memory, reported in kilobytes.';
  if (oid === '1.3.6.1.4.1.2021.4.6.0') return 'Available physical memory, reported in kilobytes.';
  if (oid.startsWith('1.3.6.1.4.1.9.9.109.') || oid === '1.3.6.1.4.1.9.2.1.58.0') {
    return METRIC_DESCRIPTIONS.cpu_utilization;
  }
  if (oid.startsWith('1.3.6.1.4.1.2021.11.')) return METRIC_DESCRIPTIONS.cpu_utilization;
  if (oid.startsWith('1.3.6.1.4.1.2021.4.')) return METRIC_DESCRIPTIONS.memory_utilization;
  if (oid.startsWith('1.3.6.1.4.1.9.9.13.1.3.')) return 'Temperature reading from a Cisco environmental sensor.';
  if (oid.startsWith('1.3.6.1.4.1.9.9.13.1.4.')) return 'Configured temperature alarm threshold for a Cisco environmental sensor.';
  if (oid.startsWith('1.3.6.1.2.1.25.3.3.1.2.')) return 'CPU load reported for a processor core.';
  if (oid.startsWith('1.3.6.1.2.1.25.2.3.1.')) {
    return 'Storage table used to determine physical memory size and usage.';
  }

  const highCapacityColumn = oid.match(/^1\.3\.6\.1\.2\.1\.31\.1\.1\.1\.(\d+)\.\d+$/)?.[1];
  if (highCapacityColumn) {
    return HIGH_CAPACITY_IF_MIB_DESCRIPTIONS[highCapacityColumn]
      || METRIC_DESCRIPTIONS.interface_telemetry;
  }

  const ifMibColumn = oid.match(/^1\.3\.6\.1\.2\.1\.2\.2\.1\.(\d+)\.\d+$/)?.[1];
  if (ifMibColumn === '6') return 'Hardware address (MAC address) of the interface.';
  if (ifMibColumn) {
    return IF_MIB_DESCRIPTIONS[ifMibColumn] || METRIC_DESCRIPTIONS.interface_telemetry;
  }

  if (check?.metricId && METRIC_DESCRIPTIONS[check.metricId]) {
    return METRIC_DESCRIPTIONS[check.metricId];
  }
  return METRIC_DESCRIPTIONS.interface_telemetry;
}
