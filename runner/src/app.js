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

function createApp(options = {}) {
  const executeJobFn = options.executeJob || executeJob;
  const limiter = options.limiter || createConcurrencyLimiter(options.maxConcurrentJobs);
  const getSecret = options.getSecret || (() => process.env.RUNNER_API_SECRET);

  const app = express();
  app.disable('x-powered-by');

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'runner' });
  });

  const apiRouter = express.Router();
  apiRouter.use(requireRunnerAuth(getSecret));
  apiRouter.use(express.json({ limit: API_LIMITS.MAX_HTTP_BODY_BYTES }));

  apiRouter.post('/run', async (req, res) => {
    let validated;
    try {
      validated = validateRunRequest(req.body);
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: 'Invalid request' });
    }

    if (!limiter.tryAcquire()) {
      return res.status(503).json({ error: 'Runner concurrency capacity exhausted' });
    }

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
      });

      if (res.writableEnded || abortController.signal.aborted) {
        return undefined;
      }

      if (jobResult.status === RESULT_STATUS.INTERNAL_ERROR) {
        return res.status(500).json({
          error: 'Internal runner error',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }

      return res.status(200).json(formatRunResponse(jobResult));
    } catch {
      if (!res.writableEnded) {
        return res.status(500).json({
          error: 'Internal runner error',
          status: RESULT_STATUS.INTERNAL_ERROR,
        });
      }
      return undefined;
    } finally {
      res.off('close', onClose);
      limiter.release();
    }
  });

  apiRouter.post('/evaluate', async (req, res) => {
    let validated;
    try {
      validated = validateEvaluateRequest(req.body);
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: 'Invalid request' });
    }

    if (!limiter.tryAcquire()) {
      return res.status(503).json({ error: 'Runner concurrency capacity exhausted' });
    }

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
        })),
        executionLimitsOverride: validated.limitsOverride,
        abortSignal: abortController.signal,
      });

      if (res.writableEnded || abortController.signal.aborted) {
        return undefined;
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
      if (!res.writableEnded) {
        return res.status(500).json({
          error: 'Internal runner error',
          verdict: RESULT_STATUS.INTERNAL_ERROR,
        });
      }
      return undefined;
    } finally {
      res.off('close', onClose);
      limiter.release();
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
