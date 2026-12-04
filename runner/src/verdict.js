const { RESULT_STATUS } = require('./executionEngine');

const VERDICT = Object.freeze({
  ACCEPTED: 'Accepted',
  WRONG_ANSWER: 'WrongAnswer',
  COMPILE_ERROR: RESULT_STATUS.COMPILE_ERROR,
  COMPILATION_TIMEOUT: RESULT_STATUS.COMPILATION_TIMEOUT,
  COMPILATION_RESOURCE_LIMIT_EXCEEDED:
    RESULT_STATUS.COMPILATION_RESOURCE_LIMIT_EXCEEDED,
  TIME_LIMIT_EXCEEDED: RESULT_STATUS.TIME_LIMIT_EXCEEDED,
  MEMORY_LIMIT_EXCEEDED: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED,
  OUTPUT_LIMIT_EXCEEDED: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED,
  RUNTIME_ERROR: RESULT_STATUS.RUNTIME_ERROR,
  INTERNAL_ERROR: RESULT_STATUS.INTERNAL_ERROR,
});

/**
 * Normalizes line endings (CRLF/CR -> LF), trims trailing whitespace from each line,
 * and removes trailing empty lines while preserving leading and internal whitespace.
 */
function normalizeOutput(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''));

  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  return lines.join('\n');
}

function bytesToMemoryKb(memoryPeakBytes) {
  if (typeof memoryPeakBytes !== 'number' || !Number.isFinite(memoryPeakBytes) || memoryPeakBytes < 0) {
    return null;
  }
  return Math.ceil(memoryPeakBytes / 1024);
}

function evaluateExecutionResults(jobResult, testCases) {
  if (jobResult.status === RESULT_STATUS.INTERNAL_ERROR) {
    return {
      verdict: VERDICT.INTERNAL_ERROR,
      compile: jobResult.compile
        ? {
            status: jobResult.compile.status,
            compile_error: jobResult.compile.stderr || jobResult.compile.stdout || null,
            execution_time_ms: jobResult.compile.durationMs,
            memory_kb: bytesToMemoryKb(jobResult.compile.memoryPeakBytes),
          }
        : null,
      results: [],
      summary: { total: testCases.length, passed: 0 },
    };
  }

  if (jobResult.compile && jobResult.compile.status !== RESULT_STATUS.SUCCESS) {
    const compileDiag =
      jobResult.compile.stderr ||
      jobResult.compile.stdout ||
      jobResult.compile.error?.message ||
      'Compilation failed';
    return {
      verdict: jobResult.compile.status,
      compile: {
        status: jobResult.compile.status,
        compile_error: compileDiag,
        execution_time_ms: jobResult.compile.durationMs,
        memory_kb: bytesToMemoryKb(jobResult.compile.memoryPeakBytes),
      },
      results: [],
      summary: { total: testCases.length, passed: 0 },
    };
  }

  const compileInfo = jobResult.compile
    ? {
        status: jobResult.compile.status,
        compile_error: null,
        execution_time_ms: jobResult.compile.durationMs,
        memory_kb: bytesToMemoryKb(jobResult.compile.memoryPeakBytes),
      }
    : null;

  const results = [];
  let passedCount = 0;

  for (let i = 0; i < testCases.length; i += 1) {
    const tc = testCases[i];
    const exec = jobResult.executions[i];
    if (!exec) {
      results.push({
        id: tc.id,
        status: VERDICT.INTERNAL_ERROR,
        passed: false,
        stdout: '',
        stderr: '',
        execution_time_ms: 0,
        memory_kb: null,
      });
      continue;
    }

    let status = exec.status;
    let passed = false;
    if (exec.status === RESULT_STATUS.SUCCESS) {
      const actualNorm = normalizeOutput(exec.stdout);
      const expectedNorm = normalizeOutput(tc.expected_output);
      if (actualNorm === expectedNorm) {
        status = VERDICT.ACCEPTED;
        passed = true;
        passedCount += 1;
      } else {
        status = VERDICT.WRONG_ANSWER;
      }
    }

    results.push({
      id: tc.id,
      status,
      passed,
      stdout: exec.stdout,
      stderr: exec.stderr,
      execution_time_ms: exec.durationMs,
      memory_kb: bytesToMemoryKb(exec.memoryPeakBytes),
    });
  }

  const internalErr = results.find((r) => r.status === VERDICT.INTERNAL_ERROR);
  const firstFailure = results.find((r) => !r.passed);
  let verdict;
  if (internalErr) {
    verdict = VERDICT.INTERNAL_ERROR;
  } else if (results.length > 0 && passedCount === results.length) {
    verdict = VERDICT.ACCEPTED;
  } else if (firstFailure) {
    verdict = firstFailure.status;
  } else {
    verdict = VERDICT.INTERNAL_ERROR;
  }

  return {
    verdict,
    compile: compileInfo,
    results,
    summary: {
      total: testCases.length,
      passed: passedCount,
    },
  };
}

module.exports = {
  VERDICT,
  normalizeOutput,
  bytesToMemoryKb,
  evaluateExecutionResults,
};
