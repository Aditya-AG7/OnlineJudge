const { getSupportedLanguageConfig } = require('../config/languages');
const { AdmissionError } = require('../services/executionAdmission');
const {
  RunnerClientError,
  RUNNER_MAX_HTTP_BODY_BYTES,
  computeEvaluationBudget,
} = require('../services/runnerClient');

const MAX_SOURCE_CODE_CHARS = 100_000;
const MAX_SOURCE_CODE_BYTES = 256 * 1024; // 256 KiB UTF-8
const MAX_STDIN_BYTES = 256 * 1024; // 256 KiB UTF-8 (aligned with 1 MiB backend JSON body limit)

function mapRunStatusResponse(runnerRes) {
  const timeMs = runnerRes.execution_time_ms;
  const memoryKb = runnerRes.memory_kb;

  switch (runnerRes.status) {
    case 'Success':
      return {
        status: 'Success',
        output: runnerRes.stdout,
        stderr: runnerRes.stderr,
        execution_time_ms: timeMs,
        memory_kb: memoryKb,
      };
    case 'CompileError':
      return {
        status: 'CompileError',
        error: runnerRes.compile_error || runnerRes.stderr || 'Compilation failed',
        execution_time_ms: timeMs,
      };
    case 'CompilationTimeout':
      return {
        status: 'CompileError',
        error: 'Compilation timed out',
        execution_time_ms: timeMs,
      };
    case 'CompilationResourceLimitExceeded':
      return {
        status: 'CompileError',
        error: 'Compilation exceeded resource limits',
        execution_time_ms: timeMs,
      };
    case 'TimeLimitExceeded':
      return {
        status: 'TimeLimitExceeded',
        output: runnerRes.stdout,
        stderr: runnerRes.stderr,
        execution_time_ms: timeMs,
        memory_kb: memoryKb,
      };
    case 'MemoryLimitExceeded':
      return {
        status: 'MemoryLimitExceeded',
        output: runnerRes.stdout,
        stderr: runnerRes.stderr,
        error: 'Memory Limit Exceeded',
        execution_time_ms: timeMs,
        memory_kb: memoryKb,
      };
    case 'OutputLimitExceeded':
      return {
        status: 'OutputLimitExceeded',
        output: runnerRes.stdout,
        stderr: runnerRes.stderr,
        error: 'Output Limit Exceeded',
        execution_time_ms: timeMs,
        memory_kb: memoryKb,
      };
    case 'RuntimeError':
      return {
        status: 'RuntimeError',
        output: runnerRes.stdout,
        stderr: runnerRes.stderr,
        error: runnerRes.stderr || 'Runtime Error',
        execution_time_ms: timeMs,
        memory_kb: memoryKb,
      };
    default:
      return null;
  }
}

function createCompileController({
  runnerClient = null,
  admission = null,
  executionEnabled = true,
  maxEvalTimeoutMs = 180_000,
} = {}) {
  return async function runCode(req, res) {
    if (!executionEnabled || !runnerClient || !admission) {
      return res.status(503).json({
        error: 'Code execution service is currently unavailable.',
      });
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const { source_code, input, language } = req.body;

    if (!source_code || typeof source_code !== 'string' || !source_code.trim()) {
      return res.status(400).json({ error: 'source_code is required' });
    }

    if (source_code.length > MAX_SOURCE_CODE_CHARS) {
      return res.status(400).json({
        error: 'Source code exceeds maximum allowed length of 100,000 characters',
      });
    }

    if (Buffer.byteLength(source_code, 'utf8') > MAX_SOURCE_CODE_BYTES) {
      return res.status(413).json({
        error: 'Source code exceeds maximum allowed size of 256 KiB',
      });
    }

    const langConfig = getSupportedLanguageConfig(language);
    if (!langConfig) {
      return res.status(400).json({ error: `Unsupported language: ${String(language)}` });
    }

    let stdin = '';
    if (input !== undefined && input !== null) {
      if (typeof input !== 'string') {
        return res.status(400).json({ error: 'stdin must be a string' });
      }
      if (Buffer.byteLength(input, 'utf8') > MAX_STDIN_BYTES) {
        return res.status(413).json({ error: 'stdin exceeds maximum allowed size of 256 KiB' });
      }
      stdin = input;
    }

    // Derive limits exclusively from trusted server-side language config; ignore client limits
    const perTestTimeoutMs = Math.min(5000 + (langConfig.timeoutOffsetMs || 0), langConfig.maxTimeoutMs);
    const budget = computeEvaluationBudget({
      language,
      testCaseCount: 1,
      perTestTimeoutMs,
      maxEvalTimeoutMs,
    });
    if (!budget.withinBudget) {
      return res.status(400).json({
        error: 'Execution configuration exceeds the supported execution budget',
      });
    }

    const runnerPayload = {
      language: langConfig.runnerLanguage,
      source_code,
      stdin,
      limits: {
        timeout_ms: perTestTimeoutMs,
      },
    };
    const serializedBody = JSON.stringify(runnerPayload);
    if (Buffer.byteLength(serializedBody, 'utf8') > RUNNER_MAX_HTTP_BODY_BYTES) {
      return res.status(413).json({
        error: 'Execution payload exceeds runner HTTP body size limit',
      });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    if (typeof res.on === 'function') {
      res.on('close', onClose);
    }

    let lease = null;
    let uncertainCompletion = false;
    let dispatchedRequestId = null;

    try {
      lease = await admission.acquireExecution({
        userId: req.user?.id,
        abortSignal: abortController.signal,
      });

      const runnerRes = await runnerClient.run(
        runnerPayload,
        {
          timeoutMs: budget.requiredHttpDeadlineMs,
          abortSignal: abortController.signal,
          serializedBody,
          onDispatch: (id) => {
            dispatchedRequestId = id;
          },
        }
      );

      if (res.writableEnded || abortController.signal.aborted) {
        uncertainCompletion = true;
        return undefined;
      }

      const mapped = mapRunStatusResponse(runnerRes);
      if (!mapped) {
        return res.status(503).json({
          error: 'Code execution service is temporarily unavailable. Please try again shortly.',
        });
      }

      return res.status(200).json(mapped);
    } catch (err) {
      if (err instanceof RunnerClientError) {
        uncertainCompletion = err.uncertainCompletion;
        dispatchedRequestId = err.requestId || dispatchedRequestId;
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        return res.status(err.statusCode).json({ error: err.message });
      }

      if (err instanceof AdmissionError) {
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        if (err.retryAfterSeconds) {
          res.set?.('Retry-After', String(err.retryAfterSeconds));
        }
        return res.status(err.statusCode).json({ error: err.message });
      }

      if (res.writableEnded || abortController.signal.aborted) {
        uncertainCompletion = Boolean(lease && dispatchedRequestId);
        return undefined;
      }

      console.error('runCode error:', err ? err.message || err : 'Unknown error');
      return res.status(500).json({ error: 'Something went wrong compiling or executing code' });
    } finally {
      if (typeof res.off === 'function') {
        res.off('close', onClose);
      }
      if (lease) {
        lease.release({ uncertainCompletion, requestId: dispatchedRequestId });
      }
    }
  };
}

const runCode = createCompileController({ executionEnabled: false });

module.exports = {
  MAX_SOURCE_CODE_CHARS,
  MAX_SOURCE_CODE_BYTES,
  MAX_STDIN_BYTES,
  mapRunStatusResponse,
  createCompileController,
  runCode,
};
