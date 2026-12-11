const net = require('node:net');

const DEFAULT_DEV_FRONTEND_ORIGINS = ['http://localhost:3000'];

const WEAK_JWT_SECRETS = new Set([
  'secret',
  'jwt_secret',
  'changeme',
  'change-me',
  'replace-with-strong-secret',
  'your-secret-key',
  'supersecret',
  'password',
  '123456',
  'test',
  'dev',
  'development',
]);

const MIN_PROD_JWT_SECRET_LENGTH = 32;
const MAX_CONFIGURED_BODY_LIMIT_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling
const MIN_CONFIGURED_BODY_LIMIT_BYTES = 1024; // 1 KiB minimum

const DEFAULT_BODY_LIMITS = Object.freeze({
  auth: '16kb',
  aiHint: '1mb',
  format: '1mb',
  execution: '1mb',
  admin: '5mb',
  default: '256kb',
});

const DEFAULT_FORMAT_CONFIG = Object.freeze({
  maxConcurrentJobs: 1,
  timeoutMs: 5000,
  maxOutputBytes: 512 * 1024,
  workerMaxOldSpaceMb: 64,
});

const DEFAULT_RUNNER_CONFIG = Object.freeze({
  enabled: true,
  baseUrl: 'http://runner:8080',
  maxConcurrentJobs: 1,
  maxQueueSize: 3,
  queueTimeoutMs: 15_000,
  maxPerUserOutstanding: 1,
  maxEvalTimeoutMs: 180_000,
  recoveryCooldownMs: 1_500,
});

const DEFAULT_RATE_LIMITS = Object.freeze({
  generalWindowMs: 60_000,
  generalMax: 120,
  authWindowMs: 15 * 60_000,
  authMax: 10,
  aiHintWindowMs: 60_000,
  aiHintMax: 5,
  formatWindowMs: 60_000,
  formatMax: 10,
  runWindowMs: 60_000,
  runMax: 10,
  submitWindowMs: 60_000,
  submitMax: 5,
});

const WEAK_RUNNER_SECRETS = new Set([
  ...WEAK_JWT_SECRETS,
  'replace-with-strong-shared-secret',
  'runner-secret',
  'runner_api_secret',
]);

function parsePositiveIntEnv(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const trimmed = String(rawValue).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid configuration: ${name} must be a positive integer`);
  }
  return parsed;
}

function normalizeOrigin(rawOrigin) {
  return String(rawOrigin).trim().replace(/\/+$/, '');
}

function validateOriginUrl(rawOrigin, { isProduction }) {
  const normalized = normalizeOrigin(rawOrigin);
  if (!normalized) {
    throw new Error('Invalid configuration: FRONTEND_URL contains an empty origin');
  }
  if (normalized === '*' || normalized.includes('*')) {
    throw new Error('Invalid configuration: wildcard origins are not allowed in FRONTEND_URL');
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid configuration: FRONTEND_URL origin "${normalized}" is not a valid URL`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Invalid configuration: FRONTEND_URL must not contain credentials');
  }

  if (isProduction && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid configuration: production FRONTEND_URL origin "${normalized}" must use https://`
    );
  }
  if (!isProduction && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid configuration: FRONTEND_URL origin "${normalized}" must use http:// or https://`
    );
  }

  if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin !== normalized) {
    throw new Error(
      `Invalid configuration: FRONTEND_URL origin "${normalized}" must not include a path, query, or fragment`
    );
  }

  return parsed.origin;
}

function parseAllowedOrigins(rawFrontendUrl, { isProduction }) {
  if (rawFrontendUrl === undefined || rawFrontendUrl === null || String(rawFrontendUrl).trim() === '') {
    if (isProduction) {
      throw new Error('Missing required configuration: FRONTEND_URL must be set in production');
    }
    return [...DEFAULT_DEV_FRONTEND_ORIGINS];
  }

  const parts = String(rawFrontendUrl)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (parts.length === 0) {
    if (isProduction) {
      throw new Error('Missing required configuration: FRONTEND_URL must be set in production');
    }
    return [...DEFAULT_DEV_FRONTEND_ORIGINS];
  }

  const uniqueOrigins = [];
  for (const part of parts) {
    const valid = validateOriginUrl(part, { isProduction });
    if (!uniqueOrigins.includes(valid)) {
      uniqueOrigins.push(valid);
    }
  }
  return uniqueOrigins;
}

function validateJwtSecret(secret, { isProduction }) {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('Missing required configuration: JWT_SECRET must be set');
  }
  const trimmed = secret.trim();
  if (isProduction) {
    if (trimmed.length < MIN_PROD_JWT_SECRET_LENGTH) {
      throw new Error(
        `Invalid configuration: production JWT_SECRET must be at least ${MIN_PROD_JWT_SECRET_LENGTH} characters`
      );
    }
    if (WEAK_JWT_SECRETS.has(trimmed.toLowerCase())) {
      throw new Error('Invalid configuration: production JWT_SECRET must not use a weak or placeholder value');
    }
    if (new Set(trimmed).size < 8) {
      throw new Error('Invalid configuration: production JWT_SECRET has insufficient character diversity');
    }
  }
  return secret;
}

function validateMongoUri(uri) {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new Error('Missing required configuration: MONGO_URI must be set');
  }
  const trimmed = uri.trim();
  if (!trimmed.startsWith('mongodb://') && !trimmed.startsWith('mongodb+srv://')) {
    throw new Error('Invalid configuration: MONGO_URI must start with mongodb:// or mongodb+srv://');
  }
  return trimmed;
}

function parseBodyLimit(rawLimit, fallback, name) {
  if (rawLimit === undefined || rawLimit === null || String(rawLimit).trim() === '') {
    return fallback;
  }
  const trimmed = String(rawLimit).trim().toLowerCase();
  const match = /^(\d+)(b|kb|mb)$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid configuration: ${name} must be a positive size with unit b, kb, or mb (e.g. 16kb, 1mb, 5mb)`
    );
  }

  const amount = Number.parseInt(match[1], 10);
  const unit = match[2];
  const multiplier = unit === 'mb' ? 1024 * 1024 : unit === 'kb' ? 1024 : 1;
  const bytes = amount * multiplier;

  if (!Number.isSafeInteger(bytes) || bytes < MIN_CONFIGURED_BODY_LIMIT_BYTES || bytes > MAX_CONFIGURED_BODY_LIMIT_BYTES) {
    throw new Error(
      `Invalid configuration: ${name} must be between ${MIN_CONFIGURED_BODY_LIMIT_BYTES} bytes and ${MAX_CONFIGURED_BODY_LIMIT_BYTES} bytes`
    );
  }

  return trimmed;
}

function parseBooleanEnv(rawValue, fallback, name) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid configuration: ${name} must be "true" or "false"`);
}

function validateRunnerBaseUrl(rawUrl) {
  const value = (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === '')
    ? DEFAULT_RUNNER_CONFIG.baseUrl
    : String(rawUrl).trim().replace(/\/+$/, '');

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid configuration: RUNNER_BASE_URL "${value}" is not a valid URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid configuration: RUNNER_BASE_URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid configuration: RUNNER_BASE_URL must not contain credentials');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Invalid configuration: RUNNER_BASE_URL must not include a path, query, or fragment');
  }

  return parsed.origin;
}

function validateRunnerApiSecret(secret, { isProduction, executionEnabled }) {
  if (!executionEnabled) {
    return typeof secret === 'string' ? secret : '';
  }

  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('Missing required configuration: RUNNER_API_SECRET must be set when execution is enabled');
  }

  const trimmed = secret.trim();
  if (isProduction) {
    if (trimmed.length < MIN_PROD_JWT_SECRET_LENGTH) {
      throw new Error(
        `Invalid configuration: production RUNNER_API_SECRET must be at least ${MIN_PROD_JWT_SECRET_LENGTH} characters`
      );
    }
    if (WEAK_RUNNER_SECRETS.has(trimmed.toLowerCase())) {
      throw new Error('Invalid configuration: production RUNNER_API_SECRET must not use a weak or placeholder value');
    }
    if (new Set(trimmed).size < 8) {
      throw new Error('Invalid configuration: production RUNNER_API_SECRET has insufficient character diversity');
    }
  }
  return trimmed;
}

function parseTrustedProxyIps(rawValue, { isProduction }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    if (isProduction) {
      throw new Error(
        'Missing required configuration: TRUSTED_PROXY_IPS must be set in production to exact trusted proxy IP(s)'
      );
    }
    return [];
  }

  const parts = String(rawValue)
    .split(',')
    .map((item) => item.trim());

  if (parts.some((item) => item.length === 0)) {
    throw new Error('Invalid configuration: TRUSTED_PROXY_IPS contains an empty IP entry');
  }

  const ips = [];
  for (const item of parts) {
    if (item.includes('/') || item.includes('*') || net.isIP(item) === 0) {
      throw new Error(
        `Invalid configuration: TRUSTED_PROXY_IPS entry "${item}" must be an exact IPv4 or IPv6 address`
      );
    }
    if (item === '0.0.0.0' || item === '::') {
      throw new Error(
        `Invalid configuration: TRUSTED_PROXY_IPS entry "${item}" cannot be an unspecified address`
      );
    }
    if (!ips.includes(item)) {
      ips.push(item);
    }
  }

  return ips;
}

function loadAndValidateConfig(env = process.env, { requireMongoUri = true, requireRunnerConfig = true } = {}) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProduction = nodeEnv === 'production';

  const port = parsePositiveIntEnv(env.PORT, 5000, 'PORT');
  const jwtSecret = validateJwtSecret(env.JWT_SECRET, { isProduction });
  const mongoUri = requireMongoUri ? validateMongoUri(env.MONGO_URI) : (env.MONGO_URI || '');
  const allowedOrigins = parseAllowedOrigins(env.FRONTEND_URL, { isProduction });
  const jwtExpiresIn = (env.JWT_EXPIRES_IN && String(env.JWT_EXPIRES_IN).trim()) || '7d';

  const bodyLimits = {
    auth: parseBodyLimit(env.JSON_BODY_LIMIT_AUTH, DEFAULT_BODY_LIMITS.auth, 'JSON_BODY_LIMIT_AUTH'),
    aiHint: parseBodyLimit(env.JSON_BODY_LIMIT_AI_HINT, DEFAULT_BODY_LIMITS.aiHint, 'JSON_BODY_LIMIT_AI_HINT'),
    format: parseBodyLimit(env.JSON_BODY_LIMIT_FORMAT, DEFAULT_BODY_LIMITS.format, 'JSON_BODY_LIMIT_FORMAT'),
    execution: parseBodyLimit(env.JSON_BODY_LIMIT_EXECUTION, DEFAULT_BODY_LIMITS.execution, 'JSON_BODY_LIMIT_EXECUTION'),
    admin: parseBodyLimit(env.JSON_BODY_LIMIT_ADMIN, DEFAULT_BODY_LIMITS.admin, 'JSON_BODY_LIMIT_ADMIN'),
    default: parseBodyLimit(env.JSON_BODY_LIMIT_DEFAULT, DEFAULT_BODY_LIMITS.default, 'JSON_BODY_LIMIT_DEFAULT'),
  };

  const formatConfig = {
    maxConcurrentJobs: parsePositiveIntEnv(
      env.FORMAT_MAX_CONCURRENT_JOBS,
      DEFAULT_FORMAT_CONFIG.maxConcurrentJobs,
      'FORMAT_MAX_CONCURRENT_JOBS'
    ),
    timeoutMs: parsePositiveIntEnv(
      env.FORMAT_TIMEOUT_MS,
      DEFAULT_FORMAT_CONFIG.timeoutMs,
      'FORMAT_TIMEOUT_MS'
    ),
    maxOutputBytes: parsePositiveIntEnv(
      env.FORMAT_MAX_OUTPUT_BYTES,
      DEFAULT_FORMAT_CONFIG.maxOutputBytes,
      'FORMAT_MAX_OUTPUT_BYTES'
    ),
    workerMaxOldSpaceMb: parsePositiveIntEnv(
      env.FORMAT_WORKER_MAX_OLD_SPACE_MB,
      DEFAULT_FORMAT_CONFIG.workerMaxOldSpaceMb,
      'FORMAT_WORKER_MAX_OLD_SPACE_MB'
    ),
    enableNative: parseBooleanEnv(
      env.FORMAT_ENABLE_NATIVE,
      !isProduction,
      'FORMAT_ENABLE_NATIVE'
    ),
    enablePython: parseBooleanEnv(
      env.FORMAT_ENABLE_PYTHON,
      false,
      'FORMAT_ENABLE_PYTHON'
    ),
  };

  const executionEnabled = parseBooleanEnv(
    env.EXECUTION_ENABLED,
    DEFAULT_RUNNER_CONFIG.enabled,
    'EXECUTION_ENABLED'
  );

  const runnerMaxConcurrentJobs = parsePositiveIntEnv(
    env.RUNNER_MAX_CONCURRENT_JOBS,
    DEFAULT_RUNNER_CONFIG.maxConcurrentJobs,
    'RUNNER_MAX_CONCURRENT_JOBS'
  );
  if (runnerMaxConcurrentJobs > 4) {
    throw new Error('Invalid configuration: RUNNER_MAX_CONCURRENT_JOBS must not exceed 4');
  }

  const runnerMaxQueueSize = parsePositiveIntEnv(
    env.RUNNER_MAX_QUEUE_SIZE,
    DEFAULT_RUNNER_CONFIG.maxQueueSize,
    'RUNNER_MAX_QUEUE_SIZE'
  );
  if (runnerMaxQueueSize > 50) {
    throw new Error('Invalid configuration: RUNNER_MAX_QUEUE_SIZE must not exceed 50');
  }

  const runnerQueueTimeoutMs = parsePositiveIntEnv(
    env.RUNNER_QUEUE_TIMEOUT_MS,
    DEFAULT_RUNNER_CONFIG.queueTimeoutMs,
    'RUNNER_QUEUE_TIMEOUT_MS'
  );
  if (runnerQueueTimeoutMs > 120_000) {
    throw new Error('Invalid configuration: RUNNER_QUEUE_TIMEOUT_MS must not exceed 120000');
  }

  const runnerMaxEvalTimeoutMs = parsePositiveIntEnv(
    env.RUNNER_MAX_EVAL_TIMEOUT_MS,
    DEFAULT_RUNNER_CONFIG.maxEvalTimeoutMs,
    'RUNNER_MAX_EVAL_TIMEOUT_MS'
  );
  if (runnerMaxEvalTimeoutMs > 600_000) {
    throw new Error('Invalid configuration: RUNNER_MAX_EVAL_TIMEOUT_MS must not exceed 600000');
  }

  const runnerConfig = {
    enabled: executionEnabled,
    baseUrl: validateRunnerBaseUrl(env.RUNNER_BASE_URL),
    apiSecret: requireRunnerConfig
      ? validateRunnerApiSecret(env.RUNNER_API_SECRET, { isProduction, executionEnabled })
      : (typeof env.RUNNER_API_SECRET === 'string' ? env.RUNNER_API_SECRET.trim() : ''),
    maxConcurrentJobs: runnerMaxConcurrentJobs,
    maxQueueSize: runnerMaxQueueSize,
    queueTimeoutMs: runnerQueueTimeoutMs,
    maxPerUserOutstanding: DEFAULT_RUNNER_CONFIG.maxPerUserOutstanding,
    maxEvalTimeoutMs: runnerMaxEvalTimeoutMs,
    recoveryCooldownMs: DEFAULT_RUNNER_CONFIG.recoveryCooldownMs,
  };

  const trustedProxyIps = parseTrustedProxyIps(env.TRUSTED_PROXY_IPS, { isProduction });

  const rateLimits = {
    generalWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_GENERAL_WINDOW_MS,
      DEFAULT_RATE_LIMITS.generalWindowMs,
      'RATE_LIMIT_GENERAL_WINDOW_MS'
    ),
    generalMax: parsePositiveIntEnv(
      env.RATE_LIMIT_GENERAL_MAX,
      DEFAULT_RATE_LIMITS.generalMax,
      'RATE_LIMIT_GENERAL_MAX'
    ),
    authWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_AUTH_WINDOW_MS,
      DEFAULT_RATE_LIMITS.authWindowMs,
      'RATE_LIMIT_AUTH_WINDOW_MS'
    ),
    authMax: parsePositiveIntEnv(
      env.RATE_LIMIT_AUTH_MAX,
      DEFAULT_RATE_LIMITS.authMax,
      'RATE_LIMIT_AUTH_MAX'
    ),
    aiHintWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_AI_HINT_WINDOW_MS,
      DEFAULT_RATE_LIMITS.aiHintWindowMs,
      'RATE_LIMIT_AI_HINT_WINDOW_MS'
    ),
    aiHintMax: parsePositiveIntEnv(
      env.RATE_LIMIT_AI_HINT_MAX,
      DEFAULT_RATE_LIMITS.aiHintMax,
      'RATE_LIMIT_AI_HINT_MAX'
    ),
    formatWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_FORMAT_WINDOW_MS,
      DEFAULT_RATE_LIMITS.formatWindowMs,
      'RATE_LIMIT_FORMAT_WINDOW_MS'
    ),
    formatMax: parsePositiveIntEnv(
      env.RATE_LIMIT_FORMAT_MAX,
      DEFAULT_RATE_LIMITS.formatMax,
      'RATE_LIMIT_FORMAT_MAX'
    ),
    runWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_RUN_WINDOW_MS,
      DEFAULT_RATE_LIMITS.runWindowMs,
      'RATE_LIMIT_RUN_WINDOW_MS'
    ),
    runMax: parsePositiveIntEnv(
      env.RATE_LIMIT_RUN_MAX,
      DEFAULT_RATE_LIMITS.runMax,
      'RATE_LIMIT_RUN_MAX'
    ),
    submitWindowMs: parsePositiveIntEnv(
      env.RATE_LIMIT_SUBMIT_WINDOW_MS,
      DEFAULT_RATE_LIMITS.submitWindowMs,
      'RATE_LIMIT_SUBMIT_WINDOW_MS'
    ),
    submitMax: parsePositiveIntEnv(
      env.RATE_LIMIT_SUBMIT_MAX,
      DEFAULT_RATE_LIMITS.submitMax,
      'RATE_LIMIT_SUBMIT_MAX'
    ),
  };

  return {
    nodeEnv,
    isProduction,
    port,
    jwtSecret,
    jwtExpiresIn,
    mongoUri,
    allowedOrigins,
    bodyLimits,
    formatConfig,
    runnerConfig,
    trustedProxyIps,
    trustProxy: trustedProxyIps.length > 0 ? trustedProxyIps : false,
    rateLimits,
  };
}

module.exports = {
  DEFAULT_DEV_FRONTEND_ORIGINS,
  DEFAULT_BODY_LIMITS,
  DEFAULT_FORMAT_CONFIG,
  DEFAULT_RUNNER_CONFIG,
  DEFAULT_RATE_LIMITS,
  MIN_PROD_JWT_SECRET_LENGTH,
  MAX_CONFIGURED_BODY_LIMIT_BYTES,
  MIN_CONFIGURED_BODY_LIMIT_BYTES,
  normalizeOrigin,
  parseAllowedOrigins,
  parseBodyLimit,
  parseBooleanEnv,
  parseTrustedProxyIps,
  validateJwtSecret,
  validateMongoUri,
  validateRunnerBaseUrl,
  validateRunnerApiSecret,
  loadAndValidateConfig,
};
