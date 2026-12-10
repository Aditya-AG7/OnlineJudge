const express = require('express');
const { formatCode } = require('../controllers/formatController');
const { requireAuth } = require('../middleware/auth');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createFormatRoutes(formatLimiter, formatHandler = formatCode, bodyLimit = DEFAULT_BODY_LIMITS.format) {
  const router = express.Router();
  const limitMiddleware = formatLimiter ? [formatLimiter] : [];
  const jsonParser = express.json({ limit: bodyLimit });

  // Authentication and user-scoped rate limiting execute before JSON body parsing
  router.post('/format', requireAuth, ...limitMiddleware, jsonParser, formatHandler);

  return router;
}

const defaultRouter = createFormatRoutes();

module.exports = defaultRouter;
module.exports.createFormatRoutes = createFormatRoutes;
