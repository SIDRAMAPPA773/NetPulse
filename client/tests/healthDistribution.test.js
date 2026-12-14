import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeHealthDistribution } from '../src/utils/healthDistribution.js';
import { summarizeReachabilityMethods } from '../src/utils/reachabilityMethods.js';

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

test('reachability breakdown counts each method responding, including SNMP in multi-method checks', () => {
  const counts = summarizeReachabilityMethods([
    {
      reachabilityMethod: 'multi',
      latestMetric: {
        reachability: {
          methodsResponding: ['icmp', 'snmp'],
          passiveObservations: [],
        },
      },
    },
    {
      reachabilityMethod: 'snmp',
      latestMetric: {
        reachability: {
          methodsResponding: ['snmp'],
          passiveObservations: [],
        },
      },
    },
  ]);

  assert.deepEqual(counts, { ICMP: 1, TCP: 0, SNMP: 2, NEIGHBOUR: 0 });
});

test('reachability breakdown supports legacy single-method records and neighbour observations', () => {
  const counts = summarizeReachabilityMethods([
    { reachabilityMethod: 'tcp' },
    {
      latestMetric: {
        reachability: {
          methodsResponding: [],
          passiveObservations: ['neighbour'],
        },
      },
      reachabilityMethod: 'icmp',
    },
  ]);

  assert.deepEqual(counts, { ICMP: 0, TCP: 1, SNMP: 0, NEIGHBOUR: 1 });
});
