const { RESULT_STATUS } = require('./executionEngine');
const { normalizeOutput, truncateUtf8Bytes } = require('./output');

const MAX_DIAGNOSTIC_FIELD_BYTES = 8 * 1024; // 8 KiB
const MAX_EVAL_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB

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

function bytesToMemoryKb(memoryPeakBytes) {
  if (typeof memoryPeakBytes !== 'number' || !Number.isFinite(memoryPeakBytes) || memoryPeakBytes < 0) {
    return null;
  }
  return Math.ceil(memoryPeakBytes / 1024);
}

function evaluateExecutionResults(jobResult, testCases, options = {}) {
  const maxDiagnosticBytes =
    Number.isInteger(options.maxDiagnosticBytes) && options.maxDiagnosticBytes > 0
      ? options.maxDiagnosticBytes
      : MAX_DIAGNOSTIC_FIELD_BYTES;
  const maxResponseBytes =
    Number.isInteger(options.maxResponseBytes) && options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : MAX_EVAL_RESPONSE_BYTES;

  if (jobResult.status === RESULT_STATUS.INTERNAL_ERROR || jobResult.cleanupFailed) {
    const rawCompileDiag = jobResult.compile
      ? jobResult.compile.stderr || jobResult.compile.stdout || null
      : null;
    return {
      verdict: VERDICT.INTERNAL_ERROR,
      compile: jobResult.compile
        ? {
            status: jobResult.compile.status,
            compile_error: rawCompileDiag
              ? truncateUtf8Bytes(rawCompileDiag, maxDiagnosticBytes)
              : null,
            execution_time_ms: jobResult.compile.durationMs,
            memory_kb: bytesToMemoryKb(jobResult.compile.memoryPeakBytes),
          }
        : null,
      results: [],
      summary: { total: testCases.length, passed: 0 },
    };
  }

  if (jobResult.compile && jobResult.compile.status !== RESULT_STATUS.SUCCESS) {
    const compileDiag = truncateUtf8Bytes(
      jobResult.compile.stderr ||
        jobResult.compile.stdout ||
        jobResult.compile.error?.message ||
        'Compilation failed',
      maxDiagnosticBytes
    );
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

  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      job_id: 'job-' + '0'.repeat(64),
      verdict: VERDICT.COMPILATION_RESOURCE_LIMIT_EXCEEDED,
      compile: compileInfo,
      results: [],
      summary: { total: testCases.length, passed: testCases.length },
    }),
    'utf8'
  );
  let remainingBytes = maxResponseBytes - envelopeBytes - 1024;
  if (remainingBytes < 0) {
    return {
      verdict: VERDICT.INTERNAL_ERROR,
      compile: compileInfo,
      results: [],
      summary: { total: testCases.length, passed: 0 },
    };
  }

  const results = [];
  let passedCount = 0;

  for (let i = 0; i < testCases.length; i += 1) {
    const tc = testCases[i];
    const exec = jobResult.executions[i];
    if (!exec) {
      const missingEntry = {
        id: tc.id,
        status: VERDICT.INTERNAL_ERROR,
        passed: false,
        stderr: '',
        execution_time_ms: 0,
        memory_kb: null,
      };
      const entryCost = Buffer.byteLength(JSON.stringify(missingEntry), 'utf8') + 1;
      if (entryCost > remainingBytes) {
        return {
          verdict: VERDICT.INTERNAL_ERROR,
          compile: compileInfo,
          results: [],
          summary: { total: testCases.length, passed: 0 },
        };
      }
      remainingBytes -= entryCost;
      results.push(missingEntry);
      continue;
    }

    let status = exec.status;
    let passed = false;
    if (exec.precomputedStatus === VERDICT.ACCEPTED || exec.precomputedStatus === VERDICT.WRONG_ANSWER) {
      status = exec.precomputedStatus;
      passed = status === VERDICT.ACCEPTED;
      if (passed) passedCount += 1;
    } else if (exec.status === RESULT_STATUS.SUCCESS) {
      // Lossless comparison before discarding stdout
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

    const baseEntry = {
      id: tc.id,
      status,
      passed,
      stderr: '',
      execution_time_ms: exec.durationMs,
      memory_kb: bytesToMemoryKb(exec.memoryPeakBytes),
    };
    const baseCost = Buffer.byteLength(JSON.stringify(baseEntry), 'utf8') + 1;
    if (baseCost > remainingBytes) {
      return {
        verdict: VERDICT.INTERNAL_ERROR,
        compile: compileInfo,
        results: [],
        summary: { total: testCases.length, passed: 0 },
      };
    }

    let safeStderr = '';
    if (tc.is_sample && typeof exec.stderr === 'string' && exec.stderr.length > 0) {
      // Leave room for trailing hidden cases' base entries (~160 bytes each) + JSON escaping factor
      const remainingCasesReserve = (testCases.length - i - 1) * 200;
      const availableForStderr = Math.max(
        0,
        Math.floor((remainingBytes - baseCost - remainingCasesReserve) / 2)
      );
      const stderrCap = Math.min(maxDiagnosticBytes, availableForStderr);
      if (stderrCap > 0) {
        safeStderr = truncateUtf8Bytes(exec.stderr, stderrCap);
      }
    }

    const finalEntry = { ...baseEntry, stderr: safeStderr };
    const finalCost = Buffer.byteLength(JSON.stringify(finalEntry), 'utf8') + 1;
    if (finalCost > remainingBytes) {
      finalEntry.stderr = '';
      remainingBytes -= baseCost;
    } else {
      remainingBytes -= finalCost;
    }

    results.push(finalEntry);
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
  MAX_DIAGNOSTIC_FIELD_BYTES,
  MAX_EVAL_RESPONSE_BYTES,
  normalizeOutput,
  truncateUtf8Bytes,
  bytesToMemoryKb,
  evaluateExecutionResults,
};
