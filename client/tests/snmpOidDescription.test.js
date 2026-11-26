import test from 'node:test';
import assert from 'node:assert/strict';
import { describeSnmpOid } from '../src/services/snmpOidDescription.js';

test('describes diagnostic OIDs using their telemetry metric', () => {
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.2.1.2.2.1.10.3', metricId: 'inbound_throughput' }),
    'Cumulative bytes received; used to calculate inbound throughput.',
  );
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.2.1.1.3.0', metricId: 'device_uptime' }),
    'Time since the device or SNMP agent last restarted, measured in hundredths of a second.',
  );
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.4.1.2021.11.11.0', metricId: 'cpu_utilization' }),
    'Percentage of CPU time spent idle; used to derive overall CPU utilization.',
  );
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.4.1.2021.4.5.0', metricId: 'memory_utilization' }),
    'Total physical memory, reported in kilobytes.',
  );
});

test('describes common system and interface OIDs when metric metadata is missing', () => {
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.2.1.1.1.0' }),
    'Device model, operating system, and SNMP agent details.',
  );
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.2.1.2.2.1.6.3' }),
    'Hardware address (MAC address) of the interface.',
  );
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.2.1.31.1.1.1.15.3' }),
    'Link speed or capacity of the selected network interface.',
  );
});

test('provides a clear fallback for unrecognized OIDs', () => {
  assert.equal(
    describeSnmpOid({ oid: '1.3.6.1.4.1.99999.1.2.3' }),
    'Additional details about the selected network interface.',
  );
});
