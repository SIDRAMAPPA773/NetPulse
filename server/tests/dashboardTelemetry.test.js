const test = require('node:test');
const assert = require('node:assert/strict');
const Device = require('../models/Device');
const Metric = require('../models/Metric');
const Setting = require('../models/Setting');
const { getDashboardSummary } = require('../controllers/metricController');

async function requestDashboardSummary(t, recentMeasurement, {
  availabilityAggregateResult = [],
  simulationMode = false,
  downDeviceMonitoringMode = 'all_devices',
  eligibleAvailabilityDevices = 1,
} = {}) {
  const originals = {
    countDocuments: Device.countDocuments,
    distinct: Device.distinct,
    findOne: Metric.findOne,
    aggregate: Metric.aggregate,
    settingFindOne: Setting.findOne,
  };
  let metricFilter;
  const distinctCalls = [];
  const aggregationPipelines = [];
  t.after(() => {
    Device.countDocuments = originals.countDocuments;
    Device.distinct = originals.distinct;
    Metric.findOne = originals.findOne;
    Metric.aggregate = originals.aggregate;
    Setting.findOne = originals.settingFindOne;
  });

  Device.countDocuments = async (filter = {}) => (
    filter.monitoringStatus && filter.enrollmentStatus === 'approved'
      ? eligibleAvailabilityDevices
      : 0
  );
  Device.distinct = async (...args) => {
    distinctCalls.push(args);
    return ['current-device-id'];
  };
  Metric.findOne = (filter) => {
    metricFilter = filter;
    return {
      sort() { return this; },
      select() { return this; },
      lean: async () => recentMeasurement,
    };
  };
  Metric.aggregate = async (pipeline) => {
    aggregationPipelines.push(pipeline);
    return pipeline[0]?.$match?.availability ? availabilityAggregateResult : [];
  };
  Setting.findOne = async ({ key }) => ({
    value: key === 'SIMULATION_MODE' ? simulationMode : downDeviceMonitoringMode,
  });

  let body;
  await getDashboardSummary({}, {
    json(value) {
      body = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  });
  return { body, metricFilter, aggregationPipelines, distinctCalls };
}

test('dashboard reports active real telemetry and availability for all approved devices', async (t) => {
  const createdAt = new Date();
  const { body, metricFilter, aggregationPipelines, distinctCalls } = await requestDashboardSummary(t, { createdAt }, {
    availabilityAggregateResult: [{
      successfulProbeEquivalent: 45,
      totalProbes: 50,
      observedDeviceIds: ['current-device-id'],
    }],
  });

  assert.equal(body.hasRecentRealTelemetry, true);
  assert.equal(body.latestRealMeasurementAt, createdAt);
  assert.equal(body.networkAvailabilityPercent, 90);
  assert.equal(body.availabilityCoveragePercent, 100);
  assert.equal(body.availabilityScope, 'all_devices');
  assert.equal(metricFilter.measurementSource, 'real');
  assert.deepEqual(metricFilter.collectionStatus, { $in: ['success', 'timeout'] });
  assert.equal(metricFilter.validity, 'valid');
  assert.deepEqual(metricFilter.device, { $in: ['current-device-id'] });
  assert.deepEqual(aggregationPipelines[0][0].$match.device, { $in: ['current-device-id'] });
  const availabilityMatch = aggregationPipelines[1][0].$match;
  assert.deepEqual(availabilityMatch.device, { $in: ['current-device-id'] });
  assert.deepEqual(availabilityMatch.measurementSource, 'real');
  assert.equal(availabilityMatch.validity, 'valid');
  assert.deepEqual(availabilityMatch.collectionStatus, { $in: ['success', 'timeout'] });
  assert.ok(Date.now() - availabilityMatch.createdAt.$gte.getTime() >= 59 * 60 * 1000);
  assert.ok(Date.now() - availabilityMatch.createdAt.$gte.getTime() <= 60 * 60 * 1000 + 5000);
  assert.equal(aggregationPipelines[1][1].$project.device, 1);
  assert.deepEqual(distinctCalls[1], ['_id', {
    monitoringStatus: true,
    enrollmentStatus: 'approved',
    monitoringTier: { $ne: 'observed' },
    isPassiveOnly: { $ne: true },
  }]);
  assert.ok(metricFilter.createdAt.$gte instanceof Date);
  assert.ok(Date.now() - metricFilter.createdAt.$gte.getTime() >= 59_000);
  assert.ok(Date.now() - metricFilter.createdAt.$gte.getTime() <= 61_000);
});

test('dashboard applies the UP-only policy to availability scope and probe aggregation', async (t) => {
  const { body, aggregationPipelines, distinctCalls } = await requestDashboardSummary(t, null, {
    downDeviceMonitoringMode: 'up_devices_only',
    eligibleAvailabilityDevices: 1,
    availabilityAggregateResult: [{
      successfulProbeEquivalent: 4,
      totalProbes: 5,
      observedDeviceIds: ['current-device-id'],
    }],
  });

  assert.equal(body.availabilityScope, 'up_devices_only');
  assert.equal(body.eligibleAvailabilityDevices, 1);
  assert.equal(body.networkAvailabilityPercent, 80);
  assert.deepEqual(distinctCalls[1][1].status, { $ne: 'DOWN' });
  assert.deepEqual(aggregationPipelines[1][0].$match.device, { $in: ['current-device-id'] });
});

test('dashboard does not report real telemetry active when no recent valid measurement exists', async (t) => {
  const { body } = await requestDashboardSummary(t, null);

  assert.equal(body.measurementSource, 'real');
  assert.equal(body.hasRecentRealTelemetry, false);
  assert.equal(body.latestRealMeasurementAt, null);
  assert.equal(body.networkAvailabilityPercent, null);
  assert.equal(body.availabilityCoveragePercent, 0);
});

test('dashboard computes simulated availability from the selected telemetry source', async (t) => {
  const { body, aggregationPipelines } = await requestDashboardSummary(t, null, {
    simulationMode: true,
    availabilityAggregateResult: [{
      successfulProbeEquivalent: 8,
      totalProbes: 10,
      observedDeviceIds: ['current-device-id'],
    }],
  });

  assert.equal(body.measurementSource, 'simulated');
  assert.equal(body.networkAvailabilityPercent, 80);
  assert.deepEqual(aggregationPipelines[1][0].$match.measurementSource, 'simulated');
  assert.equal(aggregationPipelines[1][0].$match.validity, 'valid');
  assert.equal(aggregationPipelines[1][0].$match.collectionStatus, 'simulated');
});

test('dashboard reports measured availability with incomplete device coverage', async (t) => {
  const { body } = await requestDashboardSummary(t, null, {
    eligibleAvailabilityDevices: 3,
    availabilityAggregateResult: [{
      successfulProbeEquivalent: 35,
      totalProbes: 50,
      observedDeviceIds: ['device-one', 'device-two'],
    }],
  });

  assert.equal(body.networkAvailabilityPercent, 70);
  assert.equal(body.availabilityObservedDevices, 2);
  assert.equal(body.eligibleAvailabilityDevices, 3);
  assert.equal(body.availabilityCoveragePercent, 66.7);
});
