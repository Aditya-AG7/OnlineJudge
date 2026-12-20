const { SUPPORTED_LANGUAGES } = require('./languages');
const { getExecutionLimits } = require('./resourceLimits');

const API_LIMITS = Object.freeze({
  MAX_SOURCE_CODE_BYTES: 256 * 1024, // 256 KiB
  MAX_SINGLE_INPUT_BYTES: 2 * 1024 * 1024, // 2 MiB
  MAX_SINGLE_OUTPUT_BYTES: 2 * 1024 * 1024, // 2 MiB
  MAX_TEST_CASES: 100,
  MAX_COMBINED_TEST_CASES_BYTES: 10 * 1024 * 1024, // 10 MiB
  MAX_HTTP_BODY_BYTES: 16 * 1024 * 1024, // 16 MiB
  MAX_DIAGNOSTIC_FIELD_BYTES: 8 * 1024, // 8 KiB
  MAX_EVAL_RESPONSE_BYTES: 4 * 1024 * 1024, // 4 MiB
  MAX_TIMEOUT_MS: 10000,
});

class RequestValidationError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'RequestValidationError';
    this.statusCode = statusCode;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSourceCode(sourceCode) {
  if (typeof sourceCode !== 'string') {
    throw new RequestValidationError(400, 'source_code must be a string');
  }
  if (sourceCode.trim().length === 0) {
    throw new RequestValidationError(400, 'source_code must not be empty');
  }
  const byteLen = Buffer.byteLength(sourceCode, 'utf8');
  if (byteLen > API_LIMITS.MAX_SOURCE_CODE_BYTES) {
    throw new RequestValidationError(
      413,
      'source_code exceeds maximum size of 256 KiB'
    );
  }
}

function assertLanguage(language) {
  if (typeof language !== 'string' || !SUPPORTED_LANGUAGES.includes(language)) {
    throw new RequestValidationError(400, 'Unsupported language');
  }
}

function parseAndClampLimits(language, rawLimits, options = {}) {
  const ceiling = getExecutionLimits(language, {}, options);
  const overrides = {};

  if (rawLimits === undefined) {
    return overrides;
  }
  if (!isPlainObject(rawLimits)) {
    throw new RequestValidationError(400, 'limits must be an object');
  }

  if (rawLimits.timeout_ms !== undefined) {
    const t = rawLimits.timeout_ms;
    if (!Number.isInteger(t) || t <= 0 || t > API_LIMITS.MAX_TIMEOUT_MS) {
      throw new RequestValidationError(
        400,
        `limits.timeout_ms must be an integer between 1 and ${API_LIMITS.MAX_TIMEOUT_MS}`
      );
    }
    overrides.deadlineMs = Math.min(t, ceiling.deadlineMs);
  }

  if (rawLimits.memory_limit_kb !== undefined) {
    const m = rawLimits.memory_limit_kb;
    if (!Number.isInteger(m) || m <= 0) {
      throw new RequestValidationError(
        400,
        'limits.memory_limit_kb must be a positive integer'
      );
    }
    const requestedBytes = m * 1024;
    overrides.memoryBytes = Math.min(requestedBytes, ceiling.memoryBytes);
  }

  return overrides;
}

function validateRunRequest(body, options = {}) {
  if (!isPlainObject(body)) {
    throw new RequestValidationError(400, 'Request body must be a JSON object');
  }

  assertLanguage(body.language);
  assertSourceCode(body.source_code);

  let stdin = '';
  if (body.stdin !== undefined) {
    if (typeof body.stdin !== 'string') {
      throw new RequestValidationError(400, 'stdin must be a string');
    }
    if (Buffer.byteLength(body.stdin, 'utf8') > API_LIMITS.MAX_SINGLE_INPUT_BYTES) {
      throw new RequestValidationError(
        413,
        'stdin exceeds maximum size of 2 MiB'
      );
    }
    stdin = body.stdin;
  }

  const limitsOverride = parseAndClampLimits(body.language, body.limits, options);

  return {
    language: body.language,
    source_code: body.source_code,
    stdin,
    limitsOverride,
  };
}

function validateEvaluateRequest(body, options = {}) {
  if (!isPlainObject(body)) {
    throw new RequestValidationError(400, 'Request body must be a JSON object');
  }

  let clientJobId = null;
  if (body.job_id !== undefined) {
    if (typeof body.job_id !== 'string' || body.job_id.trim().length === 0) {
      throw new RequestValidationError(400, 'job_id must be a non-empty string');
    }
    clientJobId = body.job_id;
  }

  assertLanguage(body.language);
  assertSourceCode(body.source_code);

  if (!Array.isArray(body.test_cases)) {
    throw new RequestValidationError(400, 'test_cases must be an array');
  }
  if (body.test_cases.length === 0) {
    throw new RequestValidationError(
      400,
      'test_cases must contain at least one test case'
    );
  }
  if (body.test_cases.length > API_LIMITS.MAX_TEST_CASES) {
    throw new RequestValidationError(
      413,
      `test_cases exceeds maximum count of ${API_LIMITS.MAX_TEST_CASES}`
    );
  }

  const seenIds = new Set();
  let combinedBytes = 0;
  const normalizedCases = [];

  for (let i = 0; i < body.test_cases.length; i += 1) {
    const tc = body.test_cases[i];
    if (!isPlainObject(tc)) {
      throw new RequestValidationError(400, `test_cases[${i}] must be an object`);
    }
    if (typeof tc.id !== 'string' || tc.id.trim().length === 0) {
      throw new RequestValidationError(
        400,
        `test_cases[${i}].id must be a non-empty string`
      );
    }
    if (seenIds.has(tc.id)) {
      throw new RequestValidationError(
        400,
        `Duplicate test case id: "${tc.id}"`
      );
    }
    seenIds.add(tc.id);

    if (typeof tc.input !== 'string') {
      throw new RequestValidationError(
        400,
        `test_cases[${i}].input must be a string`
      );
    }
    if (typeof tc.expected_output !== 'string') {
      throw new RequestValidationError(
        400,
        `test_cases[${i}].expected_output must be a string`
      );
    }

    const inputBytes = Buffer.byteLength(tc.input, 'utf8');
    if (inputBytes > API_LIMITS.MAX_SINGLE_INPUT_BYTES) {
      throw new RequestValidationError(
        413,
        `test_cases[${i}].input exceeds maximum size of 2 MiB`
      );
    }

    const expectedBytes = Buffer.byteLength(tc.expected_output, 'utf8');
    if (expectedBytes > API_LIMITS.MAX_SINGLE_OUTPUT_BYTES) {
      throw new RequestValidationError(
        413,
        `test_cases[${i}].expected_output exceeds maximum size of 2 MiB`
      );
    }

    combinedBytes += inputBytes + expectedBytes;
    if (combinedBytes > API_LIMITS.MAX_COMBINED_TEST_CASES_BYTES) {
      throw new RequestValidationError(
        413,
        'Combined test_cases input and expected_output exceeds maximum size of 10 MiB'
      );
    }

    if (tc.is_sample !== undefined && typeof tc.is_sample !== 'boolean') {
      throw new RequestValidationError(
        400,
        `test_cases[${i}].is_sample must be a boolean`
      );
    }

    normalizedCases.push({
      id: tc.id,
      input: tc.input,
      expected_output: tc.expected_output,
      is_sample: Boolean(tc.is_sample),
    });
  }

  const limitsOverride = parseAndClampLimits(body.language, body.limits, options);

  return {
    clientJobId,
    language: body.language,
    source_code: body.source_code,
    test_cases: normalizedCases,
    limitsOverride,
  };
}

module.exports = {
  API_LIMITS,
  RequestValidationError,
  parseAndClampLimits,
  validateRunRequest,
  validateEvaluateRequest,
};
