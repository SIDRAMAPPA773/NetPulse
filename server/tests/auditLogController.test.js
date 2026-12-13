const test = require('node:test');
const assert = require('node:assert/strict');
const AuditLog = require('../models/AuditLog');
const {
  listAuditLogs,
  exportAuditLogs,
  getAuditFilter,
  csvCell,
} = require('../controllers/auditLogController');

test('audit filters validate date ranges and escape regex input', () => {
  const filter = getAuditFilter({
    from: '2026-12-01',
    to: '2026-12-03',
    actor: 'admin+test@example.com',
    action: 'SETTING_UPDATED',
  });

  assert.equal(filter.timestamp.$gte.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(filter.timestamp.$lte.toISOString(), '2026-12-03T23:59:59.999Z');
  assert.deepEqual(filter.$or[0].performedByName, { $regex: 'admin\\+test@example\\.com', $options: 'i' });
  assert.deepEqual(filter.action, { $regex: 'SETTING_UPDATED', $options: 'i' });
  assert.throws(() => getAuditFilter({ from: 'not-a-date' }), /from must be a valid date/);
  assert.throws(() => getAuditFilter({ from: '2026-12-03', to: '2026-12-01' }), /from must be earlier/);
});

test('audit CSV escapes cells and neutralizes spreadsheet formulas', () => {
  assert.equal(csvCell('=HYPERLINK("https://example.com")'), '"\'=HYPERLINK(""https://example.com"")"');
  assert.equal(csvCell('normal, text'), '"normal, text"');
});

test('audit log listing applies filters and caps pagination', async (t) => {
  const originalFind = AuditLog.find;
  const originalCountDocuments = AuditLog.countDocuments;
  let actualFilter;
  let actualSkip;
  let actualLimit;
  const rows = [{ _id: 'audit-1', action: 'SETTING_UPDATED' }];
  t.after(() => {
    AuditLog.find = originalFind;
    AuditLog.countDocuments = originalCountDocuments;
  });
  AuditLog.find = (filter) => {
    actualFilter = filter;
    return {
      populate() { return this; },
      sort() { return this; },
      skip(value) { actualSkip = value; return this; },
      limit(value) { actualLimit = value; return this; },
      lean: async () => rows,
    };
  };
  AuditLog.countDocuments = async () => 204;

  let responseBody;
  await listAuditLogs({ query: { page: '4', limit: '1000', action: 'SETTING' } }, {
    json(value) { responseBody = value; return this; },
    status(code) { this.statusCode = code; return this; },
  });

  assert.deepEqual(actualFilter.action, { $regex: 'SETTING', $options: 'i' });
  assert.equal(actualSkip, 300);
  assert.equal(actualLimit, 100);
  assert.deepEqual(responseBody, { logs: rows, total: 204, page: 4, limit: 100, totalPages: 3 });
});

test('audit CSV export returns a downloadable CSV with no-store caching', async (t) => {
  const originalFind = AuditLog.find;
  const originalCountDocuments = AuditLog.countDocuments;
  const rows = [{
    timestamp: new Date('2026-12-09T12:00:00.000Z'),
    performedByName: 'Admin',
    performedByEmail: 'admin@example.com',
    action: 'SETTING_UPDATED',
    category: 'SETTING',
    targetName: 'LATENCY_WARNING',
    details: { previousValue: 100, newValue: 120 },
  }];
  t.after(() => {
    AuditLog.find = originalFind;
    AuditLog.countDocuments = originalCountDocuments;
  });
  AuditLog.find = () => ({
    populate() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => rows,
  });
  AuditLog.countDocuments = async () => rows.length;

  let headers;
  let body;
  await exportAuditLogs({ query: {} }, {
    set(value) { headers = value; return this; },
    send(value) { body = value; return this; },
    status(code) { this.statusCode = code; return this; },
  });

  assert.match(headers['Content-Disposition'], /netpulse-admin-audit-logs\.csv/);
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.match(body, /SETTING_UPDATED/);
  assert.match(body, /LATENCY_WARNING/);
});
