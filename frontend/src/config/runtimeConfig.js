const utf8Encoder = new TextEncoder();

export const EXECUTION_LIMITS = Object.freeze({
  MAX_SOURCE_CODE_CHARS: 100_000,
  MAX_SOURCE_CODE_BYTES: 256 * 1024, // 256 KiB UTF-8
  MAX_RUN_STDIN_BYTES: 256 * 1024, // 256 KiB UTF-8
  MAX_JSON_BODY_BYTES: 1024 * 1024, // 1 MiB backend execution body limit
});

// Centralized endpoint deadlines aligned with backend execution & queue budgets
export const REQUEST_TIMEOUTS_MS = Object.freeze({
  DEFAULT: 15_000, // Standard CRUD & auth endpoints
  FORMAT: 10_000, // 5s Prettier worker deadline + transport margin
  RUN: 45_000, // 15s queue wait + compile/execute + transport margin
  SUBMIT: 210_000, // 180s backend evaluation budget + 15s queue wait + 15s transport margin
});

export const SUPPORTED_EXECUTION_LANGUAGES = Object.freeze([
  'cpp',
  'c',
  'java',
  'python',
  'javascript',
  'js',
]);

export const VERDICT_METADATA = Object.freeze({
  Success: { label: 'Success', tone: 'accepted', cssKey: 'success' },
  Accepted: { label: 'Accepted', tone: 'accepted', cssKey: 'accepted' },
  WrongAnswer: { label: 'Wrong Answer', tone: 'rejected', cssKey: 'wronganswer' },
  CompileError: { label: 'Compile Error', tone: 'rejected', cssKey: 'compileerror' },
  CompilationTimeout: { label: 'Compilation Timed Out', tone: 'rejected', cssKey: 'compileerror' },
  CompilationResourceLimitExceeded: {
    label: 'Compilation Resource Limit Exceeded',
    tone: 'rejected',
    cssKey: 'compileerror',
  },
  RuntimeError: { label: 'Runtime Error', tone: 'rejected', cssKey: 'runtimeerror' },
  TimeLimitExceeded: { label: 'Time Limit Exceeded', tone: 'rejected', cssKey: 'timelimitexceeded' },
  MemoryLimitExceeded: { label: 'Memory Limit Exceeded', tone: 'rejected', cssKey: 'memorylimitexceeded' },
  OutputLimitExceeded: { label: 'Output Limit Exceeded', tone: 'rejected', cssKey: 'outputlimitexceeded' },
  Passed: { label: 'Passed', tone: 'accepted', cssKey: 'passed' },
  Failed: { label: 'Failed', tone: 'rejected', cssKey: 'failed' },
  NotExecuted: { label: 'Not Run', tone: 'neutral', cssKey: 'notexecuted' },
});

function getEnvObject() {
  try {
    return typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};
  } catch {
    return {};
  }
}

export function isProductionBuild(envOverride = null) {
  const env = envOverride || getEnvObject();
  return Boolean(env.PROD === true || env.MODE === 'production' || env.NODE_ENV === 'production');
}

/**
 * Resolves and validates VITE_API_URL.
 * - Production builds require a non-empty HTTPS origin (never falls back to localhost).
 * - Development defaults to http://localhost:5000 when unset.
 */
export function resolveApiBaseUrl({ rawUrl, isProd } = {}) {
  const env = getEnvObject();
  const effectiveIsProd = typeof isProd === 'boolean' ? isProd : isProductionBuild(env);
  const candidate = rawUrl !== undefined ? rawUrl : env.VITE_API_URL;
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';

  if (!trimmed) {
    if (effectiveIsProd) {
      throw new Error(
        'Configuration error: VITE_API_URL must be set to an HTTPS backend URL in production builds.'
      );
    }
    return 'http://localhost:5000';
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Configuration error: VITE_API_URL "${trimmed}" is not a valid URL.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('Configuration error: VITE_API_URL must not contain embedded credentials.');
  }

  if (parsed.search || parsed.hash) {
    throw new Error('Configuration error: VITE_API_URL must not contain query parameters or fragments.');
  }

  if (effectiveIsProd) {
    if (parsed.protocol !== 'https:') {
      throw new Error('Configuration error: Production VITE_API_URL must use HTTPS.');
    }
    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '::1') {
      throw new Error('Configuration error: Production VITE_API_URL must not point to localhost.');
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Configuration error: VITE_API_URL must use http: or https:.');
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function getUtf8ByteLength(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return 0;
  }
  return utf8Encoder.encode(value).byteLength;
}

export function validateExecutionSource(sourceCode) {
  if (typeof sourceCode !== 'string' || sourceCode.trim().length === 0) {
    return { valid: false, error: 'Source code cannot be empty.' };
  }
  if (sourceCode.length > EXECUTION_LIMITS.MAX_SOURCE_CODE_CHARS) {
    return {
      valid: false,
      error: `Source code exceeds the ${EXECUTION_LIMITS.MAX_SOURCE_CODE_CHARS.toLocaleString()} character limit (${sourceCode.length.toLocaleString()} characters).`,
    };
  }
  const sourceBytes = getUtf8ByteLength(sourceCode);
  if (sourceBytes > EXECUTION_LIMITS.MAX_SOURCE_CODE_BYTES) {
    return {
      valid: false,
      error: `Source code exceeds the 256 KiB UTF-8 size limit (${Math.ceil(sourceBytes / 1024)} KiB).`,
    };
  }
  return { valid: true, sourceBytes };
}

export function validateRunInput(input) {
  const normalized = input === undefined || input === null ? '' : String(input);
  const inputBytes = getUtf8ByteLength(normalized);
  if (inputBytes > EXECUTION_LIMITS.MAX_RUN_STDIN_BYTES) {
    return {
      valid: false,
      error: `Input exceeds the 256 KiB custom Run limit (${Math.ceil(inputBytes / 1024)} KiB). Submit directly to evaluate larger stored test cases.`,
    };
  }
  return { valid: true, input: normalized, inputBytes };
}

export function validateSerializedJsonLimit(payload, maxBytes = EXECUTION_LIMITS.MAX_JSON_BODY_BYTES) {
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return { valid: false, error: 'Request payload could not be serialized.' };
  }
  const bodyBytes = getUtf8ByteLength(serialized);
  if (bodyBytes > maxBytes) {
    return {
      valid: false,
      error: `Request payload exceeds the 1 MiB transfer limit (${Math.ceil(bodyBytes / 1024)} KiB serialized).`,
    };
  }
  return { valid: true, bodyBytes };
}

export function validateRunRequestPayload({ language, source_code, input = '' }) {
  if (!SUPPORTED_EXECUTION_LANGUAGES.includes(language)) {
    return { valid: false, error: `Unsupported language: ${String(language)}` };
  }
  const srcCheck = validateExecutionSource(source_code);
  if (!srcCheck.valid) {
    return srcCheck;
  }
  const stdinCheck = validateRunInput(input);
  if (!stdinCheck.valid) {
    return stdinCheck;
  }
  const bodyCheck = validateSerializedJsonLimit({
    source_code,
    input: stdinCheck.input,
    language,
  });
  if (!bodyCheck.valid) {
    return bodyCheck;
  }
  return { valid: true };
}

export function validateSubmitRequestPayload({ problem_id, language, source_code }) {
  if (!problem_id || typeof problem_id !== 'string') {
    return { valid: false, error: 'Invalid problem ID.' };
  }
  if (!SUPPORTED_EXECUTION_LANGUAGES.includes(language)) {
    return { valid: false, error: `Unsupported language: ${String(language)}` };
  }
  const srcCheck = validateExecutionSource(source_code);
  if (!srcCheck.valid) {
    return srcCheck;
  }
  const bodyCheck = validateSerializedJsonLimit({
    problem_id,
    source_code,
    language,
  });
  if (!bodyCheck.valid) {
    return bodyCheck;
  }
  return { valid: true };
}

/**
 * Initial v1.0 formatting capabilities:
 * - Production: JavaScript only (isolated Prettier worker); native & Python disabled server-side.
 * - Development: JavaScript + native C/C++/Java clang-format; Python disabled by default.
 */
export function getFormatterCapabilities(isProd = isProductionBuild()) {
  if (isProd) {
    return Object.freeze({
      javascript: true,
      js: true,
      c: false,
      cpp: false,
      java: false,
      python: false,
    });
  }
  return Object.freeze({
    javascript: true,
    js: true,
    c: true,
    cpp: true,
    java: true,
    python: false,
  });
}

export function canFormatLanguage(language, isProd = isProductionBuild()) {
  const caps = getFormatterCapabilities(isProd);
  return Boolean(language && caps[language] === true);
}

export function resolveSubmissionVerdict(submission) {
  if (!submission) return 'Pending';
  if (typeof submission.verdict_detail === 'string' && submission.verdict_detail.trim().length > 0) {
    return submission.verdict_detail.trim();
  }
  if (typeof submission.status === 'string' && submission.status.trim().length > 0) {
    return submission.status.trim();
  }
  return 'Pending';
}

export function getVerdictDisplay(verdict) {
  if (typeof verdict === 'string' && Object.prototype.hasOwnProperty.call(VERDICT_METADATA, verdict)) {
    return VERDICT_METADATA[verdict];
  }
  return {
    label: verdict ? String(verdict) : 'Unknown',
    tone: 'rejected',
    cssKey: 'unknown',
  };
}

export function parseRetryAfterSeconds(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== 'string') {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isNaN(targetMs)) {
    const diffSeconds = Math.ceil((targetMs - nowMs) / 1000);
    return diffSeconds > 0 ? diffSeconds : 1;
  }
  return null;
}

export function formatApiErrorMessage({
  status = null,
  serverMessage = '',
  retryAfterSeconds = null,
  isTimeout = false,
  isNetworkError = false,
  action = 'request',
} = {}) {
  const retryHint = retryAfterSeconds
    ? ` Please wait ~${retryAfterSeconds}s before trying again.`
    : ' Please wait briefly before trying again.';

  const safeServerMsg = typeof serverMessage === 'string' ? serverMessage.trim() : '';

  if (isTimeout || status === 504) {
    if (action === 'submit') {
      return 'Submission timed out waiting for confirmation from the execution service. Please refresh your submissions list before submitting again.';
    }
    return 'Request timed out waiting for execution confirmation. The service may still be finishing the job—please wait briefly before retrying.';
  }

  if (isNetworkError) {
    if (action === 'submit') {
      return 'Network error before receiving submission confirmation. Please refresh your submissions list before trying again.';
    }
    return 'Unable to reach the server. Check your connection and try again.';
  }

  switch (status) {
    case 400:
      return safeServerMsg || 'The request or problem configuration could not be processed.';
    case 401:
      return 'Your session has expired. Please log in again.';
    case 403:
      return safeServerMsg || 'You do not have permission to perform this action.';
    case 413:
      return safeServerMsg || 'Source code or input exceeds the supported request size limits.';
    case 429:
      if (safeServerMsg && safeServerMsg.toLowerCase().includes('already have an active')) {
        return `${safeServerMsg}${retryAfterSeconds ? ` (retry in ~${retryAfterSeconds}s)` : ''}`;
      }
      return `Too many requests.${retryHint}`;
    case 502:
      return 'Execution service returned an unexpected temporary error. Please try again shortly.';
    case 503:
      if (safeServerMsg && safeServerMsg.toLowerCase().includes('disabled')) {
        return safeServerMsg;
      }
      if (safeServerMsg && safeServerMsg.toLowerCase().includes('operator intervention')) {
        return `Execution service is temporarily unavailable.${retryHint}`;
      }
      return `Service is temporarily busy or unavailable.${retryHint}`;
    default:
      return safeServerMsg || (status ? `Request failed with status ${status}.` : 'Request failed.');
  }
}
