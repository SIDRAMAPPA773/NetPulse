import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getActiveDiscoveryJob,
  isActiveDiscoveryStatus,
  isTerminalDiscoveryStatus,
} from '../src/services/discoveryState.js';

test('active discovery recognizes running and cancelling jobs', () => {
  assert.equal(isActiveDiscoveryStatus('running'), true);
  assert.equal(isActiveDiscoveryStatus('cancelling'), true);
  assert.equal(isActiveDiscoveryStatus('completed'), false);
});

test('terminal discovery statuses include completion, cancellation, and failure', () => {
  assert.equal(isTerminalDiscoveryStatus('completed'), true);
  assert.equal(isTerminalDiscoveryStatus('cancelled'), true);
  assert.equal(isTerminalDiscoveryStatus('failed'), true);
  assert.equal(isTerminalDiscoveryStatus('running'), false);
});

test('getActiveDiscoveryJob clears stale state when no active job remains', () => {
  assert.equal(getActiveDiscoveryJob([
    { _id: '1', status: 'completed' },
    { _id: '2', status: 'failed' },
  ]), null);

  assert.equal(getActiveDiscoveryJob([
    { _id: '1', status: 'completed' },
    { _id: '2', status: 'cancelling', subnet: 'subnet-2' },
  ])?._id, '2');
});
