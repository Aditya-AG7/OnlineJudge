import { validateRunRequestPayload, validateExecutionSource } from '../config/runtimeConfig.js';

export function buildNotExecutedCaseResult(tc) {
  return {
    id: tc.id,
    name: tc.name,
    isSample: tc.isSample,
    isCustom: tc.isCustom,
    input: tc.input || '',
    expectedOutput: tc.output || '',
    actualOutput: '',
    stderr: '',
    verdict: 'NotExecuted',
    error: '',
    execution_time_ms: null,
    memory_kb: null,
  };
}

export function mapSingleRunCaseResult(tc, res) {
  let verdict = 'Failed';
  let actualOutput = res?.output || '';
  const errorInfo = res?.error || '';
  const status = res?.status || 'RuntimeError';

  if (status === 'TimeLimitExceeded') {
    verdict = 'TimeLimitExceeded';
    actualOutput = res?.output || 'Time Limit Exceeded';
  } else if (status === 'MemoryLimitExceeded') {
    verdict = 'MemoryLimitExceeded';
    actualOutput = errorInfo || res?.output || 'Memory Limit Exceeded';
  } else if (status === 'OutputLimitExceeded') {
    verdict = 'OutputLimitExceeded';
    actualOutput = errorInfo || res?.output || 'Output Limit Exceeded';
  } else if (status === 'RuntimeError') {
    verdict = 'RuntimeError';
    actualOutput = errorInfo || res?.output || 'Runtime Error';
  } else if (tc.isSample) {
    const trimmedActual = (res?.output || '').replace(/\s+$/, '');
    const trimmedExpected = (tc.output || '').replace(/\s+$/, '');
    verdict = trimmedActual === trimmedExpected ? 'Passed' : 'Failed';
  } else {
    verdict = 'Success';
  }

  return {
    id: tc.id,
    name: tc.name,
    isSample: tc.isSample,
    isCustom: tc.isCustom,
    input: tc.input || '',
    expectedOutput: tc.output || '',
    actualOutput,
    stderr: res?.stderr || '',
    verdict,
    error: errorInfo,
    execution_time_ms: res?.execution_time_ms ?? null,
    memory_kb: res?.memory_kb ?? null,
  };
}

/**
 * Executes an immutable snapshot of test cases sequentially (one HTTP request at a time).
 * Stops on compilation failure, HTTP/infrastructure error, or caller cancellation.
 */
export async function executeSequentialRunBatch({
  language,
  sourceCode,
  testCases,
  runCodeFn,
  signal,
  onProgress,
  onCaseComplete,
}) {
  const snapshotCases = Array.isArray(testCases) ? testCases.map((tc) => ({ ...tc })) : [];

  const sourceCheck = validateExecutionSource(sourceCode);
  if (!sourceCheck.valid) {
    return { ok: false, validationError: sourceCheck.error, status: null, cases: [] };
  }

  if (snapshotCases.length === 0) {
    const singleCheck = validateRunRequestPayload({
      language,
      source_code: sourceCode,
      input: '',
    });
    if (!singleCheck.valid) {
      return { ok: false, validationError: singleCheck.error, status: null, cases: [] };
    }
    onProgress?.({ current: 1, total: 1 });
    try {
      const res = await runCodeFn(
        { source_code: sourceCode, input: '', language },
        { signal }
      );
      return { ok: true, mode: 'single', singleResult: res };
    } catch (err) {
      return { ok: false, error: err, mode: 'single' };
    }
  }

  // Validate all inputs in the snapshot before sending any runner request
  for (const tc of snapshotCases) {
    const check = validateRunRequestPayload({
      language,
      source_code: sourceCode,
      input: tc.input || '',
    });
    if (!check.valid) {
      return {
        ok: false,
        validationError: `${tc.name}: ${check.error}`,
        status: null,
        cases: [],
      };
    }
  }

  const completedCases = [];

  for (let i = 0; i < snapshotCases.length; i += 1) {
    if (signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        cases: [
          ...completedCases,
          ...snapshotCases.slice(i).map(buildNotExecutedCaseResult),
        ],
      };
    }

    const tc = snapshotCases[i];
    onProgress?.({ current: i + 1, total: snapshotCases.length });

    let res;
    try {
      res = await runCodeFn(
        {
          source_code: sourceCode,
          input: tc.input || '',
          language,
        },
        { signal }
      );
    } catch (err) {
      const partialCases = [
        ...completedCases,
        ...snapshotCases.slice(i).map(buildNotExecutedCaseResult),
      ];
      return {
        ok: false,
        error: err,
        cancelled: Boolean(err?.isCancelled || signal?.aborted),
        cases: partialCases,
      };
    }

    if (signal?.aborted) {
      const partialCases = [
        ...completedCases,
        ...snapshotCases.slice(i).map(buildNotExecutedCaseResult),
      ];
      return { ok: false, cancelled: true, cases: partialCases };
    }

    if (res && res.status === 'CompileError') {
      return {
        ok: true,
        compileError: res.error || 'Compilation failed',
        cases: [],
      };
    }

    const parsed = mapSingleRunCaseResult(tc, res);
    completedCases.push(parsed);
    onCaseComplete?.([...completedCases], parsed);
  }

  return { ok: true, cases: completedCases };
}
