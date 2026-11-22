const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isCollectorFresh,
  shouldPollDeviceLocally,
} = require('../services/monitoringEngine');

test('offline or never-contacted collectors no longer block local polling', () => {
  const now = Date.now();
  const collectors = new Map([
    ['never-contacted', { _id: 'never-contacted', status: 'active', lastHeartbeatAt: null, lastReportAt: null }],
    ['stale', { _id: 'stale', status: 'active', lastHeartbeatAt: new Date(now - 10 * 60 * 1000) }],
  ]);

  assert.equal(isCollectorFresh(collectors.get('never-contacted'), now), false);
  assert.equal(isCollectorFresh(collectors.get('stale'), now), false);
  assert.equal(shouldPollDeviceLocally({ collectorId: null }, collectors, now), true);
  assert.equal(shouldPollDeviceLocally({ collectorId: 'never-contacted' }, collectors, now), true);
  assert.equal(shouldPollDeviceLocally({ collectorId: 'stale' }, collectors, now), true);
});

test('recent collector activity keeps devices with that collector', () => {
  const now = Date.now();
  const collector = {
    _id: 'fresh',
    status: 'active',
    lastHeartbeatAt: new Date(now - 30 * 1000),
  };
  const collectors = new Map([['fresh', collector]]);

  assert.equal(isCollectorFresh(collector, now), true);
  assert.equal(shouldPollDeviceLocally({ collectorId: 'fresh' }, collectors, now), false);
});
