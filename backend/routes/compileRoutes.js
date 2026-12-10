const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { runCode } = require('../controllers/compileController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createCompileRoutes(bodyLimit = DEFAULT_BODY_LIMITS.execution) {
  const router = express.Router();
  const jsonParser = express.json({ limit: bodyLimit });

  router.post('/run', requireAuth, jsonParser, runCode);

  return router;
}

const defaultRouter = createCompileRoutes();

module.exports = defaultRouter;
module.exports.createCompileRoutes = createCompileRoutes;
