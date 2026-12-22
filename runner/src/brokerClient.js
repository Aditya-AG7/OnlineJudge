const crypto = require('node:crypto');
const net = require('node:net');

const PROTOCOL_VERSION = 1;
const MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4,194,304 bytes
const FRAME_HEADER_BYTES = 4;
const MAX_SOURCE_DECODED_BYTES = 262_144; // 256 KiB
const MAX_STDIN_DECODED_BYTES = 2_097_152; // 2 MiB
const MAX_OUTPUT_DECODED_BYTES = 2_097_152; // 2 MiB
const MAX_DEADLINE_OVERRIDE_MS = 10_000;
const MAX_MEMORY_OVERRIDE_BYTES = 301_989_888; // 288 MiB Azure-small wire ceiling
// Root JSON object counts as depth 1; deepest permitted container depth is 4.
const MAX_JSON_NESTING_DEPTH = 4;
const MAX_JSON_KEY_BYTES = 64;
const MAX_JSON_NODES_PER_FRAME = 128;
const COMPILED_LANGUAGES = new Set(['c', 'cpp', 'java']);

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const MAX_HANDSHAKE_PAYLOAD_BYTES = 1024;
const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000;
const DEFAULT_INCOMPLETE_FRAME_TIMEOUT_MS = 5_000;

const PERMITTED_OPS = Object.freeze([
  'get_status',
  'begin_job',
  'run_phase',
  'cancel_job',
  'finish_job',
]);
const PERMITTED_OP_SET = new Set(PERMITTED_OPS);
const MUTATING_OP_SET = new Set(['begin_job', 'run_phase', 'cancel_job', 'finish_job']);

const BROKER_STATES = new Set([
  'IDLE',
  'JOB_ADMITTED',
  'COMPILING',
  'COMPILED',
  'COMPILE_FAILED',
  'EXECUTING',
  'PHASE_DONE',
  'FINISHING',
  'CANCELLING',
  'CLEANUP_FAILED',
  'SHUTTING_DOWN',
]);

const RESULT_STATUSES = new Set([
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

const ALLOWED_SIGNAL_NAMES = new Set([
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGILL',
  'SIGTRAP',
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGKILL',
  'SIGUSR1',
  'SIGSEGV',
  'SIGUSR2',
  'SIGPIPE',
  'SIGALRM',
  'SIGTERM',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGSYS',
]);

const ALLOWED_ERROR_CODES = new Set([
  'ERR_INVALID_JSON',
  'ERR_DUPLICATE_JSON_KEY',
  'ERR_EXCESSIVE_NESTING',
  'ERR_TRAILING_DATA',
  'ERR_NOT_JSON_OBJECT',
  'ERR_UNSUPPORTED_PROTOCOL_VERSION',
  'ERR_UNSUPPORTED_OPERATION',
  'ERR_UNKNOWN_FIELD',
  'ERR_MISSING_REQUIRED_FIELD',
  'ERR_INVALID_FIELD_TYPE',
  'ERR_INVALID_UTF8',
  'ERR_OUT_OF_RANGE_INTEGER',
  'ERR_INVALID_IDENTIFIER',
  'ERR_INVALID_BASE64',
  'ERR_OVERSIZED_PAYLOAD_FIELD',
  'ERR_EMPTY_SOURCE_CODE',
  'ERR_ZERO_LENGTH_FRAME',
  'ERR_OVERSIZED_FRAME',
  'ERR_SESSION_MISMATCH',
  'ERR_STALE_SEQUENCE',
  'ERR_DUPLICATE_REQUEST_ID',
  'ERR_UNAUTHORIZED_CHANNEL',
  'ERR_OWNERSHIP_LOST',
  'ERR_STALE_JOB',
  'ERR_JOB_ALREADY_ACTIVE',
  'ERR_RANDOMNESS_FAILURE',
  'ERR_CLEANUP_FAILED',
  'ERR_SHUTTING_DOWN',
  'ERR_INVALID_JOB_ID',
  'ERR_UNSUPPORTED_LANGUAGE',
  'ERR_LANGUAGE_COMPILE_MISMATCH',
  'ERR_INTERPRETED_CANNOT_COMPILE',
  'ERR_INVALID_TRANSITION',
  'ERR_PHASE_IN_PROGRESS',
  'ERR_COMPILE_FAILED',
  'ERR_JOB_TERMINATING',
  'ERR_JOB_CANCELLED',
  'ERR_COMPILE_REQUIRED',
  'ERR_PHASE_INDEX_OUT_OF_RANGE',
  'ERR_NON_SEQUENTIAL_PHASE_INDEX',
  'ERR_PHASE_INDEX_MISMATCH',
  'ERR_STALE_OR_UNKNOWN_JOB',
  'ERR_ARTIFACT_VERIFICATION_FAILED',
  'ERR_DURABILITY_FAILED',
  'ERR_UNCERTAIN_DURABILITY',
  'NSJAIL_INTERNAL_FAILURE',
  'CGROUP_TELEMETRY_FAILED',
  'CGROUP_LIMIT_VERIFY_FAILED',
  'CGROUP_LIMIT_INIT_FAILED',
  'CGROUP_LIMIT_FILE_MISSING',
  'CGROUP_LIMIT_UNREADABLE',
  'CGROUP_LIMIT_MALFORMED',
  'CGROUP_LIMIT_WRITE_FAILED',
  'CGROUP_SERVICE_LIMITS_MISMATCH',
  'CGROUP_PROFILE_CONFLICT',
  'CGROUP_AZURE_SMALL_REQUIRES_EC2',
  'CGROUP_PARENT_TELEMETRY_MISSING',
  'CGROUP_PARENT_TELEMETRY_UNREADABLE',
  'CGROUP_PARENT_TELEMETRY_MALFORMED',
  'AGGREGATE_CGROUP_OOM',
  'DAEMON_CGROUP_OOM',
  'MISSING_BUILD_ARTIFACT',
  'JOB_DEADLINE_EXCEEDED',
  'CLIENT_ABORTED',
  'INTERNAL_ERROR',
]);

const SUPPORTED_LANGUAGES = new Set(['c', 'cpp', 'python', 'java', 'javascript']);
const IDENTIFIER_REGEX = /^[A-Za-z0-9_.:-]{1,64}$/;
const BROKER_JOB_ID_REGEX = /^job-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const QUERY_STATUS_SET = new Set(['unknown', 'active', 'completed', 'rejected', 'cleanup_failed']);
const BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

class BrokerClientError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BrokerClientError';
    this.code = code;
    this.retryable = Boolean(details.retryable);
    this.uncertain = Boolean(details.uncertain);
    if (details.cause !== undefined) {
      this.cause = details.cause;
    }
  }
}

class BrokerProtocolError extends BrokerClientError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'BrokerProtocolError';
  }
}

class BrokerTimeoutError extends BrokerClientError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'BrokerTimeoutError';
  }
}

class BrokerUncertainCompletionError extends BrokerClientError {
  constructor(message, { op, requestId, sessionId, seq, cause } = {}) {
    super('ERR_UNCERTAIN_COMPLETION', message, { retryable: false, uncertain: true, cause });
    this.name = 'BrokerUncertainCompletionError';
    this.mutating = true;
    this.op = op ?? null;
    this.requestId = requestId ?? null;
    this.sessionId = sessionId ?? null;
    this.seq = seq ?? null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSafeIntegerRange(value, min, max, fieldName) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BrokerProtocolError(
      'ERR_OUT_OF_RANGE_INTEGER',
      `${fieldName} must be a safe integer in [${min}, ${max}]`
    );
  }
}

function decodeBase64Strict(encoded, maxDecodedBytes, fieldName = 'base64') {
  if (typeof encoded !== 'string') {
    throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', `${fieldName} must be a string`);
  }
  if (encoded.length === 0) {
    return Buffer.alloc(0);
  }
  if (encoded.length % 4 !== 0) {
    throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} length must be a multiple of 4`);
  }
  const maxEncodedLen = Math.ceil(maxDecodedBytes / 3) * 4;
  if (encoded.length > maxEncodedLen) {
    throw new BrokerProtocolError(
      'ERR_OVERSIZED_PAYLOAD_FIELD',
      `${fieldName} exceeds maximum allowed encoded size`
    );
  }
  if (!BASE64_REGEX.test(encoded) || encoded.endsWith('====')) {
    throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} contains invalid Base64 characters or padding`);
  }

  const len = encoded.length;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  if (encoded[len - 2] === '=') {
    if (encoded[len - 1] !== '=') {
      throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} has malformed padding`);
    }
    const v1 = alphabet.indexOf(encoded[len - 3]);
    if (v1 < 0 || (v1 & 0x0f) !== 0) {
      throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} has noncanonical unused trailing bits`);
    }
  } else if (encoded[len - 1] === '=') {
    const v2 = alphabet.indexOf(encoded[len - 2]);
    if (v2 < 0 || (v2 & 0x03) !== 0) {
      throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} has noncanonical unused trailing bits`);
    }
  }

  const padding = encoded[len - 1] === '=' ? (encoded[len - 2] === '=' ? 2 : 1) : 0;
  const expectedDecodedLen = (len / 4) * 3 - padding;
  if (expectedDecodedLen > maxDecodedBytes) {
    throw new BrokerProtocolError('ERR_OVERSIZED_PAYLOAD_FIELD', `${fieldName} exceeds maximum decoded bytes`);
  }

  const buf = Buffer.from(encoded, 'base64');
  if (buf.length !== expectedDecodedLen) {
    throw new BrokerProtocolError('ERR_INVALID_BASE64', `${fieldName} failed canonical Base64 check`);
  }
  return buf;
}

function encodeBase64(input) {
  if (typeof input === 'string') {
    return Buffer.from(input, 'utf8').toString('base64');
  }
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return Buffer.from(input).toString('base64');
  }
  throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Base64 input must be a string or Buffer');
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Strict JSON parser enforcing:
 * - Maximum frame payload size (4,194,304 bytes)
 * - Valid UTF-8 and rejection of unpaired Unicode surrogates
 * - Root must be a JSON object (depth 1); arrays are forbidden
 * - Maximum container nesting depth of 4 (depths 1..4 allowed, >= 5 rejected)
 * - Maximum object key length of 64 UTF-8 bytes
 * - Maximum 128 total JSON values and containers per frame
 * - Duplicate object key rejection
 * - Rejection of floats and integers outside JS safe integer range
 * - No trailing data
 * Never echoes arbitrary untrusted JSON keys or parser text in error messages.
 */
function parseStrictJsonObject(rawBytes) {
  let buf;
  if (Buffer.isBuffer(rawBytes)) {
    buf = rawBytes;
  } else if (typeof rawBytes === 'string') {
    if (hasLoneSurrogate(rawBytes)) {
      throw new BrokerProtocolError('ERR_INVALID_UTF8', 'Payload contains unpaired Unicode surrogate');
    }
    const byteLen = Buffer.byteLength(rawBytes, 'utf8');
    if (byteLen === 0) {
      throw new BrokerProtocolError('ERR_INVALID_JSON', 'Empty JSON payload');
    }
    if (byteLen > MAX_FRAME_PAYLOAD_BYTES) {
      throw new BrokerProtocolError(
        'ERR_OVERSIZED_FRAME',
        `JSON payload exceeds maximum frame size of ${MAX_FRAME_PAYLOAD_BYTES} bytes`
      );
    }
    buf = Buffer.from(rawBytes, 'utf8');
  } else {
    throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'JSON payload must be a Buffer or UTF-8 string');
  }

  if (buf.length === 0) {
    throw new BrokerProtocolError('ERR_INVALID_JSON', 'Empty JSON payload');
  }
  if (buf.length > MAX_FRAME_PAYLOAD_BYTES) {
    throw new BrokerProtocolError(
      'ERR_OVERSIZED_FRAME',
      `JSON payload exceeds maximum frame size of ${MAX_FRAME_PAYLOAD_BYTES} bytes`
    );
  }

  let text;
  try {
    text = utf8FatalDecoder.decode(buf);
  } catch (err) {
    throw new BrokerProtocolError('ERR_INVALID_UTF8', 'Payload contains invalid UTF-8', { cause: err });
  }

  const len = text.length;
  let pos = 0;
  let nodeCount = 0;

  function skipWs() {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function scanString() {
    pos += 1;
    const start = pos;
    let hasEscape = false;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        const raw = text.slice(start, pos);
        pos += 1;
        let decoded;
        try {
          decoded = hasEscape ? JSON.parse(`"${raw}"`) : raw;
        } catch {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Malformed JSON string');
        }
        if (hasLoneSurrogate(decoded)) {
          throw new BrokerProtocolError('ERR_INVALID_UTF8', 'JSON string contains unpaired Unicode surrogate');
        }
        return decoded;
      }
      if (c === 0x5c) {
        hasEscape = true;
        pos += 2;
        continue;
      }
      if (c < 0x20) {
        throw new BrokerProtocolError('ERR_INVALID_JSON', 'Unescaped control character in JSON string');
      }
      pos += 1;
    }
    throw new BrokerProtocolError('ERR_INVALID_JSON', 'Unterminated JSON string');
  }

  function scanValue(depth) {
    skipWs();
    if (pos >= len) {
      throw new BrokerProtocolError('ERR_INVALID_JSON', 'Unexpected end of JSON');
    }
    nodeCount += 1;
    if (nodeCount > MAX_JSON_NODES_PER_FRAME) {
      throw new BrokerProtocolError(
        'ERR_EXCESSIVE_NESTING',
        'JSON structure exceeds maximum 128 values and containers per frame'
      );
    }
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      if (depth >= MAX_JSON_NESTING_DEPTH) {
        throw new BrokerProtocolError(
          'ERR_EXCESSIVE_NESTING',
          'JSON container nesting exceeds maximum depth of 4 (root object = 1)'
        );
      }
      pos += 1;
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos += 1;
        return;
      }
      const seenKeys = new Set();
      while (true) {
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x22) {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Expected JSON object key');
        }
        const key = scanString();
        if (Buffer.byteLength(key, 'utf8') > MAX_JSON_KEY_BYTES) {
          throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'JSON object key exceeds 64 UTF-8 bytes');
        }
        if (seenKeys.has(key)) {
          throw new BrokerProtocolError('ERR_DUPLICATE_JSON_KEY', 'Duplicate JSON key');
        }
        seenKeys.add(key);
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Expected ":" after JSON key');
        }
        pos += 1;
        scanValue(depth + 1);
        skipWs();
        if (pos >= len) {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Unterminated JSON object');
        }
        const sep = text.charCodeAt(pos);
        if (sep === 0x2c) {
          pos += 1;
          continue;
        }
        if (sep === 0x7d) {
          pos += 1;
          return;
        }
        throw new BrokerProtocolError('ERR_INVALID_JSON', 'Expected "," or "}" in JSON object');
      }
    } else if (ch === 0x5b) {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'JSON arrays are not permitted in IPC payloads');
    } else {
      if (depth === 0) {
        throw new BrokerProtocolError('ERR_NOT_JSON_OBJECT', 'Top-level JSON payload must be an object');
      }
      if (ch === 0x22) {
        scanString();
      } else if (text.startsWith('true', pos)) {
        pos += 4;
      } else if (text.startsWith('false', pos)) {
        pos += 5;
      } else if (text.startsWith('null', pos)) {
        pos += 4;
      } else {
        const start = pos;
        if (text.charCodeAt(pos) === 0x2d) pos += 1;
        while (pos < len) {
          const d = text.charCodeAt(pos);
          if (d >= 0x30 && d <= 0x39) {
            pos += 1;
          } else {
            break;
          }
        }
        if (pos === start || (pos === start + 1 && text.charCodeAt(start) === 0x2d)) {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Invalid JSON token');
        }
        if (pos < len) {
          const next = text.charCodeAt(pos);
          if (next === 0x2e || next === 0x65 || next === 0x45) {
            throw new BrokerProtocolError(
              'ERR_INVALID_FIELD_TYPE',
              'Floating-point numeric literals are not permitted'
            );
          }
        }
        const numLiteral = text.slice(start, pos);
        let parsedBig;
        try {
          parsedBig = BigInt(numLiteral);
        } catch {
          throw new BrokerProtocolError('ERR_INVALID_JSON', 'Invalid integer literal');
        }
        if (parsedBig > MAX_SAFE_BIGINT || parsedBig < MIN_SAFE_BIGINT) {
          throw new BrokerProtocolError(
            'ERR_OUT_OF_RANGE_INTEGER',
            'Integer literal exceeds JavaScript safe integer bounds'
          );
        }
      }
    }
  }

  try {
    scanValue(0);
    skipWs();
    if (pos !== len) {
      throw new BrokerProtocolError('ERR_TRAILING_DATA', 'Unexpected trailing data after JSON object');
    }
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      throw new BrokerProtocolError('ERR_NOT_JSON_OBJECT', 'Top-level JSON payload must be an object');
    }
    return parsed;
  } catch (err) {
    if (err instanceof BrokerClientError) {
      throw err;
    }
    throw new BrokerProtocolError('ERR_INVALID_JSON', 'Malformed JSON payload', { cause: err });
  }
}

function assertAllowedKeys(obj, allowedKeys, context) {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', `Unknown field in ${context}`);
    }
  }
}

function validateAndNormalizeLimits(limits) {
  if (limits === undefined) {
    return undefined;
  }
  if (!isPlainObject(limits)) {
    throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'limits must be a plain object');
  }
  assertAllowedKeys(limits, ['deadline_ms', 'memory_bytes'], 'limits');
  const out = {};
  if (limits.deadline_ms !== undefined) {
    assertSafeIntegerRange(limits.deadline_ms, 1, MAX_DEADLINE_OVERRIDE_MS, 'limits.deadline_ms');
    out.deadline_ms = limits.deadline_ms;
  }
  if (limits.memory_bytes !== undefined) {
    assertSafeIntegerRange(limits.memory_bytes, 1, MAX_MEMORY_OVERRIDE_BYTES, 'limits.memory_bytes');
    out.memory_bytes = limits.memory_bytes;
  }
  return out;
}

function validateRequest(req) {
  if (!isPlainObject(req)) {
    throw new BrokerProtocolError('ERR_NOT_JSON_OBJECT', 'Request must be a plain object');
  }
  if (req.protocol_version !== PROTOCOL_VERSION) {
    throw new BrokerProtocolError('ERR_UNSUPPORTED_PROTOCOL_VERSION', 'Unsupported protocol_version');
  }
  if (typeof req.op !== 'string' || !PERMITTED_OP_SET.has(req.op)) {
    throw new BrokerProtocolError('ERR_UNSUPPORTED_OPERATION', 'Unsupported operation');
  }
  if (typeof req.request_id !== 'string' || !IDENTIFIER_REGEX.test(req.request_id)) {
    throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid request_id (1..64 ASCII chars)');
  }
  if (typeof req.session_id !== 'string' || !IDENTIFIER_REGEX.test(req.session_id)) {
    throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid session_id (1..64 ASCII chars)');
  }
  assertSafeIntegerRange(req.seq, 1, Number.MAX_SAFE_INTEGER, 'seq');

  switch (req.op) {
    case 'get_status':
      assertAllowedKeys(
        req,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'query_request_id'],
        'get_status request'
      );
      if (
        req.query_request_id !== undefined &&
        (typeof req.query_request_id !== 'string' || !IDENTIFIER_REGEX.test(req.query_request_id))
      ) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid query_request_id');
      }
      break;

    case 'begin_job': {
      assertAllowedKeys(
        req,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'language', 'source_base64', 'limits'],
        'begin_job request'
      );
      if (typeof req.language !== 'string' || !SUPPORTED_LANGUAGES.has(req.language)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Unsupported language');
      }
      const decodedSrc = decodeBase64Strict(req.source_base64, MAX_SOURCE_DECODED_BYTES, 'source_base64');
      if (decodedSrc.length === 0) {
        throw new BrokerProtocolError('ERR_EMPTY_SOURCE_CODE', 'source_code must not be empty');
      }
      let srcText;
      try {
        srcText = utf8FatalDecoder.decode(decodedSrc);
      } catch (err) {
        throw new BrokerProtocolError('ERR_INVALID_UTF8', 'source_code must be valid UTF-8', { cause: err });
      }
      if (srcText.trim().length === 0) {
        throw new BrokerProtocolError('ERR_EMPTY_SOURCE_CODE', 'source_code must not be whitespace-only');
      }
      validateAndNormalizeLimits(req.limits);
      break;
    }

    case 'run_phase':
      assertAllowedKeys(
        req,
        [
          'protocol_version',
          'op',
          'request_id',
          'session_id',
          'seq',
          'job_id',
          'phase',
          'phase_index',
          'stdin_base64',
          'max_output_bytes',
        ],
        'run_phase request'
      );
      if (typeof req.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(req.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (req.phase !== 'compile' && req.phase !== 'execute') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'phase must be "compile" or "execute"');
      }
      if (req.phase === 'compile') {
        if (req.phase_index !== undefined) {
          throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', 'phase_index is not permitted for compile phase');
        }
        if (req.stdin_base64 !== undefined && req.stdin_base64 !== '') {
          throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', 'stdin_base64 is not permitted for compile phase');
        }
      } else {
        assertSafeIntegerRange(req.phase_index, 0, 99, 'phase_index');
        if (req.stdin_base64 !== undefined) {
          decodeBase64Strict(req.stdin_base64, MAX_STDIN_DECODED_BYTES, 'stdin_base64');
        }
      }
      if (req.max_output_bytes !== undefined) {
        assertSafeIntegerRange(req.max_output_bytes, 1, MAX_OUTPUT_DECODED_BYTES, 'max_output_bytes');
      }
      break;

    case 'cancel_job':
      assertAllowedKeys(
        req,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'job_id', 'reason'],
        'cancel_job request'
      );
      if (typeof req.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(req.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (req.reason !== undefined) {
        if (
          typeof req.reason !== 'string' ||
          hasLoneSurrogate(req.reason) ||
          req.reason.includes('\0')
        ) {
          throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid cancel reason');
        }
        const reasonBytes = Buffer.byteLength(req.reason, 'utf8');
        if (reasonBytes === 0 || reasonBytes > 256) {
          throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Cancel reason must be 1..256 UTF-8 bytes');
        }
      }
      break;

    case 'finish_job':
      assertAllowedKeys(
        req,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'job_id'],
        'finish_job request'
      );
      if (typeof req.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(req.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      break;
  }
}

function validateAndNormalizeResponse(resp, options = {}) {
  const { requestedMaxOutputBytes = null } = isPlainObject(options) ? options : {};
  if (!isPlainObject(resp)) {
    throw new BrokerProtocolError('ERR_NOT_JSON_OBJECT', 'Response must be a JSON object');
  }
  if (resp.protocol_version !== PROTOCOL_VERSION) {
    throw new BrokerProtocolError('ERR_UNSUPPORTED_PROTOCOL_VERSION', 'Unsupported response protocol_version');
  }
  if (typeof resp.op !== 'string' || !PERMITTED_OP_SET.has(resp.op)) {
    throw new BrokerProtocolError('ERR_UNSUPPORTED_OPERATION', 'Unsupported response operation');
  }
  if (typeof resp.request_id !== 'string' || !IDENTIFIER_REGEX.test(resp.request_id)) {
    throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid response request_id');
  }
  if (typeof resp.session_id !== 'string' || !IDENTIFIER_REGEX.test(resp.session_id)) {
    throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid response session_id');
  }
  if (typeof resp.ok !== 'boolean') {
    throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Response ok must be a boolean');
  }
  assertSafeIntegerRange(resp.seq, resp.ok ? 1 : 0, Number.MAX_SAFE_INTEGER, 'seq');

  if (!resp.ok) {
    assertAllowedKeys(
      resp,
      ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'ok', 'error'],
      'error response'
    );
    if (!isPlainObject(resp.error)) {
      throw new BrokerProtocolError('ERR_MISSING_REQUIRED_FIELD', 'Response error object is required');
    }
    assertAllowedKeys(resp.error, ['code', 'message', 'retryable'], 'error');
    if (typeof resp.error.code !== 'string' || !ALLOWED_ERROR_CODES.has(resp.error.code)) {
      throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Disallowed or invalid error.code');
    }
    if (typeof resp.error.message !== 'string') {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'error.message must be a string');
    }
    if (hasLoneSurrogate(resp.error.message)) {
      throw new BrokerProtocolError('ERR_INVALID_UTF8', 'error.message contains unpaired Unicode surrogate');
    }
    const errMsgBytes = Buffer.byteLength(resp.error.message, 'utf8');
    if (errMsgBytes === 0) {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'error.message must not be empty');
    }
    if (errMsgBytes > 512) {
      throw new BrokerProtocolError('ERR_OVERSIZED_PAYLOAD_FIELD', 'error.message exceeds 512 UTF-8 bytes');
    }
    if (resp.error.retryable !== undefined && typeof resp.error.retryable !== 'boolean') {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'error.retryable must be a boolean');
    }
    return { ...resp };
  }

  switch (resp.op) {
    case 'get_status':
      assertAllowedKeys(
        resp,
        [
          'protocol_version',
          'op',
          'request_id',
          'session_id',
          'seq',
          'ok',
          'state',
          'ready',
          'cleanup_failed',
          'active_job_id',
          'execution_owner_connected',
          'control_connections',
          'last_mutating_seq',
          'query_request_status',
        ],
        'get_status response'
      );
      if (typeof resp.state !== 'string' || !BROKER_STATES.has(resp.state)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid state in get_status response');
      }
      for (const bField of ['ready', 'cleanup_failed', 'execution_owner_connected']) {
        if (typeof resp[bField] !== 'boolean') {
          throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', `${bField} must be a boolean`);
        }
      }
      if (
        resp.active_job_id !== null &&
        (typeof resp.active_job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(resp.active_job_id))
      ) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid active_job_id');
      }
      assertSafeIntegerRange(resp.control_connections, 0, 2, 'control_connections');
      assertSafeIntegerRange(resp.last_mutating_seq, 0, Number.MAX_SAFE_INTEGER, 'last_mutating_seq');
      if (resp.query_request_status !== undefined && !QUERY_STATUS_SET.has(resp.query_request_status)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid query_request_status');
      }
      return { ...resp };

    case 'begin_job':
      assertAllowedKeys(
        resp,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'ok', 'job_id', 'state', 'requires_compile'],
        'begin_job response'
      );
      if (typeof resp.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(resp.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (resp.state !== 'JOB_ADMITTED') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'begin_job response state must be JOB_ADMITTED');
      }
      if (typeof resp.requires_compile !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'requires_compile must be a boolean');
      }
      return { ...resp };

    case 'run_phase': {
      assertAllowedKeys(
        resp,
        [
          'protocol_version',
          'op',
          'request_id',
          'session_id',
          'seq',
          'ok',
          'job_id',
          'phase',
          'phase_index',
          'state',
          'status',
          'exit_code',
          'signal',
          'stdout_base64',
          'stderr_base64',
          'output_bytes',
          'output_truncated',
          'timed_out',
          'oom_killed',
          'duration_ms',
          'memory_peak_bytes',
          'artifact_verified',
          'phase_error',
        ],
        'run_phase response'
      );
      if (typeof resp.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(resp.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (resp.phase !== 'compile' && resp.phase !== 'execute') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid phase');
      }
      if (resp.phase === 'compile') {
        if (resp.phase_index !== undefined) {
          throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', 'phase_index not allowed for compile response');
        }
      } else {
        assertSafeIntegerRange(resp.phase_index, 0, 99, 'phase_index');
      }
      if (typeof resp.state !== 'string' || !BROKER_STATES.has(resp.state)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid state');
      }
      if (typeof resp.status !== 'string' || !RESULT_STATUSES.has(resp.status)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid status');
      }
      if (resp.exit_code !== null) {
        assertSafeIntegerRange(resp.exit_code, 0, 255, 'exit_code');
      }
      if (resp.signal !== null && (typeof resp.signal !== 'string' || !ALLOWED_SIGNAL_NAMES.has(resp.signal))) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Disallowed or invalid signal');
      }
      if (resp.exit_code !== null && resp.signal !== null) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'exit_code and signal are mutually exclusive');
      }
      if (resp.exit_code === null && resp.signal === null && resp.status !== 'InternalError') {
        throw new BrokerProtocolError(
          'ERR_INVALID_FIELD_TYPE',
          'Either exit_code or signal must be present unless status is InternalError'
        );
      }
      if (resp.status === 'Success' && (resp.exit_code !== 0 || resp.signal !== null)) {
        throw new BrokerProtocolError(
          'ERR_INVALID_FIELD_TYPE',
          'Success status requires exit_code === 0 and signal === null'
        );
      }

      const outputCap =
        requestedMaxOutputBytes !== null
          ? Math.min(requestedMaxOutputBytes, MAX_OUTPUT_DECODED_BYTES)
          : MAX_OUTPUT_DECODED_BYTES;
      const stdout = decodeBase64Strict(resp.stdout_base64, MAX_OUTPUT_DECODED_BYTES, 'stdout_base64');
      const stderr = decodeBase64Strict(resp.stderr_base64, MAX_OUTPUT_DECODED_BYTES, 'stderr_base64');
      const combined = stdout.length + stderr.length;
      if (combined > MAX_OUTPUT_DECODED_BYTES || combined > outputCap) {
        throw new BrokerProtocolError(
          'ERR_OVERSIZED_PAYLOAD_FIELD',
          'Combined stdout and stderr exceeds allowed output limit'
        );
      }
      assertSafeIntegerRange(resp.output_bytes, combined, combined, 'output_bytes');
      if (typeof resp.output_truncated !== 'boolean' || typeof resp.timed_out !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'output_truncated and timed_out must be booleans');
      }
      if (resp.oom_killed !== null && typeof resp.oom_killed !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'oom_killed must be boolean or null');
      }
      assertSafeIntegerRange(resp.duration_ms, 0, Number.MAX_SAFE_INTEGER, 'duration_ms');
      if (resp.memory_peak_bytes !== null) {
        assertSafeIntegerRange(resp.memory_peak_bytes, 0, Number.MAX_SAFE_INTEGER, 'memory_peak_bytes');
      }
      if (resp.artifact_verified !== undefined && typeof resp.artifact_verified !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'artifact_verified must be a boolean');
      }
      if (resp.phase_error !== undefined && resp.phase_error !== null) {
        if (!isPlainObject(resp.phase_error)) {
          throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'phase_error must be an object or null');
        }
        assertAllowedKeys(resp.phase_error, ['code', 'message'], 'phase_error');
        if (typeof resp.phase_error.code !== 'string' || !ALLOWED_ERROR_CODES.has(resp.phase_error.code)) {
          throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Disallowed phase_error.code');
        }
        if (
          typeof resp.phase_error.message !== 'string' ||
          hasLoneSurrogate(resp.phase_error.message) ||
          Buffer.byteLength(resp.phase_error.message, 'utf8') === 0 ||
          Buffer.byteLength(resp.phase_error.message, 'utf8') > 512
        ) {
          throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid phase_error.message');
        }
      }
      return {
        ...resp,
        stdout,
        stderr,
      };
    }

    case 'cancel_job':
      assertAllowedKeys(
        resp,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'ok', 'job_id', 'state', 'cancelled'],
        'cancel_job response'
      );
      if (typeof resp.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(resp.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (typeof resp.state !== 'string' || !BROKER_STATES.has(resp.state)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid state');
      }
      if (typeof resp.cancelled !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'cancelled must be a boolean');
      }
      return { ...resp };

    case 'finish_job':
      assertAllowedKeys(
        resp,
        ['protocol_version', 'op', 'request_id', 'session_id', 'seq', 'ok', 'job_id', 'state', 'cleaned_up'],
        'finish_job response'
      );
      if (typeof resp.job_id !== 'string' || !BROKER_JOB_ID_REGEX.test(resp.job_id)) {
        throw new BrokerProtocolError('ERR_INVALID_IDENTIFIER', 'Invalid broker job_id');
      }
      if (typeof resp.state !== 'string' || !BROKER_STATES.has(resp.state)) {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'Invalid state');
      }
      if (typeof resp.cleaned_up !== 'boolean') {
        throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'cleaned_up must be a boolean');
      }
      return { ...resp };
  }
}

function encodeFrame(payload) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  if (payloadBuf.length === 0) {
    throw new BrokerProtocolError('ERR_ZERO_LENGTH_FRAME', 'IPC frame payload must not be empty');
  }
  if (payloadBuf.length > MAX_FRAME_PAYLOAD_BYTES) {
    throw new BrokerProtocolError(
      'ERR_OVERSIZED_FRAME',
      `IPC frame payload (${payloadBuf.length}) exceeds maximum of ${MAX_FRAME_PAYLOAD_BYTES} bytes`
    );
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadBuf.length);
  frame.writeUInt32BE(payloadBuf.length, 0);
  payloadBuf.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

class FrameParser {
  constructor() {
    this.headerBuf = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    this.headerBytes = 0;
    this.expectedLength = 0;
    this.payloadBuf = null;
    this.payloadBytes = 0;
    this.failed = false;
  }

  hasPartialFrame() {
    return this.headerBytes > 0 || this.payloadBuf !== null;
  }

  feed(chunk) {
    if (this.failed) {
      throw new BrokerProtocolError('ERR_PARSER_FAILED', 'Frame parser is in failed state');
    }
    const frames = [];
    let offset = 0;

    while (offset < chunk.length) {
      if (this.payloadBuf === null) {
        const needed = FRAME_HEADER_BYTES - this.headerBytes;
        const take = Math.min(needed, chunk.length - offset);
        chunk.copy(this.headerBuf, this.headerBytes, offset, offset + take);
        this.headerBytes += take;
        offset += take;

        if (this.headerBytes === FRAME_HEADER_BYTES) {
          const length = this.headerBuf.readUInt32BE(0);
          if (length === 0) {
            this.failed = true;
            this.headerBytes = 0;
            throw new BrokerProtocolError('ERR_ZERO_LENGTH_FRAME', 'Received zero-length IPC frame');
          }
          if (length > MAX_FRAME_PAYLOAD_BYTES) {
            this.failed = true;
            this.headerBytes = 0;
            throw new BrokerProtocolError(
              'ERR_OVERSIZED_FRAME',
              `Received oversized IPC frame length (${length} > ${MAX_FRAME_PAYLOAD_BYTES})`
            );
          }
          this.expectedLength = length;
          this.payloadBuf = Buffer.allocUnsafe(length);
          this.payloadBytes = 0;
        }
      } else {
        const needed = this.expectedLength - this.payloadBytes;
        const take = Math.min(needed, chunk.length - offset);
        chunk.copy(this.payloadBuf, this.payloadBytes, offset, offset + take);
        this.payloadBytes += take;
        offset += take;

        if (this.payloadBytes === this.expectedLength) {
          frames.push(this.payloadBuf);
          this.headerBytes = 0;
          this.expectedLength = 0;
          this.payloadBuf = null;
          this.payloadBytes = 0;
        }
      }
    }

    return frames;
  }
}

/**
 * Authenticated Broker Unix domain socket IPC client (Phase 11.1.7C.4).
 *
 * By default (`handshake !== false`), production clients obtain their session_id
 * from the broker via the bounded `hello` handshake (`channel: "execution"`), or
 * bind a `"control"` channel to an existing broker-issued `sessionId`.
 * `handshake: false` with explicit `sessionId` is preserved strictly for isolated
 * mock-socket unit tests.
 */
class BrokerClient {
  constructor(options = {}) {
    if (typeof options.socketPath !== 'string' || options.socketPath.length === 0 || options.socketPath.includes('\0')) {
      throw new BrokerClientError('ERR_INVALID_ARGUMENT', 'socketPath must be a non-empty string without NUL bytes');
    }
    this.socketPath = options.socketPath;
    this.channel = options.channel === undefined ? 'execution' : options.channel;
    if (this.channel !== 'execution' && this.channel !== 'control') {
      throw new BrokerClientError('ERR_INVALID_ARGUMENT', 'channel must be "execution" or "control"');
    }
    this.handshake = options.handshake !== false;

    if (!this.handshake) {
      if (typeof options.sessionId !== 'string' || !IDENTIFIER_REGEX.test(options.sessionId)) {
        throw new BrokerClientError(
          'ERR_INVALID_ARGUMENT',
          'Explicit test-only sessionId (1..64 ASCII chars) is required when handshake is disabled'
        );
      }
      this.sessionId = options.sessionId;
    } else if (this.channel === 'control') {
      if (typeof options.sessionId !== 'string' || !IDENTIFIER_REGEX.test(options.sessionId)) {
        throw new BrokerClientError(
          'ERR_INVALID_ARGUMENT',
          'Control channel handshake requires broker-issued sessionId (1..64 ASCII chars)'
        );
      }
      this.sessionId = options.sessionId;
    } else {
      if (options.sessionId !== undefined) {
        throw new BrokerClientError(
          'ERR_INVALID_ARGUMENT',
          'Execution channel must obtain session_id from broker handshake, not caller-supplied sessionId'
        );
      }
      this.sessionId = null;
    }

    this.handshakeTimeoutMs =
      Number.isInteger(options.handshakeTimeoutMs) && options.handshakeTimeoutMs > 0
        ? options.handshakeTimeoutMs
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.connectTimeoutMs =
      Number.isInteger(options.connectTimeoutMs) && options.connectTimeoutMs > 0
        ? options.connectTimeoutMs
        : DEFAULT_CONNECT_TIMEOUT_MS;
    this.responseTimeoutMs =
      Number.isInteger(options.responseTimeoutMs) && options.responseTimeoutMs > 0
        ? options.responseTimeoutMs
        : DEFAULT_RESPONSE_TIMEOUT_MS;
    this.incompleteFrameTimeoutMs =
      Number.isInteger(options.incompleteFrameTimeoutMs) && options.incompleteFrameTimeoutMs > 0
        ? options.incompleteFrameTimeoutMs
        : DEFAULT_INCOMPLETE_FRAME_TIMEOUT_MS;

    this.socket = null;
    this.connectionEpoch = 0;
    this.connectPromise = null;
    this.connected = false;
    this.closed = false;
    this.uncertainActiveJob = false;
    this.parser = new FrameParser();
    this.nextSeq = 1;
    this.pending = null;
    this.incompleteTimer = null;
  }

  async connect() {
    if (this.closed) {
      throw new BrokerClientError('ERR_CLIENT_CLOSED', 'BrokerClient has been closed');
    }
    if (this.uncertainActiveJob) {
      throw new BrokerClientError(
        'ERR_UNCERTAIN_ACTIVE_JOB',
        'Refusing to reconnect/resume after an uncertain mutating operation'
      );
    }
    if (this.connectPromise) {
      throw new BrokerClientError('ERR_CONNECT_IN_PROGRESS', 'Concurrent connect() call is already in progress');
    }
    if (this.connected && this.socket && !this.socket.destroyed) {
      return;
    }

    const epoch = this.connectionEpoch + 1;
    this.connectionEpoch = epoch;
    const prevSocket = this.socket;
    this.socket = null;
    this.connected = false;
    if (prevSocket && !prevSocket.destroyed) {
      prevSocket.destroy();
    }

    this.connectPromise = (async () => {
      const socket = await new Promise((resolve, reject) => {
        let settled = false;
        const sock = net.createConnection({ path: this.socketPath });
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          sock.destroy();
          reject(new BrokerTimeoutError('ERR_CONNECT_TIMEOUT', `Timed out connecting to broker after ${this.connectTimeoutMs}ms`));
        }, this.connectTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        const cleanup = () => {
          clearTimeout(timer);
          sock.off('connect', onConnect);
          sock.off('error', onError);
        };

        const onConnect = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.closed || this.connectionEpoch !== epoch) {
            sock.destroy();
            reject(new BrokerClientError('ERR_CLIENT_CLOSED', 'BrokerClient was closed or replaced during connect'));
            return;
          }
          this.#clearIncompleteTimer();
          this.parser = new FrameParser();
          this.socket = sock;
          this.#attachSocketListeners(sock, epoch);
          resolve(sock);
        };

        const onError = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          sock.destroy();
          reject(new BrokerClientError('ERR_CONNECT_FAILED', `Failed to connect to broker: ${err.message}`, { cause: err }));
        };

        sock.on('connect', onConnect);
        sock.on('error', onError);
      });

      if (this.handshake) {
        try {
          await this.#performHandshake(socket, epoch);
        } catch (err) {
          this.connected = false;
          if (this.channel === 'execution') {
            this.sessionId = null;
          }
          if (this.socket === socket) {
            this.socket = null;
          }
          if (socket && !socket.destroyed) {
            socket.destroy();
          }
          throw err;
        }
      }

      if (this.closed || this.connectionEpoch !== epoch || this.socket !== socket || socket.destroyed) {
        this.connected = false;
        if (socket && !socket.destroyed) {
          socket.destroy();
        }
        throw new BrokerClientError('ERR_CLIENT_CLOSED', 'BrokerClient was closed or replaced during connect');
      }
      this.connected = true;
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async #performHandshake(socket, epoch) {
    if (!socket || socket.destroyed || this.socket !== socket || this.connectionEpoch !== epoch) {
      throw new BrokerClientError('ERR_NOT_CONNECTED', 'Socket unavailable for broker handshake');
    }
    const helloReq =
      this.channel === 'execution'
        ? { protocol_version: PROTOCOL_VERSION, op: 'hello', channel: 'execution' }
        : { protocol_version: PROTOCOL_VERSION, op: 'hello', channel: 'control', session_id: this.sessionId };

    const frame = encodeFrame(JSON.stringify(helloReq));
    return new Promise((resolve, reject) => {
      const entry = {
        isHandshake: true,
        op: 'hello',
        channel: this.channel,
        expectedSessionId: this.sessionId,
        mutating: false,
        written: false,
        requestedMaxOutputBytes: null,
        resolve: (validated) => {
          this.sessionId = validated.session_id;
          resolve(validated);
        },
        reject: (err) => {
          this.connected = false;
          if (this.channel === 'execution') {
            this.sessionId = null;
          }
          if (this.socket === socket) {
            this.socket = null;
          }
          if (socket && !socket.destroyed) {
            socket.destroy();
          }
          reject(err);
        },
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (this.pending === entry) {
          this.pending = null;
        }
        entry.reject(new BrokerTimeoutError('ERR_HANDSHAKE_TIMEOUT', `Broker handshake timed out after ${this.handshakeTimeoutMs}ms`));
      }, this.handshakeTimeoutMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();

      this.pending = entry;
      entry.written = true;
      socket.write(frame, (writeErr) => {
        if (writeErr && this.pending === entry) {
          this.pending = null;
          clearTimeout(entry.timer);
          entry.reject(new BrokerClientError('ERR_WRITE_FAILED', `Failed writing handshake: ${writeErr.message}`, { cause: writeErr }));
        }
      });
    });
  }

  #clearIncompleteTimer() {
    if (this.incompleteTimer) {
      clearTimeout(this.incompleteTimer);
      this.incompleteTimer = null;
    }
  }

  #armIncompleteTimer(socket, epoch) {
    if (this.incompleteTimer || !this.parser.hasPartialFrame()) {
      return;
    }
    this.incompleteTimer = setTimeout(() => {
      this.incompleteTimer = null;
      if (this.socket !== socket || this.connectionEpoch !== epoch) {
        return;
      }
      if (this.parser.hasPartialFrame()) {
        const err = new BrokerTimeoutError(
          'ERR_INCOMPLETE_FRAME_TIMEOUT',
          `Incomplete response frame timed out after ${this.incompleteFrameTimeoutMs}ms`
        );
        this.#failPending(err);
        socket.destroy();
      }
    }, this.incompleteFrameTimeoutMs);
    if (typeof this.incompleteTimer.unref === 'function') {
      this.incompleteTimer.unref();
    }
  }

  #attachSocketListeners(socket, epoch) {
    const isCurrentSocket = () => this.socket === socket && this.connectionEpoch === epoch;

    socket.on('data', (chunk) => {
      if (!isCurrentSocket()) return;
      let frames;
      try {
        frames = this.parser.feed(chunk);
      } catch (err) {
        if (!isCurrentSocket()) return;
        this.#clearIncompleteTimer();
        this.#failPending(err);
        socket.destroy();
        return;
      }

      if (!isCurrentSocket()) return;
      if (this.parser.hasPartialFrame()) {
        this.#armIncompleteTimer(socket, epoch);
      } else {
        this.#clearIncompleteTimer();
      }

      for (const frameBuf of frames) {
        if (!isCurrentSocket()) return;
        this.#handleIncomingFrame(frameBuf, socket, epoch);
      }
    });

    socket.on('end', () => {
      if (!isCurrentSocket()) return;
      this.#clearIncompleteTimer();
      if (this.parser.hasPartialFrame()) {
        this.#failPending(new BrokerProtocolError('ERR_TRUNCATED_FRAME', 'Broker closed connection mid-frame'));
      } else {
        this.#failPending(new BrokerClientError('ERR_CONNECTION_EOF', 'Broker closed connection before responding'));
      }
    });

    socket.on('error', (err) => {
      if (!isCurrentSocket()) return;
      this.#clearIncompleteTimer();
      this.#failPending(new BrokerClientError('ERR_SOCKET_ERROR', `Socket error: ${err.message}`, { cause: err }));
    });

    socket.on('close', () => {
      if (!isCurrentSocket()) return;
      this.#clearIncompleteTimer();
      this.connected = false;
      this.socket = null;
      this.#failPending(new BrokerClientError('ERR_CONNECTION_CLOSED', 'Broker connection closed'));
    });
  }

  #handleIncomingFrame(frameBuf, socket, epoch) {
    if (this.socket !== socket || this.connectionEpoch !== epoch) {
      return;
    }
    const active = this.pending;
    if (!active) {
      this.#destroyWithProtocolError(
        new BrokerProtocolError('ERR_UNSOLICITED_FRAME', 'Received unsolicited frame with no pending request')
      );
      return;
    }

    let parsedObj;
    let validated;
    try {
      if (active.isHandshake) {
        if (frameBuf.length > MAX_HANDSHAKE_PAYLOAD_BYTES) {
          throw new BrokerProtocolError('ERR_OVERSIZED_FRAME', 'Handshake response exceeds 1024-byte cap');
        }
        parsedObj = parseStrictJsonObject(frameBuf);
        const keys = Object.keys(parsedObj);
        if (
          keys.length !== 5 ||
          parsedObj.protocol_version !== PROTOCOL_VERSION ||
          parsedObj.op !== 'hello' ||
          parsedObj.channel !== active.channel ||
          parsedObj.ok !== true ||
          typeof parsedObj.session_id !== 'string' ||
          !IDENTIFIER_REGEX.test(parsedObj.session_id)
        ) {
          throw new BrokerProtocolError('ERR_INVALID_HANDSHAKE_RESPONSE', 'Malformed or invalid broker hello response');
        }
        if (active.channel === 'control' && parsedObj.session_id !== active.expectedSessionId) {
          throw new BrokerProtocolError('ERR_SESSION_MISMATCH', 'Control handshake session_id mismatch');
        }
        validated = parsedObj;
      } else {
        parsedObj = parseStrictJsonObject(frameBuf);
        validated = validateAndNormalizeResponse(parsedObj, {
          requestedMaxOutputBytes: active.requestedMaxOutputBytes,
        });

        if (
          validated.request_id !== active.requestId ||
          validated.session_id !== active.sessionId ||
          validated.seq !== active.seq ||
          validated.op !== active.op
        ) {
          throw new BrokerProtocolError(
            'ERR_CORRELATION_MISMATCH',
            'Response correlation fields do not match pending request'
          );
        }

        if (validated.ok) {
          if (validated.op === 'begin_job') {
            const expectedCompile = COMPILED_LANGUAGES.has(active.language);
            if (validated.requires_compile !== expectedCompile) {
              throw new BrokerProtocolError(
                'ERR_CORRELATION_MISMATCH',
                'begin_job response requires_compile does not match requested language'
              );
            }
          } else if (validated.op === 'run_phase') {
            if (
              validated.job_id !== active.jobId ||
              validated.phase !== active.phase ||
              (active.phase === 'execute' && validated.phase_index !== active.phaseIndex)
            ) {
              throw new BrokerProtocolError(
                'ERR_CORRELATION_MISMATCH',
                'run_phase response job_id, phase, or phase_index does not match request'
              );
            }
          } else if (validated.op === 'cancel_job' || validated.op === 'finish_job') {
            if (validated.job_id !== active.jobId) {
              throw new BrokerProtocolError(
                'ERR_CORRELATION_MISMATCH',
                'Response job_id does not match request'
              );
            }
          }
        }
      }
    } catch (err) {
      this.#failPending(err);
      if (this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
      return;
    }

    clearTimeout(active.timer);
    this.pending = null;
    active.resolve(validated);
  }

  #destroyWithProtocolError(err) {
    this.#failPending(err);
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  #failPending(err) {
    const active = this.pending;
    if (!active) {
      return;
    }
    this.pending = null;
    clearTimeout(active.timer);

    if (active.mutating && active.written) {
      this.uncertainActiveJob = true;
      active.reject(
        new BrokerUncertainCompletionError(
          `Completion of mutating operation "${active.op}" is uncertain: ${err.message}`,
          {
            op: active.op,
            requestId: active.requestId,
            sessionId: active.sessionId,
            seq: active.seq,
            cause: err,
          }
        )
      );
      return;
    }

    active.reject(err);
  }

  async sendRequest(reqOverrides, options = {}) {
    if (this.closed) {
      throw new BrokerClientError('ERR_CLIENT_CLOSED', 'BrokerClient has been closed');
    }
    if (this.uncertainActiveJob && reqOverrides?.op !== 'get_status' && reqOverrides?.op !== 'cancel_job') {
      throw new BrokerClientError(
        'ERR_UNCERTAIN_ACTIVE_JOB',
        'Cannot issue mutating job operations after an uncertain mutating request'
      );
    }
    if (this.connectPromise || !this.connected || !this.socket || this.socket.destroyed) {
      throw new BrokerClientError('ERR_NOT_CONNECTED', 'BrokerClient is not connected');
    }
    if (this.pending) {
      throw new BrokerClientError('ERR_REQUEST_IN_FLIGHT', 'Another request is already pending on this channel');
    }

    const seq = options.seq !== undefined ? options.seq : this.nextSeq;
    const req = {
      protocol_version: PROTOCOL_VERSION,
      request_id: options.requestId || `req-${crypto.randomUUID()}`,
      session_id: this.sessionId,
      seq,
      ...reqOverrides,
    };

    validateRequest(req);
    if (options.seq === undefined) {
      this.nextSeq += 1;
    } else if (seq >= this.nextSeq) {
      this.nextSeq = seq + 1;
    }

    const frame = encodeFrame(JSON.stringify(req));
    const responseTimeoutMs =
      Number.isInteger(options.responseTimeoutMs) && options.responseTimeoutMs > 0
        ? options.responseTimeoutMs
        : this.responseTimeoutMs;
    const mutating = MUTATING_OP_SET.has(req.op);
    const requestedMaxOutputBytes =
      req.op === 'run_phase' ? (req.max_output_bytes ?? MAX_OUTPUT_DECODED_BYTES) : null;
    const sock = this.socket;

    return new Promise((resolve, reject) => {
      const pendingEntry = {
        op: req.op,
        requestId: req.request_id,
        sessionId: req.session_id,
        seq: req.seq,
        language: req.language ?? null,
        jobId: req.job_id ?? null,
        phase: req.phase ?? null,
        phaseIndex: req.phase_index ?? null,
        mutating,
        written: false,
        requestedMaxOutputBytes,
        resolve,
        reject,
        timer: null,
      };

      pendingEntry.timer = setTimeout(() => {
        const timeoutErr = new BrokerTimeoutError(
          'ERR_RESPONSE_TIMEOUT',
          `Timed out waiting ${responseTimeoutMs}ms for broker response to "${req.op}"`
        );
        this.#failPending(timeoutErr);
        if (sock && !sock.destroyed) {
          sock.destroy();
        }
      }, responseTimeoutMs);
      if (typeof pendingEntry.timer.unref === 'function') {
        pendingEntry.timer.unref();
      }

      this.pending = pendingEntry;
      pendingEntry.written = true;
      sock.write(frame, (writeErr) => {
        if (writeErr && this.pending === pendingEntry) {
          this.#failPending(
            new BrokerClientError('ERR_WRITE_FAILED', `Failed writing frame: ${writeErr.message}`, {
              cause: writeErr,
            })
          );
          if (sock && !sock.destroyed) {
            sock.destroy();
          }
        }
      });
    });
  }

  async getStatus({ queryRequestId, responseTimeoutMs } = {}) {
    const req = { op: 'get_status' };
    if (queryRequestId !== undefined) {
      req.query_request_id = queryRequestId;
    }
    return this.sendRequest(req, { responseTimeoutMs });
  }

  async beginJob(params = {}) {
    if (!isPlainObject(params)) {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'beginJob options must be a plain object');
    }
    if (Object.prototype.hasOwnProperty.call(params, 'jobId') || Object.prototype.hasOwnProperty.call(params, 'job_id')) {
      throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', 'job_id is broker-owned and forbidden in begin_job');
    }
    const { language, sourceCode, limits, responseTimeoutMs } = params;
    if (typeof sourceCode !== 'string') {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'sourceCode must be a string');
    }
    const req = {
      op: 'begin_job',
      language,
      source_base64: encodeBase64(sourceCode),
    };
    if (limits !== undefined) {
      req.limits = validateAndNormalizeLimits(limits);
    }
    return this.sendRequest(req, { responseTimeoutMs });
  }

  async runPhase(params = {}) {
    if (!isPlainObject(params)) {
      throw new BrokerProtocolError('ERR_INVALID_FIELD_TYPE', 'runPhase options must be a plain object');
    }
    if (Object.prototype.hasOwnProperty.call(params, 'limits')) {
      throw new BrokerProtocolError('ERR_UNKNOWN_FIELD', 'limits are not permitted in run_phase');
    }
    const { jobId, phase, phaseIndex, stdin, maxOutputBytes, responseTimeoutMs } = params;
    const req = {
      op: 'run_phase',
      job_id: jobId,
      phase,
    };
    if (phaseIndex !== undefined) {
      req.phase_index = phaseIndex;
    }
    if (stdin !== undefined) {
      req.stdin_base64 = encodeBase64(stdin);
    }
    if (maxOutputBytes !== undefined) {
      req.max_output_bytes = maxOutputBytes;
    }
    return this.sendRequest(req, { responseTimeoutMs });
  }

  async cancelJob({ jobId, reason, responseTimeoutMs }) {
    const req = {
      op: 'cancel_job',
      job_id: jobId,
    };
    if (reason !== undefined) {
      req.reason = reason;
    }
    return this.sendRequest(req, { responseTimeoutMs });
  }

  async finishJob({ jobId, responseTimeoutMs }) {
    return this.sendRequest(
      {
        op: 'finish_job',
        job_id: jobId,
      },
      { responseTimeoutMs }
    );
  }

  async close() {
    this.closed = true;
    this.connectionEpoch += 1;
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    this.#clearIncompleteTimer();
    if (this.pending) {
      this.#failPending(new BrokerClientError('ERR_CLIENT_CLOSED', 'BrokerClient closed with pending request'));
    }
    if (sock && !sock.destroyed) {
      await new Promise((resolve) => {
        const onClose = () => resolve();
        sock.once('close', onClose);
        sock.end();
        setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
          resolve();
        }, 200).unref();
      });
    }
  }
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_FRAME_PAYLOAD_BYTES,
  MAX_SOURCE_DECODED_BYTES,
  MAX_STDIN_DECODED_BYTES,
  MAX_OUTPUT_DECODED_BYTES,
  MAX_DEADLINE_OVERRIDE_MS,
  MAX_MEMORY_OVERRIDE_BYTES,
  MAX_JSON_NESTING_DEPTH,
  MAX_JSON_KEY_BYTES,
  MAX_JSON_NODES_PER_FRAME,
  PERMITTED_OPS,
  BROKER_JOB_ID_REGEX,
  ALLOWED_SIGNAL_NAMES,
  ALLOWED_ERROR_CODES,
  BrokerClientError,
  BrokerProtocolError,
  BrokerTimeoutError,
  BrokerUncertainCompletionError,
  encodeFrame,
  FrameParser,
  encodeBase64,
  decodeBase64Strict,
  parseStrictJsonObject,
  validateRequest,
  validateAndNormalizeResponse,
  BrokerClient,
};
