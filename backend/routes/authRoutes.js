const express = require('express');
const { register, login } = require('../controllers/authController');
const { DEFAULT_BODY_LIMITS } = require('../config/env');

function createAuthRoutes(authLimiter, bodyLimit = DEFAULT_BODY_LIMITS.auth) {
  const router = express.Router();
  const limitMiddleware = authLimiter ? [authLimiter] : [];
  const jsonParser = express.json({ limit: bodyLimit });

  // Rate limiting executes before JSON body parsing
  router.post('/register', ...limitMiddleware, jsonParser, register);
  router.post('/login', ...limitMiddleware, jsonParser, login);

  return router;
}

const defaultRouter = createAuthRoutes();

module.exports = defaultRouter;
module.exports.createAuthRoutes = createAuthRoutes;