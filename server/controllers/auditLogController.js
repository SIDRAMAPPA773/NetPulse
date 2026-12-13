const AuditLog = require('../models/AuditLog');

const MAX_PAGE_SIZE = 100;
const MAX_EXPORT_ROWS = 50_000;

function parseDate(value, label) {
  if (value === undefined) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    const error = new Error(`${label} must be a valid date`);
    error.statusCode = 400;
    throw error;
  }
  if (label === 'to' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    date.setUTCHours(23, 59, 59, 999);
  }
  return date;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getAuditFilter(query) {
  const filter = {};
  const timestamp = {};
  const from = parseDate(query.from, 'from');
  const to = parseDate(query.to, 'to');
  if (from) timestamp.$gte = from;
  if (to) timestamp.$lte = to;
  if (from && to && from > to) {
    const error = new Error('from must be earlier than or equal to to');
    error.statusCode = 400;
    throw error;
  }
  if (Object.keys(timestamp).length) filter.timestamp = timestamp;
  if (typeof query.action === 'string' && query.action.trim()) {
    filter.action = { $regex: escapeRegex(query.action.trim()), $options: 'i' };
  }
  if (typeof query.actor === 'string' && query.actor.trim()) {
    filter.$or = [
      { performedByName: { $regex: escapeRegex(query.actor.trim()), $options: 'i' } },
      { performedByEmail: { $regex: escapeRegex(query.actor.trim()), $options: 'i' } },
      { targetName: { $regex: escapeRegex(query.actor.trim()), $options: 'i' } },
    ];
  }
  return filter;
}

function csvCell(value) {
  const text = value == null
    ? ''
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);
  const safeText = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

function auditLogCsv(rows) {
  const columns = [
    'Timestamp',
    'Admin name',
    'Admin email',
    'Action',
    'Category',
    'Target ID',
    'Target name',
    'Details',
    'IP address',
  ];
  const lines = rows.map((row) => [
    row.timestamp?.toISOString?.() || row.timestamp,
    row.performedBy?.name || row.performedByName,
    row.performedBy?.email || row.performedByEmail,
    row.action,
    row.category,
    row.targetId,
    row.targetName,
    row.details,
    row.ipAddress,
  ].map(csvCell).join(','));
  return `\uFEFF${[columns.map(csvCell).join(','), ...lines].join('\r\n')}`;
}

const listAuditLogs = async (req, res) => {
  try {
    const filter = getAuditFilter(req.query);
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const [logs, total] = await Promise.all([
      AuditLog.find(filter)
        .populate('performedBy', 'name email')
        .sort({ timestamp: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.json({ logs, total, page, limit, totalPages: Math.ceil(total / limit) });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Unable to load audit logs',
    });
  }
};

const exportAuditLogs = async (req, res) => {
  try {
    const filter = getAuditFilter(req.query);
    const [rows, total] = await Promise.all([
      AuditLog.find(filter)
        .populate('performedBy', 'name email')
        .sort({ timestamp: -1, _id: -1 })
        .limit(MAX_EXPORT_ROWS)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="netpulse-admin-audit-logs.csv"',
      'Cache-Control': 'no-store',
      'X-Audit-Logs-Exported': String(rows.length),
      'X-Audit-Logs-Total': String(total),
      'X-Audit-Logs-Truncated': String(total > rows.length),
    });
    res.send(auditLogCsv(rows));
  } catch (error) {
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : 'Unable to export audit logs',
    });
  }
};

module.exports = { listAuditLogs, exportAuditLogs, getAuditFilter, auditLogCsv, csvCell };
