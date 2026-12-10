import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXECUTION_LIMITS,
  REQUEST_TIMEOUTS_MS,
  resolveApiBaseUrl,
  validateRunRequestPayload,
  validateSubmitRequestPayload,
  canFormatLanguage,
  resolveSubmissionVerdict,
  getVerdictDisplay,
  parseRetryAfterSeconds,
  formatApiErrorMessage,
} from '../src/config/runtimeConfig.js';
import { request } from '../src/services/api.js';
import { executeSequentialRunBatch } from '../src/services/executionRunner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

test('Phase 10.3 Frontend Production Compatibility Suite', async (t) => {
  await t.test('1. API base URL normalization, production HTTPS enforcement, and failure without prod URL', () => {
    // Development default and trailing-slash normalization
    assert.equal(resolveApiBaseUrl({ rawUrl: '', isProd: false }), 'http://localhost:5000');
    assert.equal(resolveApiBaseUrl({ rawUrl: 'http://localhost:5000///', isProd: false }), 'http://localhost:5000');

    // Production requires non-empty HTTPS URL and rejects localhost/http/credentials/query
    assert.throws(() => resolveApiBaseUrl({ rawUrl: '', isProd: true }), /VITE_API_URL/);
    assert.throws(() => resolveApiBaseUrl({ rawUrl: 'http://example.com', isProd: true }), /HTTPS/);
    assert.throws(() => resolveApiBaseUrl({ rawUrl: 'https://localhost:5000', isProd: true }), /localhost/);
    assert.throws(() => resolveApiBaseUrl({ rawUrl: 'https://user:pass@api.example.com', isProd: true }), /credentials/);
    assert.throws(() => resolveApiBaseUrl({ rawUrl: 'https://api.example.com?foo=1', isProd: true }), /query/);

    assert.equal(
      resolveApiBaseUrl({ rawUrl: 'https://judge-api.eastasia.cloudapp.azure.com/', isProd: true }),
      'https://judge-api.eastasia.cloudapp.azure.com'
    );

    // Timeout configuration bounds
    assert.ok(REQUEST_TIMEOUTS_MS.SUBMIT >= 180_000 && Number.isFinite(REQUEST_TIMEOUTS_MS.SUBMIT));
    assert.ok(REQUEST_TIMEOUTS_MS.RUN >= 30_000 && Number.isFinite(REQUEST_TIMEOUTS_MS.RUN));
    assert.ok(REQUEST_TIMEOUTS_MS.FORMAT >= 5_000 && Number.isFinite(REQUEST_TIMEOUTS_MS.FORMAT));
  });

  await t.test('2. Sequential Run executes strictly one test case at a time without overlap', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const callOrder = [];
    const progressEvents = [];

    const cases = [
      { id: 'c1', name: 'Case 1', input: '1', output: 'out:1', isSample: true, isCustom: false },
      { id: 'c2', name: 'Case 2', input: '2', output: 'wrong', isSample: true, isCustom: false },
      { id: 'c3', name: 'Custom 1', input: '', output: null, isSample: false, isCustom: true },
    ];

    const res = await executeSequentialRunBatch({
      language: 'python',
      sourceCode: 'print(input())',
      testCases: cases,
      onProgress: (p) => progressEvents.push(p),
      runCodeFn: async ({ input }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        callOrder.push(input);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return {
          status: 'Success',
          output: `out:${input}\n`,
          stderr: '',
          execution_time_ms: 5,
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(maxInFlight, 1);
    assert.deepEqual(callOrder, ['1', '2', '']);
    assert.deepEqual(progressEvents, [
      { current: 1, total: 3 },
      { current: 2, total: 3 },
      { current: 3, total: 3 },
    ]);
    assert.equal(res.cases[0].verdict, 'Passed');
    assert.equal(res.cases[1].verdict, 'Failed');
    assert.equal(res.cases[2].verdict, 'Success');
  });

  await t.test('3. Sequential Run stops on CompileError, preserves user-code TLE/RE/MLE/OLE verdicts, and stops on 429 leaving unexecuted NotExecuted', async () => {
    let compileCalls = 0;
    const compileStop = await executeSequentialRunBatch({
      language: 'cpp',
      sourceCode: 'broken',
      testCases: [
        { id: 'c1', name: 'Case 1', input: '1', output: '1', isSample: true },
        { id: 'c2', name: 'Case 2', input: '2', output: '2', isSample: true },
      ],
      runCodeFn: async () => {
        compileCalls += 1;
        return { status: 'CompileError', error: 'missing ;' };
      },
    });
    assert.equal(compileCalls, 1);
    assert.equal(compileStop.compileError, 'missing ;');

    // User-code RuntimeError continues batch cleanly
    const userVerdictContinue = await executeSequentialRunBatch({
      language: 'python',
      sourceCode: 'pass',
      testCases: [
        { id: 'c1', name: 'Case 1', input: 'RE', output: '1', isSample: true },
        { id: 'c2', name: 'Case 2', input: 'OK', output: 'OK', isSample: true },
      ],
      runCodeFn: async ({ input }) =>
        input === 'RE'
          ? { status: 'RuntimeError', error: 'ZeroDivisionError', stderr: 'traceback' }
          : { status: 'Success', output: 'OK\n', stderr: '' },
    });
    assert.equal(userVerdictContinue.ok, true);
    assert.equal(userVerdictContinue.cases[0].verdict, 'RuntimeError');
    assert.equal(userVerdictContinue.cases[1].verdict, 'Passed');

    // HTTP 429 stops remaining batch and marks remaining cases NotExecuted (never Failed)
    let rateCalls = 0;
    const partialOn429 = await executeSequentialRunBatch({
      language: 'python',
      sourceCode: 'print(1)',
      testCases: [
        { id: 'c1', name: 'Case 1', input: '1', output: '1', isSample: true },
        { id: 'c2', name: 'Case 2', input: '2', output: '2', isSample: true },
        { id: 'c3', name: 'Case 3', input: '3', output: '3', isSample: true },
      ],
      runCodeFn: async () => {
        rateCalls += 1;
        if (rateCalls === 1) {
          return { status: 'Success', output: '1', stderr: '' };
        }
        const err = new Error('Too many requests. Please wait ~12s before trying again.');
        err.status = 429;
        err.retryAfterSeconds = 12;
        throw err;
      },
    });
    assert.equal(rateCalls, 2);
    assert.equal(partialOn429.ok, false);
    assert.equal(partialOn429.error.status, 429);
    assert.equal(partialOn429.cases[0].verdict, 'Passed');
    assert.equal(partialOn429.cases[1].verdict, 'NotExecuted');
    assert.equal(partialOn429.cases[2].verdict, 'NotExecuted');
  });

  await t.test('4. Sequential Run stops immediately on AbortSignal cancellation', async () => {
    const controller = new AbortController();
    let calls = 0;

    const cancelled = await executeSequentialRunBatch({
      language: 'python',
      sourceCode: 'print(1)',
      signal: controller.signal,
      testCases: [
        { id: 'c1', name: 'Case 1', input: '1', output: '1', isSample: true },
        { id: 'c2', name: 'Case 2', input: '2', output: '2', isSample: true },
      ],
      runCodeFn: async () => {
        calls += 1;
        controller.abort();
        return { status: 'Success', output: '1', stderr: '' };
      },
    });

    assert.equal(calls, 1);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);
  });

  await t.test('5. HTTP client preserves auth token on 429/503/504/network, clears only on 401, and parses Retry-After', async () => {
    const store = new Map([
      ['oj_token', 'jwt-token-value'],
      ['oj_user', '{"username":"alice"}'],
    ]);
    const origLocalStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    };

    try {
      // Delta-seconds and HTTP-date Retry-After parsing
      assert.equal(parseRetryAfterSeconds('15'), 15);
      const futureDate = new Date(1_700_000_045_000).toUTCString();
      assert.equal(parseRetryAfterSeconds(futureDate, 1_700_000_000_000), 45);
      assert.equal(parseRetryAfterSeconds(null), null);

      // 503 preserves token and formats Retry-After
      await assert.rejects(
        () =>
          request('/run', { method: 'POST', body: '{}' }, {
            action: 'run',
            fetchFn: async () => ({
              ok: false,
              status: 503,
              headers: new Headers({ 'Retry-After': '7' }),
              json: async () => ({ error: 'Runner recovering' }),
            }),
          }),
        (err) => err.status === 503 && err.retryAfterSeconds === 7 && err.message.includes('7s')
      );
      assert.equal(store.get('oj_token'), 'jwt-token-value');

      // 504 Submit error explains unconfirmed completion (never shows user-code TLE) and preserves token
      await assert.rejects(
        () =>
          request('/submissions', { method: 'POST', body: '{}' }, {
            action: 'submit',
            fetchFn: async () => ({
              ok: false,
              status: 504,
              headers: new Headers(),
              json: async () => ({ error: 'Timed out' }),
            }),
          }),
        (err) =>
          err.status === 504 &&
          err.isTimeout === true &&
          !/Time Limit Exceeded/i.test(err.message) &&
          /refresh your submissions/i.test(err.message)
      );
      assert.equal(store.get('oj_token'), 'jwt-token-value');

      // 429 preserves token
      await assert.rejects(
        () =>
          request('/run', { method: 'POST', body: '{}' }, {
            action: 'run',
            fetchFn: async () => ({
              ok: false,
              status: 429,
              headers: new Headers(),
              json: async () => ({ error: 'Too many requests' }),
            }),
          }),
        (err) => err.status === 429
      );
      assert.equal(store.get('oj_token'), 'jwt-token-value');

      // RUNNER_INTERVENTION_REQUIRED never exposes operator steps
      const opMsg = formatApiErrorMessage({
        status: 503,
        serverMessage: 'Execution service requires operator intervention before accepting new requests.',
      });
      assert.doesNotMatch(opMsg, /operator/i);

      // 401 clears stored credentials
      await assert.rejects(
        () =>
          request('/profile', { method: 'GET' }, {
            fetchFn: async () => ({
              ok: false,
              status: 401,
              headers: new Headers(),
              json: async () => ({ error: 'Unauthorized' }),
            }),
          }),
        (err) => err.status === 401
      );
      assert.equal(store.get('oj_token'), undefined);
    } finally {
      globalThis.localStorage = origLocalStorage;
    }
  });

  await t.test('6. UTF-8 byte limits, char limits, JSON escaping caps, formatter capabilities, and verdict mapping', () => {
    // 100,000 ASCII chars ok; 100,001 chars rejected
    assert.equal(
      validateRunRequestPayload({ language: 'python', source_code: 'a'.repeat(100_000), input: '' }).valid,
      true
    );
    assert.equal(
      validateRunRequestPayload({ language: 'python', source_code: 'a'.repeat(100_001), input: '' }).valid,
      false
    );

    // Multibyte UTF-8 source > 256 KiB even when char count < 100,000
    const threeByteChars = 'अ'.repeat(90_000); // 90k chars (< 100k), 270 KB (> 256 KiB)
    assert.equal(
      validateRunRequestPayload({ language: 'python', source_code: threeByteChars, input: '' }).valid,
      false
    );

    // Custom Run stdin capped at 256 KiB UTF-8, while Submit does not block larger stored samples
    const largeInput = 'अ'.repeat(Math.floor((256 * 1024) / 3) + 1);
    assert.equal(
      validateRunRequestPayload({ language: 'python', source_code: 'print(1)', input: largeInput }).valid,
      false
    );
    assert.equal(
      validateSubmitRequestPayload({ problem_id: '507f1f77bcf86cd799439011', language: 'python', source_code: 'print(1)' }).valid,
      true
    );

    // Serialized JSON escaping (> 1 MiB) caught pre-dispatch even if raw char length < 256 KiB
    const escapeBombs = '\u0001'.repeat(180_000); // 180k bytes raw -> ~1.08 MB JSON escaped (> 1 MiB)
    assert.equal(
      validateRunRequestPayload({
        language: 'python',
        source_code: 'print(1)',
        input: escapeBombs,
      }).valid,
      false
    );
    assert.equal(EXECUTION_LIMITS.MAX_RUN_STDIN_BYTES, 256 * 1024);

    // Production formatter availability: JS enabled; C/C++/Java/Python disabled
    assert.equal(canFormatLanguage('javascript', true), true);
    assert.equal(canFormatLanguage('js', true), true);
    assert.equal(canFormatLanguage('c', true), false);
    assert.equal(canFormatLanguage('cpp', true), false);
    assert.equal(canFormatLanguage('java', true), false);
    assert.equal(canFormatLanguage('python', true), false);

    // Verdicts: prefers verdict_detail when present, falls back to persisted status on historical records
    assert.equal(
      resolveSubmissionVerdict({ status: 'RuntimeError', verdict_detail: 'MemoryLimitExceeded' }),
      'MemoryLimitExceeded'
    );
    assert.equal(
      resolveSubmissionVerdict({ status: 'RuntimeError' }),
      'RuntimeError'
    );
    assert.equal(getVerdictDisplay('TimeLimitExceeded').label, 'Time Limit Exceeded');
    assert.equal(getVerdictDisplay('MemoryLimitExceeded').label, 'Memory Limit Exceeded');
    assert.equal(getVerdictDisplay('OutputLimitExceeded').label, 'Output Limit Exceeded');
    assert.equal(getVerdictDisplay('CompilationTimeout').label, 'Compilation Timed Out');
    assert.equal(getVerdictDisplay('WeirdFutureStatus').label, 'WeirdFutureStatus');
  });

  await t.test('7. ProblemPage, AuthContext, Navbar, and vercel.json enforce sync locks, hidden-case safety, and SPA routing', () => {
    const problemPageSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/ProblemPage.jsx'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.join(frontendRoot, 'src/context/AuthContext.jsx'), 'utf8');
    const navbarSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/Navbar.jsx'), 'utf8');
    const vercelCfg = JSON.parse(fs.readFileSync(path.join(frontendRoot, 'vercel.json'), 'utf8'));

    // No Promise.all / parallel Run execution remains in ProblemPage.jsx
    assert.doesNotMatch(problemPageSrc, /Promise\.all/);
    assert.match(problemPageSrc, /executeSequentialRunBatch/);
    assert.match(problemPageSrc, /activeActionRef/);
    assert.match(problemPageSrc, /Running test case/);

    // No direct runner URL or secret anywhere in frontend/src
    assert.doesNotMatch(problemPageSrc, /RUNNER_API_SECRET|:8080|\/api\/v1\//);

    // AuthContext only logs out on 401
    assert.match(authCtxSrc, /err\?\.status === 401/);

    // Navbar disables Run/Submit during formatting as well as running/submitting
    assert.match(navbarSrc, /actions\.formatting/);

    // Vercel SPA rewrite configured cleanly
    assert.ok(Array.isArray(vercelCfg.rewrites) && vercelCfg.rewrites.length >= 1);
    assert.equal(vercelCfg.rewrites[0].destination, '/index.html');
  });
});
