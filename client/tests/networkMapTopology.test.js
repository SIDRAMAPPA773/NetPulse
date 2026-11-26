import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTopologyNodes,
  filterTopologyNodes,
} from '../src/services/networkMapTopology.js';

test('topology groups devices by registered subnet and places a recorded gateway above them', () => {
  const nodes = createTopologyNodes([
    {
      _id: 'gateway',
      name: 'Office gateway',
      ipAddress: '10.10.1.1',
      type: 'gateway',
      status: 'UP',
      subnet: 'office-id',
      gateway: '10.10.1.1',
    },
    {
      _id: 'workstation',
      name: 'Workstation',
      ipAddress: '10.10.1.2',
      type: 'pc',
      status: 'UNKNOWN',
      subnet: { _id: 'office-id' },
      gateway: '10.10.1.1',
    },
    {
      _id: 'printer',
      name: 'Printer',
      ipAddress: '10.20.1.2',
      type: 'printer',
      status: 'UP',
      subnet: 'lab-id',
    },
  ], [
    { _id: 'office-id', name: 'Office', cidr: '10.10.1.0/24' },
    { _id: 'lab-id', name: 'Lab', cidr: '10.20.1.0/24' },
  ]);

  const devices = nodes.filter((node) => node.data.kind === 'device');
  const officeHeader = nodes.find((node) => node.data.kind === 'subnet' && node.data.label === 'Office');
  const officeGateway = devices.find((node) => node.data.isDefaultGateway);
  const workstation = devices.find((node) => node.id === 'workstation');
  const labDevice = devices.find((node) => node.id === 'printer');

  assert.equal(devices.length, 3);
  assert.deepEqual(devices.map((node) => node.data.id).sort(), ['gateway', 'printer', 'workstation']);
  assert.equal(officeHeader.data.cidr, '10.10.1.0/24');
  assert.equal(officeGateway.data.ip, '10.10.1.1');
  assert.equal(officeGateway.data.groupId, workstation.data.groupId);
  assert.ok(officeGateway.position.y < workstation.position.y);
  assert.notEqual(workstation.data.groupId, labDevice.data.groupId);
  assert.equal(nodes.some((node) => 'source' in node || 'target' in node), false);
});

test('topology falls back to the most specific matching CIDR', () => {
  const nodes = createTopologyNodes([
    { _id: 'device', name: 'Nested subnet device', ipAddress: '10.10.2.15', status: 'UP' },
  ], [
    { _id: 'wide', name: 'Wide subnet', cidr: '10.10.0.0/16' },
    { _id: 'specific', name: 'Specific subnet', cidr: '10.10.2.0/24' },
  ]);

  const device = nodes.find((node) => node.data.kind === 'device');
  const header = nodes.find((node) => node.data.kind === 'subnet');
  assert.equal(device.data.groupId, 'subnet-specific');
  assert.equal(header.data.label, 'Specific subnet');
});

test('topology uses a clear placeholder when no default gateway is recorded', () => {
  const nodes = createTopologyNodes([
    { _id: 'device', name: 'Device', ipAddress: '10.10.1.2', status: 'UP' },
  ]);
  const gateway = nodes.find((node) => node.data.kind === 'gateway');

  assert.equal(gateway.data.gatewayKnown, false);
  assert.equal(gateway.data.ip, null);
});

test('topology does not show a recorded gateway that is outside its subnet', () => {
  const nodes = createTopologyNodes([
    {
      _id: 'device',
      name: 'Device',
      ipAddress: '10.10.1.2',
      status: 'UP',
      subnet: 'office-id',
      gateway: '10.20.1.1',
    },
  ], [
    { _id: 'office-id', name: 'Office', cidr: '10.10.1.0/24' },
  ]);
  const gateway = nodes.find((node) => node.data.kind === 'gateway');

  assert.equal(gateway.data.gatewayKnown, false);
  assert.equal(gateway.data.ip, null);
});

test('devices use a balanced grid within each subnet', () => {
  const devices = Array.from({ length: 5 }, (_, index) => ({
    _id: `device-${index}`,
    name: `Device ${index}`,
    ipAddress: `10.10.1.${index + 1}`,
    status: 'UP',
    subnet: 'office-id',
  }));
  const nodes = createTopologyNodes(devices, [
    { _id: 'office-id', name: 'Office', cidr: '10.10.1.0/24' },
  ]);

  assert.deepEqual(nodes
    .filter((node) => node.data.kind === 'device')
    .map((node) => node.position), [
    { x: 0, y: 226 },
    { x: 250, y: 226 },
    { x: 500, y: 226 },
    { x: 0, y: 391 },
    { x: 250, y: 391 },
  ]);
});

test('topology filters keep subnet context and only count matching device statuses', () => {
  const nodes = createTopologyNodes([
    { _id: 'online', name: 'Online host', ipAddress: '10.10.1.2', status: 'UP', subnet: 'office-id' },
    { _id: 'offline', name: 'Offline host', ipAddress: '10.10.1.3', status: 'DOWN', subnet: 'office-id' },
    { _id: 'other', name: 'Other host', ipAddress: '10.20.1.2', status: 'UP', subnet: 'lab-id' },
  ], [
    { _id: 'office-id', name: 'Office', cidr: '10.10.1.0/24' },
    { _id: 'lab-id', name: 'Lab', cidr: '10.20.1.0/24' },
  ]);
  const visible = filterTopologyNodes(nodes, 'office', 'UP');

  assert.deepEqual(
    visible.filter((node) => node.data.kind === 'device').map((node) => node.id),
    ['online'],
  );
  assert.deepEqual(
    visible.filter((node) => node.data.kind === 'subnet').map((node) => node.data.label),
    ['Office'],
  );
  assert.equal(visible.some((node) => node.data.kind === 'frame' && node.data.groupId === 'subnet-office-id'), true);
});
