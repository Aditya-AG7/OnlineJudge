const crypto = require('node:crypto');
const express = require('express');
const { requireRunnerAuth } = require('./auth');
const { createConcurrencyLimiter } = require('./concurrency');
const { resolveResourceProfile } = require('./resourceLimits');
const { RESULT_STATUS, executeJob } = require('./executionEngine');
const { persistCleanupFailureState } = require('./cleanupState');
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
  const getBrokerEngine =
    typeof options.getBrokerEngine === 'function'
      ? options.getBrokerEngine
      : () => options.brokerEngine || null;
  const isProductionMode = () =>
    options.isProduction !== undefined
      ? Boolean(options.isProduction)
      : process.env.NODE_ENV === 'production';

  const executeJobFn = (params) => {
    const broker = getBrokerEngine();
    if (broker) {
      return broker.executeJob(params);
    }
    if (typeof options.executeJob === 'function') {
      return options.executeJob(params);
    }
    if (isProductionMode()) {
      return Promise.resolve({
        status: RESULT_STATUS.INTERNAL_ERROR,
        compile: null,
        executions: [],
        cleanupFailed: false,
        resourceLimitFailed: false,
        brokerUnavailable: true,
        error: new Error('Native execution broker is required in production mode'),
      });
    }
    return executeJob(params);
  };
  const getEffectiveResourceProfile =
    typeof options.getResourceProfile === 'function'
      ? () => resolveResourceProfile(options.getResourceProfile())
      : () => resolveResourceProfile(options.resourceProfile);
  const initialProfile = getEffectiveResourceProfile();
  const limiter =
    options.limiter ||
    createConcurrencyLimiter(options.maxConcurrentJobs, { resourceProfile: initialProfile });
  const getSecret = options.getSecret || (() => process.env.RUNNER_API_SECRET);
  const runnerInstanceId = options.runnerInstanceId || crypto.randomUUID();
  const getStartupCleanupVerified =
    options.getStartupCleanupVerified ||
    (() => (typeof options.startupCleanupVerified === 'boolean'
      ? options.startupCleanupVerified
      : Boolean(options.executeJob)));
  const getExternalCleanupFailed =
    options.getCleanupFailed || (() => Boolean(options.initialCleanupFailed));
  const onCleanupFailure =
    options.onCleanupFailure ||
    (options.cleanupStateOptions
      ? ({ reason, source, jobId }) =>
          persistCleanupFailureState(
            { reason, source, runnerInstanceId, jobId },
            options.cleanupStateOptions
          )
      : null);

  let cleanupPendingCount = 0;
  let cleanupFailed = false;
  let shuttingDown = false;
  let activeExecution = null;
  let jobsStarted = 0;
  const recentRequests = new Map();

  function isCleanupFailed() {
    const broker = getBrokerEngine();
    return (
      cleanupFailed ||
      Boolean(getExternalCleanupFailed()) ||
      Boolean(broker && typeof broker.isBrokerCleanupFailed === 'function' && broker.isBrokerCleanupFailed())
    );
  }

  async function latchAndPersistCleanupFailure(reason, source = 'execution', jobId = null) {
    cleanupFailed = true;
    if (typeof onCleanupFailure === 'function') {
      try {
        await onCleanupFailure({ reason, source, runnerInstanceId, jobId });
      } catch (err) {
        console.error(
          `CRITICAL: Failed to persist cleanup-failure state (${source}): ${err?.message || 'unknown error'}`
        );
      }
    }
  }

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

  function checkAdmissionReady(clientRequestId, res) {
    if (shuttingDown) {
      recordRequestState(clientRequestId, 'rejected');
      res.status(503).json({
        error: 'Runner is shutting down and not accepting new jobs',
      });
      return false;
    }

    if (!getStartupCleanupVerified()) {
      recordRequestState(clientRequestId, 'rejected');
      res.status(503).json({
        error: 'Runner startup cleanup verification has not completed',
      });
      return false;
    }

    if (isCleanupFailed()) {
      recordRequestState(clientRequestId, 'rejected');
      res.status(503).json({
        error: 'Runner sandbox cleanup is in a degraded state; operator intervention required',
      });
      return false;
    }

    return true;
  }

  function runTrackedJob(executeParams, abortController) {
    const jobPromise = Promise.resolve().then(() => executeJobFn(executeParams));
    const settled = jobPromise
      .finally(() => {
        if (activeExecution && activeExecution.promise === settled) {
          activeExecution = null;
        }
      })
      .catch(() => {});
    activeExecution = { abortController, promise: settled };
    return jobPromise;
  }

  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    if (shuttingDown) {
      return res.status(503).json({ status: 'unavailable', service: 'runner' });
    }
    return res.status(200).json({ status: 'ok', service: 'runner' });
  });

  const apiRouter = express.Router();
  apiRouter.use(requireRunnerAuth(getSecret));
  apiRouter.use(express.json({ limit: API_LIMITS.MAX_HTTP_BODY_BYTES }));

  apiRouter.get('/status', async (req, res) => {
    const rawQueryId = typeof req.query?.request_id === 'string' ? req.query.request_id.trim() : null;
    const recentRequestStatus = getTrackedRequestState(rawQueryId);
    const activeJobs = limiter.activeCount;
    const cleanupPending = cleanupPendingCount > 0;
    const broker = getBrokerEngine();

    if (broker) {
      const bStatus = await broker.getBrokerStatus();
      const brokerConnected = Boolean(bStatus.brokerConnected);
      const brokerReady = Boolean(bStatus.brokerReady);
      const brokerState = bStatus.brokerState ?? null;
      const effectiveCleanupFailed = isCleanupFailed() || Boolean(bStatus.cleanupFailed);
      const startupVerified =
        Boolean(getStartupCleanupVerified()) ||
        (brokerConnected && !effectiveCleanupFailed && brokerReady);
      const unrelatedActiveJob = Boolean(bStatus.activeJobId) && activeJobs === 0;
      const brokerHealthy =
        brokerConnected &&
        !effectiveCleanupFailed &&
        (brokerReady ||
          (activeJobs > 0 &&
            brokerState !== null &&
            brokerState !== 'CLEANUP_FAILED' &&
            brokerState !== 'SHUTTING_DOWN'));
      const healthyAndOpen = brokerHealthy && startupVerified && !shuttingDown;
      const acceptingJobs =
        healthyAndOpen &&
        !cleanupPending &&
        activeJobs < limiter.maxLimit &&
        brokerReady &&
        !unrelatedActiveJob;

      return res.status(200).json({
        status: healthyAndOpen ? 'ok' : 'unavailable',
        runner_instance_id: runnerInstanceId,
        jobs_started: jobsStarted,
        startup_cleanup_verified: startupVerified,
        active_jobs: activeJobs,
        cleanup_pending: cleanupPending,
        cleanup_failed: effectiveCleanupFailed,
        accepting_jobs: acceptingJobs,
        broker_connected: brokerConnected,
        broker_ready: brokerReady,
        broker_state: brokerState,
        recent_request_status: recentRequestStatus,
        resource_profile: getEffectiveResourceProfile(),
      });
    }

    if (isProductionMode() && typeof options.executeJob !== 'function') {
      return res.status(200).json({
        status: 'unavailable',
        runner_instance_id: runnerInstanceId,
        jobs_started: jobsStarted,
        startup_cleanup_verified: false,
        active_jobs: activeJobs,
        cleanup_pending: cleanupPending,
        cleanup_failed: isCleanupFailed(),
        accepting_jobs: false,
        broker_connected: false,
        broker_ready: false,
        broker_state: null,
        recent_request_status: recentRequestStatus,
        resource_profile: getEffectiveResourceProfile(),
      });
    }

    const startupVerified = Boolean(getStartupCleanupVerified());
    const effectiveCleanupFailed = isCleanupFailed();
    const healthyAndOpen = startupVerified && !effectiveCleanupFailed && !shuttingDown;
    const acceptingJobs =
      healthyAndOpen && !cleanupPending && activeJobs < limiter.maxLimit;

    return res.status(200).json({
      status: healthyAndOpen ? 'ok' : 'unavailable',
      runner_instance_id: runnerInstanceId,
      jobs_started: jobsStarted,
      startup_cleanup_verified: startupVerified,
      active_jobs: activeJobs,
      cleanup_pending: cleanupPending,
      cleanup_failed: effectiveCleanupFailed,
      accepting_jobs: acceptingJobs,
      recent_request_status: recentRequestStatus,
      resource_profile: getEffectiveResourceProfile(),
    });
  });

  apiRouter.post('/run', async (req, res) => {
    const clientRequestId = parseClientRequestId(req);

    if (!checkAdmissionReady(clientRequestId, res)) {
      return undefined;
    }

    const activeProfile = getEffectiveResourceProfile();
    let validated;
    try {
      validated = validateRunRequest(req.body, { resourceProfile: activeProfile });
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

    const hasBroker = Boolean(getBrokerEngine());
    if (!hasBroker) {
      jobsStarted += 1;
    }
    recordRequestState(clientRequestId, 'active');

    let released = false;
    const releaseSlot = (failedCleanup = false, wasRejectedBeforeStart = false) => {
      if (failedCleanup) {
        cleanupFailed = true;
      }
      if (!released) {
        released = true;
        limiter.release();
      }
      recordRequestState(
        clientRequestId,
        failedCleanup || cleanupFailed
          ? 'cleanup_failed'
          : wasRejectedBeforeStart
            ? 'rejected'
            : 'completed'
      );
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
      const jobResult = await runTrackedJob({
        jobId: internalJobId,
        language: validated.language,
        sourceCode: validated.source_code,
        testCases: [{ id: 'run', stdin: validated.stdin }],
        executionLimitsOverride: validated.limitsOverride,
        resourceProfile: activeProfile,
        abortSignal: abortController.signal,
        onCleanupStateChange,
        onJobAdmitted: hasBroker ? () => { jobsStarted += 1; } : undefined,
      }, abortController);

      const failedCleanup = Boolean(jobResult?.cleanupFailed);
      const failedResourceInfra = Boolean(jobResult?.resourceLimitFailed);
      const brokerUnavailable = Boolean(jobResult?.brokerUnavailable) && !failedCleanup && !failedResourceInfra;
      if (failedCleanup || failedResourceInfra) {
        await latchAndPersistCleanupFailure(
          jobResult?.error?.message || 'Sandbox cgroup or resource-limit verification failed during /run',
          'execution',
          internalJobId
        );
      }
      releaseSlot(failedCleanup || failedResourceInfra, brokerUnavailable);

      if (res.writableEnded) {
        return undefined;
      }

      if (shuttingDown) {
        return res.status(503).json({
          error: 'Runner is shutting down; active execution terminated',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      if (abortController.signal.aborted) {
        res.destroy();
        return undefined;
      }

      if (brokerUnavailable) {
        return res.status(503).json({
          error: 'Runner native broker is unavailable',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      if (failedCleanup || failedResourceInfra || jobResult.status === RESULT_STATUS.INTERNAL_ERROR) {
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

    if (!checkAdmissionReady(clientRequestId, res)) {
      return undefined;
    }

    const activeProfile = getEffectiveResourceProfile();
    let validated;
    try {
      validated = validateEvaluateRequest(req.body, { resourceProfile: activeProfile });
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

    const hasBrokerEval = Boolean(getBrokerEngine());
    if (!hasBrokerEval) {
      jobsStarted += 1;
    }
    recordRequestState(clientRequestId, 'active');

    let released = false;
    const releaseSlot = (failedCleanup = false, wasRejectedBeforeStart = false) => {
      if (failedCleanup) {
        cleanupFailed = true;
      }
      if (!released) {
        released = true;
        limiter.release();
      }
      recordRequestState(
        clientRequestId,
        failedCleanup || cleanupFailed
          ? 'cleanup_failed'
          : wasRejectedBeforeStart
            ? 'rejected'
            : 'completed'
      );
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
      const jobResult = await runTrackedJob({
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
        resourceProfile: activeProfile,
        abortSignal: abortController.signal,
        onCleanupStateChange,
        onJobAdmitted: hasBrokerEval ? () => { jobsStarted += 1; } : undefined,
      }, abortController);

      const failedCleanup = Boolean(jobResult?.cleanupFailed);
      const failedResourceInfra = Boolean(jobResult?.resourceLimitFailed);
      const brokerUnavailable = Boolean(jobResult?.brokerUnavailable) && !failedCleanup && !failedResourceInfra;
      if (failedCleanup || failedResourceInfra) {
        await latchAndPersistCleanupFailure(
          jobResult?.error?.message || 'Sandbox cgroup or resource-limit verification failed during /evaluate',
          'execution',
          internalJobId
        );
      }
      releaseSlot(failedCleanup || failedResourceInfra, brokerUnavailable);

      if (res.writableEnded) {
        return undefined;
      }

      if (shuttingDown) {
        return res.status(503).json({
          error: 'Runner is shutting down; active execution terminated',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      if (abortController.signal.aborted) {
        res.destroy();
        return undefined;
      }

      if (brokerUnavailable) {
        return res.status(503).json({
          error: 'Runner native broker is unavailable',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      if (failedCleanup || failedResourceInfra) {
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

  app.getShutdownState = () => ({
    shuttingDown,
    cleanupFailed: isCleanupFailed(),
    cleanupPending: cleanupPendingCount > 0,
    activeJobs: limiter.activeCount,
  });

  app.latchCleanupFailure = async (reason, source = 'shutdown', jobId = null) => {
    await latchAndPersistCleanupFailure(reason, source, jobId);
  };

  /**
   * Drains active execution cleanly: rejects new jobs, aborts the in-flight job,
   * and waits up to drainTimeoutMs for sandbox termination and cleanup to finish.
   */
  app.beginShutdown = async ({ drainTimeoutMs = 15_000 } = {}) => {
    shuttingDown = true;

    const current = activeExecution;
    let timedOut = false;

    if (current) {
      if (current.abortController && !current.abortController.signal.aborted) {
        current.abortController.abort();
      }

      const timeoutMs =
        Number.isInteger(drainTimeoutMs) && drainTimeoutMs > 0 ? drainTimeoutMs : 15_000;
      let timer;
      try {
        await Promise.race([
          current.promise.catch(() => undefined),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, timeoutMs);
            if (typeof timer.unref === 'function') {
              timer.unref();
            }
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const broker = getBrokerEngine();
    if (broker && typeof broker.shutdown === 'function') {
      try {
        const sdRes = await broker.shutdown({ drainTimeoutMs });
        if (sdRes && (!sdRes.ok || sdRes.cleanupFailed)) {
          await latchAndPersistCleanupFailure(
            sdRes.reason || 'Native broker shutdown reported unresolved cleanup failure',
            'shutdown'
          );
        }
      } catch (err) {
        await latchAndPersistCleanupFailure(
          err?.message || 'Failed shutting down native broker execution engine',
          'shutdown'
        );
      }
    }

    const cleanupPending = cleanupPendingCount > 0;
    const activeJobsRemaining = limiter.activeCount;
    const effectiveCleanupFailed = isCleanupFailed();
    const ok = !timedOut && !effectiveCleanupFailed && !cleanupPending && activeJobsRemaining === 0;
    let reason = null;
    if (timedOut) {
      reason = 'Timed out waiting for active job termination and cleanup during shutdown';
      await latchAndPersistCleanupFailure(reason, 'shutdown');
    } else if (effectiveCleanupFailed || cleanupPending || activeJobsRemaining > 0) {
      reason = `Runner shutdown finished with unresolved state (cleanupFailed=${effectiveCleanupFailed}, cleanupPending=${cleanupPending}, activeJobs=${activeJobsRemaining})`;
      if (!effectiveCleanupFailed) {
        await latchAndPersistCleanupFailure(reason, 'shutdown');
      }
    }

    return {
      ok,
      timedOut,
      cleanupFailed: isCleanupFailed(),
      cleanupPending,
      activeJobsRemaining,
      reason,
    };
  };

  return app;
}

module.exports = {
  createApp,
  formatRunResponse,
};
