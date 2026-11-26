'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  MAX_REPORT_QUEUE,
  SiteCollector,
  getPingArguments,
  loadConfig,
  parseCidr,
  parsePingLatency,
  postJson,
} = require('../index');

function validEnv(overrides = {}) {
  return {
    NETPULSE_BACKEND_URL: 'https://netpulse.example/base/',
    NETPULSE_TOKEN: 'test-token.123',
    NETPULSE_SUBNET_CIDR: '192.168.20.0/30',
    ...overrides,
  };
}

test('requires a trusted HTTPS backend and strict private bounded CIDR', () => {
  assert.throws(() => loadConfig({}), /NETPULSE_BACKEND_URL is required/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_BACKEND_URL: 'http://netpulse.example' })), /HTTPS/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_BACKEND_URL: 'https://user:pass@netpulse.example' })), /HTTPS/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_BACKEND_URL: 'https://netpulse.example/?q=1' })), /query/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_BACKEND_URL: 'https://netpulse.example/#secret' })), /query/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_TOKEN: 'token with spaces' })), /bearer token/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_SUBNET_CIDR: '192.168.20.1/30' })), /canonical/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_SUBNET_CIDR: '192.168.0.0/23' })), /1 to 256/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_SUBNET_CIDR: '192.168.0.0/22' })), /1 to 256/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_SUBNET_CIDR: '192.168.20.0/30x' })), /strict IPv4 CIDR/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_SUBNET_CIDR: '172.32.0.0/24' })), /RFC1918/);
  assert.throws(() => loadConfig(validEnv({ NETPULSE_INTERVAL_SECONDS: '10' })), /at least 15/);
});

test('allows explicitly opted-in loopback HTTP only outside production', () => {
  const config = loadConfig(validEnv({
    NETPULSE_BACKEND_URL: 'http://127.0.0.1:5000/base',
    NETPULSE_ALLOW_INSECURE_LOCALHOST: 'true',
    NODE_ENV: 'development',
  }));
  assert.equal(config.heartbeatUrl, 'http://127.0.0.1:5000/base/api/collectors/ingest/heartbeat');

  assert.throws(() => loadConfig(validEnv({
    NETPULSE_BACKEND_URL: 'http://127.0.0.1:5000',
    NETPULSE_ALLOW_INSECURE_LOCALHOST: 'true',
    NODE_ENV: 'production',
  })), /loopback when NODE_ENV=development/);
  assert.throws(() => loadConfig(validEnv({
    NETPULSE_BACKEND_URL: 'http://192.168.1.10:5000',
    NETPULSE_ALLOW_INSECURE_LOCALHOST: 'true',
    NODE_ENV: 'development',
  })), /loopback when NODE_ENV=development/);
  assert.throws(() => loadConfig(validEnv({
    NETPULSE_BACKEND_URL: 'http://127.0.0.1:5000',
    NODE_ENV: 'development',
  })), /loopback when NODE_ENV=development/);
  assert.throws(() => loadConfig(validEnv({
    NETPULSE_BACKEND_URL: 'http://127.0.0.1:5000',
    NETPULSE_ALLOW_INSECURE_LOCALHOST: 'true',
  })), /loopback when NODE_ENV=development/);
});

test('normalizes endpoints and expands only usable subnet targets', () => {
  const config = loadConfig(validEnv());
  assert.equal(config.heartbeatUrl, 'https://netpulse.example/base/api/collectors/ingest/heartbeat');
  assert.equal(config.reportUrl, 'https://netpulse.example/base/api/collectors/ingest/report');
  assert.equal(config.intervalMs, 60_000);
  assert.deepEqual(config.subnet.targets, ['192.168.20.1', '192.168.20.2']);
  assert.equal(parseCidr('10.0.0.0/24').targets.length, 254);
  assert.deepEqual(parseCidr('10.0.0.0/31').targets, ['10.0.0.0', '10.0.0.1']);
  assert.deepEqual(parseCidr('10.0.0.1/32').targets, ['10.0.0.1']);
});

test('parses only finite plausible RTT values', () => {
  assert.equal(parsePingLatency('64 bytes from host: icmp_seq=1 ttl=64 time=1.25 ms'), 1.25);
  assert.equal(parsePingLatency('64 bytes from host: time<1 ms'), 0.5);
  assert.equal(parsePingLatency('Reply from host: bytes=32 time=12ms TTL=128'), 12);
  assert.equal(parsePingLatency('Reply from host: bytes=32 time<1ms TTL=128'), 0.5);
  assert.equal(parsePingLatency('time=Infinity ms'), null);
  assert.equal(parsePingLatency('time=60001 ms'), null);
  assert.equal(parsePingLatency('no RTT present'), null);
});

test('builds platform-specific ping arguments', () => {
  assert.deepEqual(getPingArguments('win32', '192.168.1.2', 1500), [
    '-n', '1', '-w', '1500', '192.168.1.2',
  ]);
  assert.deepEqual(getPingArguments('linux', '192.168.1.2', 1500), [
    '-n', '-c', '1', '-W', '2', '192.168.1.2',
  ]);
  assert.deepEqual(getPingArguments('darwin', '192.168.1.2', 1500), [
    '-n', '-c', '1', '-W', '1500', '192.168.1.2',
  ]);
});

test('posts collector payloads over explicitly configured loopback HTTP', async (t) => {
  let received;
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      received = {
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        payload: JSON.parse(body),
      };
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  await postJson(`http://127.0.0.1:${port}/ingest`, { activeTargets: 1 }, 'local-token');

  assert.deepEqual(received, {
    authorization: 'Bearer local-token',
    contentType: 'application/json',
    payload: { activeTargets: 1 },
  });
});

test('completes a collector cycle through the real loopback transport without network probes', async (t) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push({
        path: request.url,
        authorization: request.headers.authorization,
        payload: JSON.parse(body),
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const config = loadConfig(validEnv({
    NETPULSE_BACKEND_URL: `http://127.0.0.1:${server.address().port}`,
    NETPULSE_ALLOW_INSECURE_LOCALHOST: 'true',
    NODE_ENV: 'development',
  }));
  const collector = new SiteCollector({
    config,
    ping: async () => ({ reachable: true, latencyMs: 8 }),
    sleep: async () => {},
    now: () => new Date('2026-11-02T10:00:00.000Z'),
  });

  await collector.runCycle();

  assert.equal(requests.length, 2);
  assert.equal(requests[0].path, '/api/collectors/ingest/heartbeat');
  assert.equal(requests[0].authorization, 'Bearer test-token.123');
  assert.deepEqual(requests[0].payload, {
    agentVersion: '1.0.0',
    subnetCidr: '192.168.20.0/30',
    activeTargets: 2,
  });
  assert.equal(requests[1].path, '/api/collectors/ingest/report');
  assert.equal(requests[1].payload.observations.length, 2);
  assert.equal(requests[1].payload.observations[0].ipAddress, '192.168.20.1');
  assert.equal(collector.reportQueue.length, 0);
});

test('reports ping command failures once per cycle instead of silently marking every host down', async () => {
  const config = loadConfig(validEnv());
  const warnings = [];
  const calls = [];
  const collector = new SiteCollector({
    config,
    ping: async () => {
      const error = new Error('ping executable missing');
      error.code = 'ENOENT';
      throw error;
    },
    http: async (url, payload) => calls.push({ url, payload }),
    sleep: async () => {},
    logger: { warn: (message) => warnings.push(message) },
  });

  await collector.runCycle();

  assert.equal(warnings.filter((message) => message.includes('ICMP ping command failed')).length, 1);
  assert.ok(warnings[0].includes('ENOENT'));
  assert.equal(calls[1].payload.observations.every((item) => item.packetLoss === 100), true);
});

test('sends bounded observations and heartbeat through injected ping and HTTP', async () => {
  const config = loadConfig(validEnv({ NETPULSE_SCAN_RATE: '50' }));
  const calls = [];
  const collector = new SiteCollector({
    config,
    ping: async (ip) => ({ reachable: ip.endsWith('.1'), latencyMs: ip.endsWith('.1') ? 4.5 : null }),
    http: async (url, payload, token, options) => {
      calls.push({ url, payload, token, options });
    },
    sleep: async () => {},
    now: () => new Date('2026-11-02T10:00:00.000Z'),
  });

  await collector.runCycle();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, config.heartbeatUrl);
  assert.deepEqual(calls[0].payload, {
    agentVersion: '1.0.0',
    subnetCidr: '192.168.20.0/30',
    activeTargets: 1,
  });
  assert.equal(calls[0].token, 'test-token.123');
  assert.equal(calls[0].options.timeoutMs, 10_000);
  assert.equal(calls[1].url, config.reportUrl);
  assert.deepEqual(calls[1].payload.observations, [
    {
      ipAddress: '192.168.20.1',
      reachable: true,
      latencyMs: 4.5,
      packetLoss: 0,
      observedAt: '2026-11-02T10:00:00.000Z',
    },
    {
      ipAddress: '192.168.20.2',
      reachable: false,
      latencyMs: null,
      packetLoss: 100,
      observedAt: '2026-11-02T10:00:00.000Z',
    },
  ]);
  assert.equal(collector.reportQueue.length, 0);
});

test('retries with bounded exponential delay and retains a bounded report queue', async () => {
  const config = loadConfig(validEnv({ NETPULSE_SCAN_RATE: '50' }));
  const delays = [];
  const warnings = [];
  let failReports = true;
  const collector = new SiteCollector({
    config,
    ping: async () => ({ reachable: false, latencyMs: null }),
    http: async (url) => {
      if (url === config.reportUrl && failReports) {
        throw new Error('simulated outage');
      }
    },
    sleep: async (milliseconds) => delays.push(milliseconds),
    logger: { warn: (message) => warnings.push(message) },
  });

  for (let cycle = 0; cycle < 4; cycle += 1) {
    await collector.runCycle();
  }
  assert.equal(collector.reportQueue.length, MAX_REPORT_QUEUE);
  assert.equal(warnings.filter((message) => message.includes('dropping oldest')).length, 1);
  assert.ok(warnings.some((message) => message.includes('simulated outage')));
  assert.ok(delays.includes(250));
  assert.ok(delays.includes(500));

  failReports = false;
  await collector.runCycle();
  assert.ok(collector.reportQueue.length < MAX_REPORT_QUEUE);
});
