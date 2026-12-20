const test = require('node:test');
const assert = require('node:assert/strict');
const {
  API_LIMITS,
  RequestValidationError,
  parseAndClampLimits,
  validateRunRequest,
  validateEvaluateRequest,
} = require('../src/validation');

test('validateRunRequest accepts valid requests including empty stdin and clamps resource limits', () => {
  const valid = validateRunRequest({
    language: 'c',
    source_code: 'int main(){return 0;}',
    stdin: '',
    limits: { timeout_ms: 9000, memory_limit_kb: 524288 },
  });
  assert.equal(valid.language, 'c');
  assert.equal(valid.stdin, '');
  // C server ceilings: 5000 ms, 134217728 bytes (128 MiB) -> never escalated
  assert.equal(valid.limitsOverride.deadlineMs, 5000);
  assert.equal(valid.limitsOverride.memoryBytes, 134217728);

  const reduced = parseAndClampLimits('c', { timeout_ms: 1500, memory_limit_kb: 65536 });
  assert.equal(reduced.deadlineMs, 1500);
  assert.equal(reduced.memoryBytes, 65536 * 1024);
});

test('validateRunRequest rejects invalid inputs and oversized payloads', () => {
  assert.throws(
    () => validateRunRequest({ language: 'ruby', source_code: 'puts 1' }),
    (e) => e instanceof RequestValidationError && e.statusCode === 400
  );
  assert.throws(
    () => validateRunRequest({ language: 'python', source_code: '   \n' }),
    (e) => e instanceof RequestValidationError && e.statusCode === 400
  );
  assert.throws(
    () => validateRunRequest({ language: 'python', source_code: 'print(1)', limits: { timeout_ms: 10001 } }),
    (e) => e instanceof RequestValidationError && e.statusCode === 400
  );
  assert.throws(
    () => validateRunRequest({ language: 'python', source_code: 'a'.repeat(API_LIMITS.MAX_SOURCE_CODE_BYTES + 1) }),
    (e) => e instanceof RequestValidationError && e.statusCode === 413
  );
  assert.throws(
    () => validateRunRequest({ language: 'python', source_code: 'print(1)', stdin: 'x'.repeat(API_LIMITS.MAX_SINGLE_INPUT_BYTES + 1) }),
    (e) => e instanceof RequestValidationError && e.statusCode === 413
  );
});

test('validateEvaluateRequest enforces test case rules, empty allowed, duplicates, and combined limits', () => {
  const ok = validateEvaluateRequest({
    job_id: '../../malicious/path',
    language: 'python',
    source_code: 'print()',
    test_cases: [{ id: 'tc-1', input: '', expected_output: '' }],
  });
  assert.equal(ok.test_cases.length, 1);
  assert.equal(ok.clientJobId, '../../malicious/path');

  assert.throws(
    () => validateEvaluateRequest({ language: 'python', source_code: 'print(1)', test_cases: [] }),
    (e) => e instanceof RequestValidationError && e.statusCode === 400
  );
  assert.throws(
    () => validateEvaluateRequest({
      language: 'python',
      source_code: 'print(1)',
      test_cases: [
        { id: 'dup', input: '', expected_output: '' },
        { id: 'dup', input: '', expected_output: '' },
      ],
    }),
    (e) => e instanceof RequestValidationError && e.statusCode === 400
  );

  const tooMany = Array.from({ length: 101 }, (_, i) => ({
    id: `t-${i}`,
    input: '',
    expected_output: '',
  }));
  assert.throws(
    () => validateEvaluateRequest({ language: 'python', source_code: 'print(1)', test_cases: tooMany }),
    (e) => e instanceof RequestValidationError && e.statusCode === 413
  );

  const combinedLarge = Array.from({ length: 6 }, (_, i) => ({
    id: `big-${i}`,
    input: 'a'.repeat(1024 * 1024),
    expected_output: 'b'.repeat(1024 * 1024),
  }));
  assert.throws(
    () => validateEvaluateRequest({ language: 'python', source_code: 'print(1)', test_cases: combinedLarge }),
    (e) => e instanceof RequestValidationError && e.statusCode === 413
  );
});

test('parseAndClampLimits clamps public Java requests to 288 MiB under azure-small while retaining lower Python limits', () => {
  const javaClamped = parseAndClampLimits(
    'java',
    { memory_limit_kb: 524288 },
    { resourceProfile: 'azure-small' }
  );
  assert.equal(javaClamped.memoryBytes, 301989888);

  const pythonLower = parseAndClampLimits(
    'python',
    { memory_limit_kb: 65536 },
    { resourceProfile: 'azure-small' }
  );
  assert.equal(pythonLower.memoryBytes, 67108864);

  const javaStandard = parseAndClampLimits(
    'java',
    { memory_limit_kb: 524288 },
    { resourceProfile: 'standard' }
  );
  assert.equal(javaStandard.memoryBytes, 536870912);
});
