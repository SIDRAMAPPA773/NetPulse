import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeHealthDistribution } from '../src/utils/healthDistribution.js';

test('health distribution handles database title-case and uppercase statuses', () => {
  const distribution = summarizeHealthDistribution([
    { healthStatus: 'Healthy' },
    { healthStatus: 'WARNING' },
    { healthStatus: 'Critical' },
    { healthStatus: 'Unknown' },
  ]);

  assert.deepEqual(distribution, {
    healthy: 1,
    warning: 1,
    critical: 1,
    unknown: 1,
  });
});

test('health distribution counts missing and unrecognized statuses as unknown', () => {
  const distribution = summarizeHealthDistribution([
    {},
    { healthStatus: 'pending' },
  ]);

  assert.deepEqual(distribution, {
    healthy: 0,
    warning: 0,
    critical: 0,
    unknown: 2,
  });
});
