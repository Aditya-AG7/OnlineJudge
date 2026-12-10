const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { runCode } = require('../controllers/compileController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createCompileRoutes(
  runLimiter,
  bodyLimit = DEFAULT_BODY_LIMITS.execution,
  runHandler = runCode
) {
  const router = express.Router();
  const limitMiddleware = runLimiter ? [runLimiter] : [];
  const jsonParser = express.json({ limit: bodyLimit });

  // Authentication and user-scoped rate limiting execute before JSON body parsing
  router.post('/run', requireAuth, ...limitMiddleware, jsonParser, runHandler);

  return router;
}

const defaultRouter = createCompileRoutes();

module.exports = defaultRouter;
module.exports.createCompileRoutes = createCompileRoutes;
