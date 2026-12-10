const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { DEFAULT_RATE_LIMITS } = require('../config/env');

function buildLimitHandler(message) {
  return (_req, res) => {
    res.status(429).json({ error: message });
  };
}

function getSafeIpKey(req) {
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || '127.0.0.1');
}

function getAuthenticatedUserKey(req) {
  if (req.user && req.user.id) {
    return `user:${String(req.user.id)}`;
  }
  return `ip:${getSafeIpKey(req)}`;
}

function createRateLimiters(rateLimits = DEFAULT_RATE_LIMITS) {
  const generalLimiter = rateLimit({
    windowMs: rateLimits.generalWindowMs ?? DEFAULT_RATE_LIMITS.generalWindowMs,
    limit: rateLimits.generalMax ?? DEFAULT_RATE_LIMITS.generalMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getSafeIpKey,
    handler: buildLimitHandler('Too many requests, please try again later.'),
  });

  const authLimiter = rateLimit({
    windowMs: rateLimits.authWindowMs ?? DEFAULT_RATE_LIMITS.authWindowMs,
    limit: rateLimits.authMax ?? DEFAULT_RATE_LIMITS.authMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getSafeIpKey,
    handler: buildLimitHandler('Too many authentication attempts, please try again later.'),
  });

  const aiHintLimiter = rateLimit({
    windowMs: rateLimits.aiHintWindowMs ?? DEFAULT_RATE_LIMITS.aiHintWindowMs,
    limit: rateLimits.aiHintMax ?? DEFAULT_RATE_LIMITS.aiHintMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getAuthenticatedUserKey,
    handler: buildLimitHandler('Too many AI hint requests, please wait a moment and try again.'),
  });

  const formatLimiter = rateLimit({
    windowMs: rateLimits.formatWindowMs ?? DEFAULT_RATE_LIMITS.formatWindowMs,
    limit: rateLimits.formatMax ?? DEFAULT_RATE_LIMITS.formatMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getAuthenticatedUserKey,
    handler: buildLimitHandler('Too many code formatting requests, please wait a moment and try again.'),
  });

  const runLimiter = rateLimit({
    windowMs: rateLimits.runWindowMs ?? DEFAULT_RATE_LIMITS.runWindowMs,
    limit: rateLimits.runMax ?? DEFAULT_RATE_LIMITS.runMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getAuthenticatedUserKey,
    handler: buildLimitHandler('Too many code run requests, please wait a moment and try again.'),
  });

  const submitLimiter = rateLimit({
    windowMs: rateLimits.submitWindowMs ?? DEFAULT_RATE_LIMITS.submitWindowMs,
    limit: rateLimits.submitMax ?? DEFAULT_RATE_LIMITS.submitMax,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: getAuthenticatedUserKey,
    handler: buildLimitHandler('Too many submission requests, please wait a moment and try again.'),
  });

  return {
    generalLimiter,
    authLimiter,
    aiHintLimiter,
    formatLimiter,
    runLimiter,
    submitLimiter,
  };
}

module.exports = {
  createRateLimiters,
  getSafeIpKey,
  getAuthenticatedUserKey,
};
