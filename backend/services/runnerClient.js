const crypto = require('node:crypto');
const { getSupportedLanguageConfig } = require('../config/languages');

const RUNNER_PATHS = Object.freeze({
  RUN: '/api/v1/run',
  EVALUATE: '/api/v1/evaluate',
  STATUS: '/api/v1/status',
  HEALTH: '/health',
});

const RUNNER_RESULT_STATUSES = new Set([
  'Success',
  'CompileError',
  'CompilationTimeout',
  'CompilationResourceLimitExceeded',
  'TimeLimitExceeded',
  'MemoryLimitExceeded',
  'OutputLimitExceeded',
  'RuntimeError',
  'InternalError',
]);

const RUNNER_EVAL_VERDICTS = new Set([
  'Accepted',
  'WrongAnswer',
  'CompileError',
  'CompilationTimeout',
  'CompilationResourceLimitExceeded',
  'TimeLimitExceeded',
  'MemoryLimitExceeded',
  'OutputLimitExceeded',
  'RuntimeError',
  'InternalError',
]);

const RUN_MAX_RESPONSE_BYTES = 3 * 1024 * 1024; // 3 MiB (2 MiB combined output + metadata)
const EVAL_BASE_RESPONSE_BYTES = 256 * 1024; // metadata + bounded compile diagnostics
const EVAL_PER_TESTCASE_RESPONSE_BYTES = 16 * 1024; // per-test metadata + optional bounded sample stderr
const EVAL_HARD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap for evaluation responses
const EVAL_MAX_DIAGNOSTIC_BYTES = 8 * 1024; // 8 KiB max per individual diagnostic field
const RUNNER_MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024; // runner express.json limit
const STATUS_MAX_RESPONSE_BYTES = 16 * 1024;
const STATUS_TIMEOUT_MS = 2000;
const HEALTH_MAX_RESPONSE_BYTES = 16 * 1024;
const HEALTH_TIMEOUT_MS = 2000;
const RUNNER_BASE_CLEANUP_ALLOWANCE_MS = 1000;
const RUNNER_PER_TEST_CLEANUP_ALLOWANCE_MS = 500;
const HTTP_TRANSPORT_ALLOWANCE_MS = 2000;

class RunnerClientError extends Error {
  constructor({ code, statusCode = 503, message, uncertainCompletion = false, requestId = null }) {
    super(message);
    this.name = 'RunnerClientError';
    this.code = code;
    this.statusCode = statusCode;
    this.uncertainCompletion = Boolean(uncertainCompletion);
    this.requestId = requestId || null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function computeEvalMaxResponseBytes(testCaseCount) {
  const count = Math.max(1, Number.isInteger(testCaseCount) ? testCaseCount : 1);
  return Math.min(
    EVAL_BASE_RESPONSE_BYTES + count * EVAL_PER_TESTCASE_RESPONSE_BYTES,
    EVAL_HARD_MAX_RESPONSE_BYTES
  );
}

function computeEvaluationBudget({
  language,
  testCaseCount = 1,
  perTestTimeoutMs,
  maxEvalTimeoutMs = 180_000,
}) {
  const langConfig = getSupportedLanguageConfig(language);
  const compileMs = langConfig ? langConfig.compileTimeoutMs : 15_000;
  const count = Math.max(1, Number.isInteger(testCaseCount) ? testCaseCount : 1);
  const effectivePerTest = Number.isInteger(perTestTimeoutMs) && perTestTimeoutMs > 0
    ? perTestTimeoutMs
    : (langConfig ? langConfig.maxTimeoutMs : 5000);
  const runnerCleanupAllowanceMs =
    RUNNER_BASE_CLEANUP_ALLOWANCE_MS + count * RUNNER_PER_TEST_CLEANUP_ALLOWANCE_MS;
  const runnerJobDeadlineMs = compileMs + count * effectivePerTest + runnerCleanupAllowanceMs;
  const requiredHttpDeadlineMs = runnerJobDeadlineMs + HTTP_TRANSPORT_ALLOWANCE_MS;

  return {
    compileMs,
    effectivePerTestMs: effectivePerTest,
    runnerCleanupAllowanceMs,
    runnerJobDeadlineMs,
    transportAllowanceMs: HTTP_TRANSPORT_ALLOWANCE_MS,
    requiredHttpDeadlineMs,
    maxEvalTimeoutMs,
    withinBudget: requiredHttpDeadlineMs <= maxEvalTimeoutMs,
  };
}

function computeExecutionDeadlineMs(params) {
  return computeEvaluationBudget(params).requiredHttpDeadlineMs;
}

function isDefinitePreDispatchError(err) {
  if (!err) return false;
  const code = err.code || err.cause?.code || '';
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND';
}

async function readBoundedResponseText(response, maxBytes, abortController, requestId = null) {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      try {
        await response.body?.cancel?.();
      } catch {
        // ignore cancel error
      }
      abortController.abort();
      throw new RunnerClientError({
        code: 'RUNNER_RESPONSE_TOO_LARGE',
        statusCode: 502,
        message: 'Execution service response exceeded size limit',
        uncertainCompletion: true,
        requestId,
      });
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            abortController.abort();
            throw new RunnerClientError({
              code: 'RUNNER_RESPONSE_TOO_LARGE',
              statusCode: 502,
              message: 'Execution service response exceeded size limit',
              uncertainCompletion: true,
              requestId,
            });
          }
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock?.();
    }

    return Buffer.concat(chunks).toString('utf8');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new RunnerClientError({
      code: 'RUNNER_RESPONSE_TOO_LARGE',
      statusCode: 502,
      message: 'Execution service response exceeded size limit',
      uncertainCompletion: true,
      requestId,
    });
  }
  return text;
}

function validateRunResponseSchema(data, requestId = null) {
  if (!isPlainObject(data)) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Malformed response from execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  if (typeof data.status !== 'string' || !RUNNER_RESULT_STATUSES.has(data.status)) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Invalid execution status returned by execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  if (
    typeof data.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    (data.compile_error !== null && typeof data.compile_error !== 'string') ||
    typeof data.execution_time_ms !== 'number' ||
    !Number.isFinite(data.execution_time_ms) ||
    data.execution_time_ms < 0 ||
    (data.memory_kb !== null && (typeof data.memory_kb !== 'number' || !Number.isFinite(data.memory_kb)))
  ) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Malformed execution payload returned by execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  return data;
}

function validateEvaluateResponseSchema(data, expectedTestCasesCount, requestId = null) {
  if (!isPlainObject(data)) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Malformed evaluation response from execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  if (typeof data.verdict !== 'string' || !RUNNER_EVAL_VERDICTS.has(data.verdict)) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Invalid evaluation verdict returned by execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  if (!Array.isArray(data.results) || data.results.length > expectedTestCasesCount) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Invalid evaluation results returned by execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  for (const item of data.results) {
    if (
      !isPlainObject(item) ||
      typeof item.id !== 'string' ||
      typeof item.status !== 'string' ||
      !RUNNER_EVAL_VERDICTS.has(item.status) ||
      typeof item.passed !== 'boolean' ||
      (item.stdout !== undefined && item.stdout !== '') ||
      (item.stderr !== undefined &&
        (typeof item.stderr !== 'string' ||
          Buffer.byteLength(item.stderr, 'utf8') > EVAL_MAX_DIAGNOSTIC_BYTES)) ||
      typeof item.execution_time_ms !== 'number' ||
      !Number.isFinite(item.execution_time_ms) ||
      item.execution_time_ms < 0
    ) {
      throw new RunnerClientError({
        code: 'RUNNER_MALFORMED_RESPONSE',
        statusCode: 502,
        message: 'Malformed test case result returned by execution service',
        uncertainCompletion: true,
        requestId,
      });
    }
  }

  if (
    !isPlainObject(data.summary) ||
    typeof data.summary.total !== 'number' ||
    typeof data.summary.passed !== 'number'
  ) {
    throw new RunnerClientError({
      code: 'RUNNER_MALFORMED_RESPONSE',
      statusCode: 502,
      message: 'Malformed evaluation summary returned by execution service',
      uncertainCompletion: true,
      requestId,
    });
  }

  if (data.compile !== null && data.compile !== undefined) {
    if (
      !isPlainObject(data.compile) ||
      typeof data.compile.status !== 'string' ||
      !RUNNER_RESULT_STATUSES.has(data.compile.status) ||
      (data.compile.compile_error !== null &&
        data.compile.compile_error !== undefined &&
        (typeof data.compile.compile_error !== 'string' ||
          Buffer.byteLength(data.compile.compile_error, 'utf8') > EVAL_MAX_DIAGNOSTIC_BYTES))
    ) {
      throw new RunnerClientError({
        code: 'RUNNER_MALFORMED_RESPONSE',
        statusCode: 502,
        message: 'Malformed compile summary returned by execution service',
        uncertainCompletion: true,
        requestId,
      });
    }
  }

  return data;
}

function validateStatusResponseSchema(data) {
  if (!isPlainObject(data)) {
    return null;
  }
  if (
    (data.status !== 'ok' && data.status !== 'unavailable') ||
    typeof data.active_jobs !== 'number' ||
    !Number.isInteger(data.active_jobs) ||
    data.active_jobs < 0 ||
    typeof data.cleanup_pending !== 'boolean' ||
    typeof data.accepting_jobs !== 'boolean' ||
    (data.cleanup_failed !== undefined && typeof data.cleanup_failed !== 'boolean') ||
    (data.startup_cleanup_verified !== undefined && typeof data.startup_cleanup_verified !== 'boolean') ||
    (data.jobs_started !== undefined && (!Number.isInteger(data.jobs_started) || data.jobs_started < 0)) ||
    (data.runner_instance_id !== undefined && data.runner_instance_id !== null && typeof data.runner_instance_id !== 'string') ||
    (data.recent_request_status !== undefined && typeof data.recent_request_status !== 'string') ||
    (data.broker_connected !== undefined && typeof data.broker_connected !== 'boolean') ||
    (data.broker_ready !== undefined && typeof data.broker_ready !== 'boolean') ||
    (data.broker_state !== undefined && data.broker_state !== null && typeof data.broker_state !== 'string') ||
    (data.resource_profile !== undefined &&
      data.resource_profile !== 'standard' &&
      data.resource_profile !== 'azure-small')
  ) {
    return null;
  }

  return {
    status: data.status,
    runner_instance_id: typeof data.runner_instance_id === 'string' ? data.runner_instance_id : null,
    jobs_started: Number.isInteger(data.jobs_started) ? data.jobs_started : null,
    startup_cleanup_verified: typeof data.startup_cleanup_verified === 'boolean' ? data.startup_cleanup_verified : null,
    active_jobs: data.active_jobs,
    cleanup_pending: data.cleanup_pending,
    cleanup_failed: Boolean(data.cleanup_failed),
    accepting_jobs: data.accepting_jobs,
    recent_request_status: data.recent_request_status || 'unknown',
    resource_profile: data.resource_profile || null,
    ...(data.broker_connected !== undefined ? { broker_connected: data.broker_connected } : {}),
    ...(data.broker_ready !== undefined ? { broker_ready: data.broker_ready } : {}),
    ...(data.broker_state !== undefined ? { broker_state: data.broker_state } : {}),
  };
}

function createRunnerClient({
  baseUrl,
  apiSecret,
  fetchFn = globalThis.fetch,
  generateRequestId = () => crypto.randomUUID(),
} = {}) {
  const normalizedBaseUrl = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';

  async function postJson(
    endpointPath,
    payload,
    { timeoutMs, abortSignal, maxResponseBytes, serializedBody = null, onDispatch = null }
  ) {
    if (!normalizedBaseUrl || typeof apiSecret !== 'string' || apiSecret.length === 0) {
      throw new RunnerClientError({
        code: 'RUNNER_UNCONFIGURED',
        statusCode: 503,
        message: 'Code execution service is not configured',
        uncertainCompletion: false,
      });
    }

    if (typeof fetchFn !== 'function') {
      throw new RunnerClientError({
        code: 'RUNNER_UNCONFIGURED',
        statusCode: 503,
        message: 'HTTP client unavailable for code execution',
        uncertainCompletion: false,
      });
    }

    const bodyText = typeof serializedBody === 'string' ? serializedBody : JSON.stringify(payload);
    if (Buffer.byteLength(bodyText, 'utf8') > RUNNER_MAX_HTTP_BODY_BYTES) {
      throw new RunnerClientError({
        code: 'RUNNER_REQUEST_TOO_LARGE',
        statusCode: 400,
        message: 'Execution request payload exceeds runner HTTP body limit',
        uncertainCompletion: false,
      });
    }

    const requestId = generateRequestId();
    onDispatch?.(requestId);

    const requestController = new AbortController();
    let timedOut = false;
    let externallyAborted = false;

    const onExternalAbort = () => {
      externallyAborted = true;
      requestController.abort();
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onExternalAbort();
        throw new RunnerClientError({
          code: 'RUNNER_ABORTED',
          statusCode: 499,
          message: 'Execution request cancelled',
          uncertainCompletion: true,
          requestId,
        });
      }
      abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, timeoutMs);

    let response;
    try {
      response = await fetchFn(`${normalizedBaseUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiSecret}`,
          'X-Request-Id': requestId,
        },
        body: bodyText,
        redirect: 'manual',
        signal: requestController.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort);

      if (externallyAborted) {
        throw new RunnerClientError({
          code: 'RUNNER_ABORTED',
          statusCode: 499,
          message: 'Execution request cancelled',
          uncertainCompletion: true,
          requestId,
        });
      }
      if (timedOut) {
        throw new RunnerClientError({
          code: 'RUNNER_TIMEOUT',
          statusCode: 504,
          message: 'Code execution timed out waiting for runner service',
          uncertainCompletion: true,
          requestId,
        });
      }
      throw new RunnerClientError({
        code: 'RUNNER_UNAVAILABLE',
        statusCode: 503,
        message: 'Code execution service is temporarily unavailable',
        uncertainCompletion: !isDefinitePreDispatchError(err),
        requestId,
      });
    }

    try {
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_REDIRECT_BLOCKED',
          statusCode: 502,
          message: 'Unexpected redirect from execution service',
          uncertainCompletion: true,
          requestId,
        });
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_AUTH_FAILED',
          statusCode: 503,
          message: 'Code execution service authentication failed',
          uncertainCompletion: false,
          requestId,
        });
      }

      if (response.status === 503) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_BUSY',
          statusCode: 503,
          message: 'Code execution service is temporarily busy. Please try again shortly.',
          uncertainCompletion: true,
          requestId,
        });
      }

      if (response.status === 400 || response.status === 413) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_BAD_REQUEST',
          statusCode: response.status,
          message: 'Invalid execution request payload',
          uncertainCompletion: false,
          requestId,
        });
      }

      if (response.status >= 500) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_INTERNAL_ERROR',
          statusCode: 503,
          message: 'Code execution service encountered an internal error',
          uncertainCompletion: true,
          requestId,
        });
      }

      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_MALFORMED_RESPONSE',
          statusCode: 502,
          message: 'Unexpected status from execution service',
          uncertainCompletion: true,
          requestId,
        });
      }

      const contentType = response.headers?.get?.('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) {
        await response.body?.cancel?.().catch(() => {});
        throw new RunnerClientError({
          code: 'RUNNER_MALFORMED_RESPONSE',
          statusCode: 502,
          message: 'Invalid content type from execution service',
          uncertainCompletion: true,
          requestId,
        });
      }

      const rawText = await readBoundedResponseText(response, maxResponseBytes, requestController, requestId);
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new RunnerClientError({
          code: 'RUNNER_MALFORMED_RESPONSE',
          statusCode: 502,
          message: 'Invalid JSON response from execution service',
          uncertainCompletion: true,
          requestId,
        });
      }
      return { requestId, data: parsed };
    } catch (err) {
      if (err instanceof RunnerClientError) {
        throw err;
      }
      if (externallyAborted) {
        throw new RunnerClientError({
          code: 'RUNNER_ABORTED',
          statusCode: 499,
          message: 'Execution request cancelled',
          uncertainCompletion: true,
          requestId,
        });
      }
      if (timedOut) {
        throw new RunnerClientError({
          code: 'RUNNER_TIMEOUT',
          statusCode: 504,
          message: 'Code execution timed out waiting for runner service',
          uncertainCompletion: true,
          requestId,
        });
      }
      throw new RunnerClientError({
        code: 'RUNNER_UNAVAILABLE',
        statusCode: 503,
        message: 'Code execution service is temporarily unavailable',
        uncertainCompletion: true,
        requestId,
      });
    } finally {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    async run(payload, { timeoutMs = 28_000, abortSignal = null, onDispatch = null } = {}) {
      const { requestId, data } = await postJson(RUNNER_PATHS.RUN, payload, {
        timeoutMs,
        abortSignal,
        maxResponseBytes: RUN_MAX_RESPONSE_BYTES,
        onDispatch,
      });
      const validated = validateRunResponseSchema(data, requestId);
      if (validated.status === 'InternalError') {
        throw new RunnerClientError({
          code: 'RUNNER_INTERNAL_ERROR',
          statusCode: 503,
          message: 'Code execution service encountered an internal error',
          uncertainCompletion: true,
          requestId,
        });
      }
      return { requestId, ...validated };
    },

    async evaluate(payload, { timeoutMs = 60_000, abortSignal = null, serializedBody = null, onDispatch = null } = {}) {
      const testCaseCount = Array.isArray(payload?.test_cases) ? payload.test_cases.length : 1;
      const { requestId, data } = await postJson(RUNNER_PATHS.EVALUATE, payload, {
        timeoutMs,
        abortSignal,
        maxResponseBytes: computeEvalMaxResponseBytes(testCaseCount),
        serializedBody,
        onDispatch,
      });
      const validated = validateEvaluateResponseSchema(data, testCaseCount, requestId);
      if (validated.verdict === 'InternalError') {
        throw new RunnerClientError({
          code: 'RUNNER_INTERNAL_ERROR',
          statusCode: 503,
          message: 'Code evaluation service encountered an internal error',
          uncertainCompletion: true,
          requestId,
        });
      }
      return { requestId, ...validated };
    },

    async getStatus({ requestId = null, timeoutMs = STATUS_TIMEOUT_MS } = {}) {
      if (!normalizedBaseUrl || typeof apiSecret !== 'string' || apiSecret.length === 0 || typeof fetchFn !== 'function') {
        return null;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const query = requestId ? `?request_id=${encodeURIComponent(requestId)}` : '';
        const res = await fetchFn(`${normalizedBaseUrl}${RUNNER_PATHS.STATUS}${query}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiSecret}`,
          },
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.status !== 200) {
          await res.body?.cancel?.().catch(() => {});
          return null;
        }
        const contentType = res.headers?.get?.('content-type') || '';
        if (!contentType.toLowerCase().includes('application/json')) {
          await res.body?.cancel?.().catch(() => {});
          return null;
        }
        const text = await readBoundedResponseText(res, STATUS_MAX_RESPONSE_BYTES, controller);
        const parsed = JSON.parse(text);
        return validateStatusResponseSchema(parsed);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },

    async checkHealth({ timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
      if (!normalizedBaseUrl || typeof fetchFn !== 'function') {
        return false;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(`${normalizedBaseUrl}${RUNNER_PATHS.HEALTH}`, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.status !== 200) {
          await res.body?.cancel?.().catch(() => {});
          return false;
        }
        const text = await readBoundedResponseText(res, HEALTH_MAX_RESPONSE_BYTES, controller);
        const body = JSON.parse(text);
        return Boolean(body && body.status === 'ok' && body.service === 'runner');
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

module.exports = {
  RUNNER_PATHS,
  RUNNER_RESULT_STATUSES,
  RUNNER_EVAL_VERDICTS,
  RUN_MAX_RESPONSE_BYTES,
  EVAL_HARD_MAX_RESPONSE_BYTES,
  EVAL_MAX_DIAGNOSTIC_BYTES,
  RUNNER_MAX_HTTP_BODY_BYTES,
  RunnerClientError,
  computeEvalMaxResponseBytes,
  computeEvaluationBudget,
  computeExecutionDeadlineMs,
  validateRunResponseSchema,
  validateEvaluateResponseSchema,
  validateStatusResponseSchema,
  createRunnerClient,
};
