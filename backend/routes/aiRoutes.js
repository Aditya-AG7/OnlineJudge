const express = require('express');
const { getHint } = require('../controllers/aiController');
const { requireAuth } = require('../middleware/auth');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createAiRoutes(aiHintLimiter, bodyLimit = DEFAULT_BODY_LIMITS.aiHint) {
  const router = express.Router();
  const limitMiddleware = aiHintLimiter ? [aiHintLimiter] : [];
  const jsonParser = express.json({ limit: bodyLimit });

  // Authentication and user-scoped rate limiting execute before JSON body parsing
  router.post('/ai/hint', requireAuth, ...limitMiddleware, jsonParser, getHint);

  return router;
}

const defaultRouter = createAiRoutes();

module.exports = defaultRouter;
module.exports.createAiRoutes = createAiRoutes;
