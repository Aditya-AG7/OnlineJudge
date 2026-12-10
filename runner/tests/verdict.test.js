const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VERDICT,
  normalizeOutput,
  evaluateExecutionResults,
} = require('../src/verdict');
const { RESULT_STATUS } = require('../src/executionEngine');

test('normalizeOutput normalizes CRLF, trims line trailing whitespace and trailing blank lines, preserves internal whitespace', () => {
  assert.equal(normalizeOutput('5  \r\n\r\n'), '5');
  assert.equal(normalizeOutput('  a   b  \t \n\n\n'), '  a   b');
  assert.equal(normalizeOutput('line1\r\n\r\nline2  \r\n\n'), 'line1\n\nline2');
  assert.equal(normalizeOutput('\r\n\n'), '');
  assert.notEqual(normalizeOutput('a  b'), normalizeOutput('a b'));
});

test('evaluateExecutionResults returns Accepted only when all test cases pass and handles compile/runtime/wrong verdicts', () => {
  const testCases = [
    { id: 't1', input: '1', expected_output: 'ok\n' },
    { id: 't2', input: '2', expected_output: 'done  \r\n\n' },
  ];

  const accepted = evaluateExecutionResults(
    {
      status: RESULT_STATUS.SUCCESS,
      compile: { status: RESULT_STATUS.SUCCESS, durationMs: 25, memoryPeakBytes: 4096, stderr: '', stdout: '' },
      executions: [
        { status: RESULT_STATUS.SUCCESS, stdout: 'ok  \r\n', stderr: '', durationMs: 5, memoryPeakBytes: 2048 },
        { status: RESULT_STATUS.SUCCESS, stdout: 'done\n\n', stderr: '', durationMs: 6, memoryPeakBytes: 2048 },
      ],
    },
    testCases
  );
  assert.equal(accepted.verdict, VERDICT.ACCEPTED);
  assert.deepEqual(accepted.summary, { total: 2, passed: 2 });
  assert.equal(accepted.results[0].status, VERDICT.ACCEPTED);
  assert.equal(accepted.results[1].status, VERDICT.ACCEPTED);

  const wrongAnswer = evaluateExecutionResults(
    {
      status: RESULT_STATUS.SUCCESS,
      compile: null,
      executions: [
        { status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: '', durationMs: 5, memoryPeakBytes: 1024 },
        { status: RESULT_STATUS.SUCCESS, stdout: 'nope', stderr: '', durationMs: 5, memoryPeakBytes: 1024 },
      ],
    },
    testCases
  );
  assert.equal(wrongAnswer.verdict, VERDICT.WRONG_ANSWER);
  assert.deepEqual(wrongAnswer.summary, { total: 2, passed: 1 });
  assert.equal(wrongAnswer.results[0].passed, true);
  assert.equal(wrongAnswer.results[1].passed, false);

  const compileErr = evaluateExecutionResults(
    {
      status: RESULT_STATUS.COMPILE_ERROR,
      compile: { status: RESULT_STATUS.COMPILE_ERROR, stdout: '', stderr: 'syntax err', durationMs: 12, memoryPeakBytes: 1024 },
      executions: [],
    },
    testCases
  );
  assert.equal(compileErr.verdict, VERDICT.COMPILE_ERROR);
  assert.equal(compileErr.compile.compile_error, 'syntax err');
  assert.equal(compileErr.results.length, 0);

  const internalErr = evaluateExecutionResults(
    {
      status: RESULT_STATUS.INTERNAL_ERROR,
      compile: null,
      executions: [],
    },
    testCases
  );
  assert.equal(internalErr.verdict, VERDICT.INTERNAL_ERROR);
});

test('evaluateExecutionResults bounds diagnostics to 8 KiB, strips hidden stderr, omits stdout, and caps total response', () => {
  const cases = [
    { id: 's1', input: '1', expected_output: 'ok', is_sample: true },
    { id: 'h1', input: '2', expected_output: 'ok', is_sample: false },
  ];

  // Multibyte UTF-8 stderr (~3 bytes per char * 5000 = 15 KB)
  const multibyteStderr = 'अ'.repeat(5000);
  const evalOut = evaluateExecutionResults(
    {
      status: RESULT_STATUS.COMPILE_ERROR,
      compile: {
        status: RESULT_STATUS.COMPILE_ERROR,
        stderr: multibyteStderr,
        stdout: '',
        durationMs: 10,
        memoryPeakBytes: 1024,
      },
      executions: [],
    },
    cases
  );
  assert.equal(evalOut.verdict, VERDICT.COMPILE_ERROR);
  assert.ok(Buffer.byteLength(evalOut.compile.compile_error, 'utf8') <= 8 * 1024);
  assert.ok(!evalOut.compile.compile_error.includes('\uFFFD'));

  // Sample vs hidden stdout/stderr stripping + overall byte budget cap
  const bounded = evaluateExecutionResults(
    {
      status: RESULT_STATUS.RUNTIME_ERROR,
      compile: null,
      executions: [
        { status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: 'sample-warn', durationMs: 2, memoryPeakBytes: 1024 },
        { status: RESULT_STATUS.RUNTIME_ERROR, stdout: 'secret-stdout', stderr: 'secret-stderr', durationMs: 2, memoryPeakBytes: 1024 },
      ],
    },
    cases
  );
  assert.equal(bounded.results[0].stdout, undefined);
  assert.equal(bounded.results[0].stderr, 'sample-warn');
  assert.equal(bounded.results[1].stdout, undefined);
  assert.equal(bounded.results[1].stderr, '');

  // Tight maxResponseBytes dynamically bounds sample stderr within serialized budget
  const tinyCap = evaluateExecutionResults(
    {
      status: RESULT_STATUS.SUCCESS,
      compile: null,
      executions: [
        { status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: 'X'.repeat(8000), durationMs: 2, memoryPeakBytes: 1024 },
        { status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: '', durationMs: 2, memoryPeakBytes: 1024 },
      ],
    },
    cases,
    { maxResponseBytes: 2500 }
  );
  assert.ok(Buffer.byteLength(JSON.stringify(tinyCap), 'utf8') <= 2500);
});
