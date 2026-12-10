const crypto = require('node:crypto');
const express = require('express');
const { requireRunnerAuth } = require('./auth');
const { createConcurrencyLimiter } = require('./concurrency');
const { RESULT_STATUS, executeJob } = require('./executionEngine');
const {
  API_LIMITS,
  RequestValidationError,
  validateRunRequest,
  validateEvaluateRequest,
} = require('./validation');
const { bytesToMemoryKb, evaluateExecutionResults } = require('./verdict');

function formatRunResponse(jobResult) {
  if (jobResult.compile && jobResult.compile.status !== RESULT_STATUS.SUCCESS) {
    const c = jobResult.compile;
    return {
      status: c.status,
      stdout: '',
      stderr: c.stderr,
      compile_error: c.stderr || c.stdout || c.error?.message || 'Compilation failed',
      execution_time_ms: c.durationMs,
      memory_kb: bytesToMemoryKb(c.memoryPeakBytes),
    };
  }

  const exec = jobResult.executions[0];
  if (!exec) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      stdout: '',
      stderr: '',
      compile_error: null,
      execution_time_ms: 0,
      memory_kb: null,
    };
  }

  return {
    status: exec.status,
    stdout: exec.stdout,
    stderr: exec.stderr,
    compile_error: null,
    execution_time_ms: exec.durationMs,
    memory_kb: bytesToMemoryKb(exec.memoryPeakBytes),
  };
}

const MAX_TRACKED_REQUESTS = 256;
const TRACKED_REQUEST_TTL_MS = 10 * 60 * 1000;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function parseClientRequestId(req) {
  const raw = req.get?.('x-request-id');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!REQUEST_ID_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function createApp(options = {}) {
  const executeJobFn = options.executeJob || executeJob;
  const limiter = options.limiter || createConcurrencyLimiter(options.maxConcurrentJobs);
  const getSecret = options.getSecret || (() => process.env.RUNNER_API_SECRET);
  const runnerInstanceId = options.runnerInstanceId || crypto.randomUUID();
  const getStartupCleanupVerified =
    options.getStartupCleanupVerified ||
    (() => (typeof options.startupCleanupVerified === 'boolean'
      ? options.startupCleanupVerified
      : Boolean(options.executeJob)));

  let cleanupPendingCount = 0;
  let cleanupFailed = false;
  let jobsStarted = 0;
  const recentRequests = new Map();

  function recordRequestState(requestId, state) {
    if (!requestId) return;
    if (recentRequests.has(requestId)) {
      recentRequests.delete(requestId);
    } else if (recentRequests.size >= MAX_TRACKED_REQUESTS) {
      const oldestKey = recentRequests.keys().next().value;
      if (oldestKey !== undefined) {
        recentRequests.delete(oldestKey);
      }
    }
    recentRequests.set(requestId, { state, updatedAt: Date.now() });
  }

  function getTrackedRequestState(requestId) {
    if (!requestId || !REQUEST_ID_PATTERN.test(requestId)) {
      return 'unknown';
    }
    const entry = recentRequests.get(requestId);
    if (!entry) {
      return 'unknown';
    }
    if (Date.now() - entry.updatedAt > TRACKED_REQUEST_TTL_MS && entry.state !== 'active') {
      recentRequests.delete(requestId);
      return 'unknown';
    }
    return entry.state;
  }

  function onCleanupStateChange(pending) {
    cleanupPendingCount = Math.max(0, cleanupPendingCount + (pending ? 1 : -1));
  }

  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'runner' });
  });

  const apiRouter = express.Router();
  apiRouter.use(requireRunnerAuth(getSecret));
  apiRouter.use(express.json({ limit: API_LIMITS.MAX_HTTP_BODY_BYTES }));

  apiRouter.get('/status', (req, res) => {
    const rawQueryId = typeof req.query?.request_id === 'string' ? req.query.request_id.trim() : null;
    const recentRequestStatus = getTrackedRequestState(rawQueryId);
    const activeJobs = limiter.activeCount;
    const cleanupPending = cleanupPendingCount > 0;
    const startupVerified = Boolean(getStartupCleanupVerified());
    const acceptingJobs =
      startupVerified && !cleanupFailed && !cleanupPending && activeJobs < limiter.maxLimit;

    return res.status(200).json({
      status: startupVerified && !cleanupFailed ? 'ok' : 'unavailable',
      runner_instance_id: runnerInstanceId,
      jobs_started: jobsStarted,
      startup_cleanup_verified: startupVerified,
      active_jobs: activeJobs,
      cleanup_pending: cleanupPending,
      cleanup_failed: cleanupFailed,
      accepting_jobs: acceptingJobs,
      recent_request_status: recentRequestStatus,
    });
  });

  apiRouter.post('/run', async (req, res) => {
    const clientRequestId = parseClientRequestId(req);

    if (!getStartupCleanupVerified()) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({
        error: 'Runner startup cleanup verification has not completed',
      });
    }

    if (cleanupFailed) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({
        error: 'Runner sandbox cleanup is in a degraded state; operator intervention required',
      });
    }

    let validated;
    try {
      validated = validateRunRequest(req.body);
    } catch (err) {
      recordRequestState(clientRequestId, 'rejected');
      if (err instanceof RequestValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: 'Invalid request' });
    }

    if (!limiter.tryAcquire()) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({ error: 'Runner concurrency capacity exhausted' });
    }

    jobsStarted += 1;
    recordRequestState(clientRequestId, 'active');

    let released = false;
    const releaseSlot = (failedCleanup = false) => {
      if (failedCleanup) {
        cleanupFailed = true;
      }
      if (!released) {
        released = true;
        limiter.release();
      }
      recordRequestState(clientRequestId, failedCleanup || cleanupFailed ? 'cleanup_failed' : 'completed');
    };

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClose);

    try {
      const internalJobId = `job-${crypto.randomUUID()}`;
      const jobResult = await executeJobFn({
        jobId: internalJobId,
        language: validated.language,
        sourceCode: validated.source_code,
        testCases: [{ id: 'run', stdin: validated.stdin }],
        executionLimitsOverride: validated.limitsOverride,
        abortSignal: abortController.signal,
        onCleanupStateChange,
      });

      const failedCleanup = Boolean(jobResult?.cleanupFailed);
      releaseSlot(failedCleanup);

      if (res.writableEnded || abortController.signal.aborted) {
        return undefined;
      }

      if (failedCleanup || jobResult.status === RESULT_STATUS.INTERNAL_ERROR) {
        return res.status(500).json({
          error: 'Internal runner error',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      return res.status(200).json(formatRunResponse(jobResult));
    } catch {
      releaseSlot(false);
      if (!res.writableEnded) {
        return res.status(500).json({
          error: 'Internal runner error',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }
      return undefined;
    } finally {
      res.off('close', onClose);
      if (!released) {
        releaseSlot(false);
      }
    }
  });

  apiRouter.post('/evaluate', async (req, res) => {
    const clientRequestId = parseClientRequestId(req);

    if (!getStartupCleanupVerified()) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({
        error: 'Runner startup cleanup verification has not completed',
      });
    }

    if (cleanupFailed) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({
        error: 'Runner sandbox cleanup is in a degraded state; operator intervention required',
      });
    }

    let validated;
    try {
      validated = validateEvaluateRequest(req.body);
    } catch (err) {
      recordRequestState(clientRequestId, 'rejected');
      if (err instanceof RequestValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: 'Invalid request' });
    }

    if (!limiter.tryAcquire()) {
      recordRequestState(clientRequestId, 'rejected');
      return res.status(503).json({ error: 'Runner concurrency capacity exhausted' });
    }

    jobsStarted += 1;
    recordRequestState(clientRequestId, 'active');

    let released = false;
    const releaseSlot = (failedCleanup = false) => {
      if (failedCleanup) {
        cleanupFailed = true;
      }
      if (!released) {
        released = true;
        limiter.release();
      }
      recordRequestState(clientRequestId, failedCleanup || cleanupFailed ? 'cleanup_failed' : 'completed');
    };

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClose);

    try {
      const internalJobId = `job-${crypto.randomUUID()}`;
      const jobResult = await executeJobFn({
        jobId: internalJobId,
        language: validated.language,
        sourceCode: validated.source_code,
        testCases: validated.test_cases.map((tc) => ({
          id: tc.id,
          stdin: tc.input,
          expected_output: tc.expected_output,
          is_sample: tc.is_sample,
        })),
        discardOutputsAfterComparison: true,
        executionLimitsOverride: validated.limitsOverride,
        abortSignal: abortController.signal,
        onCleanupStateChange,
      });

      const failedCleanup = Boolean(jobResult?.cleanupFailed);
      releaseSlot(failedCleanup);

      if (res.writableEnded || abortController.signal.aborted) {
        return undefined;
      }

      if (failedCleanup) {
        return res.status(500).json({
          error: 'Internal runner error',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      const evaluation = evaluateExecutionResults(jobResult, validated.test_cases);

      if (evaluation.verdict === RESULT_STATUS.INTERNAL_ERROR) {
        return res.status(500).json({
          error: 'Internal runner error',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      return res.status(200).json({
        job_id: validated.clientJobId ?? internalJobId,
        ...evaluation,
      });
    } catch {
      releaseSlot(false);
      if (!res.writableEnded) {
        return res.status(500).json({
          error: 'Internal runner error',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }
      return undefined;
    } finally {
      res.off('close', onClose);
      if (!released) {
        releaseSlot(false);
      }
    }
  });

  app.use('/api/v1', apiRouter);

  app.use((err, _req, res, _next) => {
    if (err instanceof RequestValidationError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: 'Request payload exceeds size limit' });
    }
    if (
      err &&
      (err.type === 'entity.parse.failed' ||
        (err instanceof SyntaxError && err.status === 400))
    ) {
      return res.status(400).json({ error: 'Malformed JSON body' });
    }
    return res.status(500).json({ error: 'Internal runner error' });
  });

  return app;
}

module.exports = {
  createApp,
  formatRunResponse,
};
