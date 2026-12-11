const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { loadAndValidateConfig, normalizeOrigin } = require('./config/env');
const { connectDB, closeDB, isDBConnected } = require('./config/db');
const { createRateLimiters } = require('./middleware/rateLimiters');
const { createRunnerClient } = require('./services/runnerClient');
const { createExecutionAdmission } = require('./services/executionAdmission');
const { createAuthRoutes } = require('./routes/authRoutes');
const { createProblemRoutes } = require('./routes/problemRoutes');
const { createCompileRoutes } = require('./routes/compileRoutes');
const { createSubmissionRoutes } = require('./routes/submissionRoutes');
const { createFormatRoutes } = require('./routes/formatRoutes');
const { createAiRoutes } = require('./routes/aiRoutes');
const { createCompileController } = require('./controllers/compileController');
const { createSubmissionController } = require('./controllers/submissionController');
const { createFormatController } = require('./controllers/formatController');
const { requireAuth, requireRole } = require('./middleware/auth');
const { getAllUsers, updateUserRole } = require('./controllers/adminController');

function createCorsOptions(allowedOrigins) {
  return {
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }
      const normalized = normalizeOrigin(origin);
      if (allowedOrigins.includes(normalized)) {
        return callback(null, true);
      }
      const err = new Error('Not allowed by CORS');
      err.status = 403;
      return callback(err);
    },
    credentials: false,
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Retry-After'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  };
}

function createApp(options = {}) {
  const config = options.config || loadAndValidateConfig(process.env, {
    requireMongoUri: false,
    requireRunnerConfig: false,
  });
  const checkDbConnected = options.isDBConnected || isDBConnected;
  const rateLimiters = options.rateLimiters || createRateLimiters(config.rateLimits);

  const runnerClient = options.runnerClient || createRunnerClient({
    baseUrl: config.runnerConfig.baseUrl,
    apiSecret: config.runnerConfig.apiSecret,
  });

  const admission = options.executionAdmission || createExecutionAdmission({
    maxConcurrentJobs: config.runnerConfig.maxConcurrentJobs,
    maxQueueSize: config.runnerConfig.maxQueueSize,
    queueTimeoutMs: config.runnerConfig.queueTimeoutMs,
    maxPerUserOutstanding: config.runnerConfig.maxPerUserOutstanding,
    checkRunnerStatus: ({ requestId } = {}) => runnerClient.getStatus({ requestId }),
  });

  const formatHandler = options.formatHandler || createFormatController({
    limiter: admission.createFormatLimiterAdapter(),
    timeoutMs: config.formatConfig.timeoutMs,
    maxOutputBytes: config.formatConfig.maxOutputBytes,
    workerMaxOldSpaceMb: config.formatConfig.workerMaxOldSpaceMb,
    enableNative: config.formatConfig.enableNative,
    enablePython: config.formatConfig.enablePython,
  });

  const compileHandler = options.compileHandler || createCompileController({
    runnerClient,
    admission,
    executionEnabled: config.runnerConfig.enabled,
    maxEvalTimeoutMs: config.runnerConfig.maxEvalTimeoutMs,
  });

  const submissionHandler = options.submissionHandler || createSubmissionController({
    runnerClient,
    admission,
    executionEnabled: config.runnerConfig.enabled,
    maxEvalTimeoutMs: config.runnerConfig.maxEvalTimeoutMs,
  });

  const app = express();
  app.disable('x-powered-by');

  // 1. Proxy trust configured before any rate limiters:
  // Production trusts only the explicitly configured Caddy reverse proxy peer IP(s)
  // so peers on runner-internal or loopback cannot spoof X-Forwarded-For.
  if (config.trustProxy) {
    app.set('trust proxy', config.trustProxy);
  }

  // 2. Health probe is unauthenticated and exempt from CORS/rate limiting
  app.get('/health', (_req, res) => {
    if (checkDbConnected()) {
      return res.status(200).json({ status: 'ok', database: 'connected' });
    }
    return res.status(503).json({ status: 'unavailable', database: 'disconnected' });
  });

  // 3. Strict CORS before rate limiters so preflight OPTIONS and origin denials work cleanly
  app.use(cors(createCorsOptions(config.allowedOrigins)));

  // 4. General IP rate limiter executes BEFORE any route-specific JSON body parsing
  app.use(rateLimiters.generalLimiter);

  const defaultJsonParser = express.json({ limit: config.bodyLimits.default });

  // 5. Route modules with route-specific limiters and route-specific JSON body limits
  app.use('/', createAuthRoutes(rateLimiters.authLimiter, config.bodyLimits.auth));
  app.use('/', createProblemRoutes(config.bodyLimits.admin));
  app.use('/', createCompileRoutes(rateLimiters.runLimiter, config.bodyLimits.execution, compileHandler));
  app.use('/', createSubmissionRoutes(rateLimiters.submitLimiter, config.bodyLimits.execution, { createSubmission: submissionHandler }));
  app.use('/', createFormatRoutes(rateLimiters.formatLimiter, formatHandler, config.bodyLimits.format));
  app.use('/', createAiRoutes(rateLimiters.aiHintLimiter, config.bodyLimits.aiHint));

  app.get('/profile', requireAuth, (req, res) => {
    res.json({ message: `Hello ${req.user.username}, you are logged in as ${req.user.type}` });
  });

  // Admin User Management Routes (default 256kb body limit)
  app.get('/admin/users', requireAuth, requireRole('admin'), getAllUsers);
  app.patch('/admin/users/:id/role', requireAuth, requireRole('admin'), defaultJsonParser, updateUserRole);

  // Global error handler: avoids leaking stack traces, paths, secrets, or raw DB errors
  app.use((err, _req, res, _next) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: 'Request payload exceeds size limit' });
    }
    if (
      err &&
      (err.type === 'entity.parse.failed' ||
        (err instanceof SyntaxError && err.status === 400))
    ) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    if (err && err.status === 403 && err.message === 'Not allowed by CORS') {
      return res.status(403).json({ error: 'Not allowed by CORS' });
    }

    console.error('Unhandled request error:', err ? err.message || err : 'Unknown error');
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

function createShutdownHandler({
  server,
  closeDatabase = closeDB,
  admission = null,
  exitFn = process.exit,
  timeoutMs = 10_000,
}) {
  let shuttingDown = false;

  return async function shutdown(signal) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}. Starting graceful shutdown...`);

    if (admission && typeof admission.beginShutdown === 'function') {
      admission.beginShutdown();
    }

    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; forcing exit.');
      exitFn(1);
    }, timeoutMs);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    try {
      await new Promise((resolve) => {
        if (!server || !server.listening) {
          return resolve();
        }
        return server.close(() => resolve());
      });
      await closeDatabase();
      clearTimeout(forceTimer);
      console.log('Graceful shutdown complete.');
      exitFn(0);
    } catch (err) {
      clearTimeout(forceTimer);
      console.error('Error during graceful shutdown:', err ? err.message || err : 'Unknown error');
      exitFn(1);
    }
  };
}

async function startServer(options = {}) {
  const config = options.config || loadAndValidateConfig(options.env || process.env, {
    requireMongoUri: true,
    requireRunnerConfig: true,
  });
  const connectDatabase = options.connectDB || connectDB;
  const closeDatabase = options.closeDB || closeDB;

  await connectDatabase(config.mongoUri);

  const runnerClient = options.runnerClient || createRunnerClient({
    baseUrl: config.runnerConfig.baseUrl,
    apiSecret: config.runnerConfig.apiSecret,
  });
  const admission = options.executionAdmission || createExecutionAdmission({
    maxConcurrentJobs: config.runnerConfig.maxConcurrentJobs,
    maxQueueSize: config.runnerConfig.maxQueueSize,
    queueTimeoutMs: config.runnerConfig.queueTimeoutMs,
    maxPerUserOutstanding: config.runnerConfig.maxPerUserOutstanding,
    checkRunnerStatus: ({ requestId } = {}) => runnerClient.getStatus({ requestId }),
  });

  if (config.runnerConfig.enabled && typeof admission.verifyStartupRunnerState === 'function') {
    await admission.verifyStartupRunnerState();
  }

  const app = createApp({ ...options, config, runnerClient, executionAdmission: admission });
  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(config.port, () => {
      console.log(`Server running on port ${config.port}`);
      resolve(srv);
    });
    srv.on('error', reject);
  });

  const shutdown = createShutdownHandler({ server, closeDatabase, admission });
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { app, server, config, shutdown, admission };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Server startup aborted:', err ? err.message || err : 'Unknown error');
    process.exit(1);
  });
}

module.exports = {
  createApp,
  createCorsOptions,
  createShutdownHandler,
  startServer,
};