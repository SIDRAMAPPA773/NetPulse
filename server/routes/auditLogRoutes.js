const express = require('express');
const { listAuditLogs, exportAuditLogs } = require('../controllers/auditLogController');
const { protect, admin } = require('../middleware/auth');

const router = express.Router();

router.use(protect, admin);
router.get('/', listAuditLogs);
router.get('/export', exportAuditLogs);

module.exports = router;
