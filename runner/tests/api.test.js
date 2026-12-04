const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { RESULT_STATUS } = require('../src/executionEngine');

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /health is unauthenticated and exposes no sensitive config', async () => {
  const app = createApp({ getSecret: () => 'super-secret-value' });
  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: 'ok', service: 'runner' });
  });
});

test('POST endpoints enforce Bearer auth and fail closed when RUNNER_API_SECRET is missing', async () => {
  let activeSecret = '';
  const app = createApp({
    getSecret: () => activeSecret,
    executeJob: async () => {
      throw new Error('should not be called');
    },
  });

  await withServer(app, async (baseUrl) => {
    // Missing server secret -> fail closed (401)
    const r1 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer anything' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r1.status, 401);

    activeSecret = 'test-shared-secret';

    // Missing auth header -> 401
    const r2 = await fetch(`${baseUrl}/api/v1/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 401);

    // Wrong length token -> 401
    const r3 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r3.status, 401);

    // Same length wrong token -> 401
    const r4 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer XXXX-shared-secret' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r4.status, 401);
  });
});

test('POST /api/v1/run and /evaluate validate payloads, clamp limits, and generate independent internal jobId', async () => {
  const captured = [];
  const app = createApp({
    getSecret: () => 'sec',
    executeJob: async (opts) => {
      captured.push(opts);
      return {
        jobId: opts.jobId,
        language: opts.language,
        status: RESULT_STATUS.SUCCESS,
        compile: { status: RESULT_STATUS.SUCCESS, durationMs: 10, memoryPeakBytes: 2048, stdout: '', stderr: '' },
        executions: opts.testCases.map((tc) => ({
          id: tc.id,
          status: RESULT_STATUS.SUCCESS,
          stdout: '5\n',
          stderr: '',
          durationMs: 4,
          memoryPeakBytes: 1024,
        })),
      };
    },
  });

  await withServer(app, async (baseUrl) => {
    // Malformed JSON -> 400
    const badJson = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    // Oversized source -> 413
    const bigSrc = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'x'.repeat(256 * 1024 + 1) }),
    });
    assert.equal(bigSrc.status, 413);

    // Client job_id traversal string is never used as internal workspace jobId
    const evalRes = await fetch(`${baseUrl}/api/v1/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({
        job_id: '../../etc/passwd',
        language: 'c',
        source_code: 'int main(){return 0;}',
        test_cases: [{ id: 'tc-1', input: '', expected_output: '5' }],
        limits: { timeout_ms: 9999, memory_limit_kb: 999999 },
      }),
    });
    assert.equal(evalRes.status, 200);
    const body = await evalRes.json();
    assert.equal(body.job_id, '../../etc/passwd');
    assert.equal(body.verdict, 'Accepted');

    assert.equal(captured.length, 1);
    assert.match(captured[0].jobId, /^job-[0-9a-f-]+$/);
    assert.notEqual(captured[0].jobId, '../../etc/passwd');
    assert.equal(captured[0].executionLimitsOverride.deadlineMs, 5000);
    assert.equal(captured[0].executionLimitsOverride.memoryBytes, 134217728);
  });
});

test('POST endpoints enforce bounded concurrency (503) and release slots after failures', async () => {
  let releaseGate;
  let callCount = 0;
  const app = createApp({
    getSecret: () => 'sec',
    maxConcurrentJobs: 1,
    executeJob: async () => {
      callCount += 1;
      if (callCount === 1) {
        await new Promise((resolve) => {
          releaseGate = resolve;
        });
        throw new Error('simulated crash');
      }
      return {
        status: RESULT_STATUS.SUCCESS,
        compile: null,
        executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: '', durationMs: 1, memoryPeakBytes: 1024 }],
      };
    },
  });

  await withServer(app, async (baseUrl) => {
    const firstPromise = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });

    // Wait briefly until first request holds the concurrency slot
    await new Promise((r) => setTimeout(r, 40));

    const busyRes = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(2)' }),
    });
    assert.equal(busyRes.status, 503);

    releaseGate();
    const firstRes = await firstPromise;
    assert.equal(firstRes.status, 500);
    const errBody = await firstRes.json();
    assert.doesNotMatch(JSON.stringify(errBody), /simulated crash/);

    // Slot must have been released after exception
    const recoveredRes = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(3)' }),
    });
    assert.equal(recoveredRes.status, 200);
  });
});

test('HTTP client disconnect aborts running job and frees concurrency slot', async () => {
  let abortedObserved = false;
  let releaseJob;
  const app = createApp({
    getSecret: () => 'sec',
    maxConcurrentJobs: 1,
    executeJob: async ({ abortSignal }) => {
      abortSignal.addEventListener('abort', () => {
        abortedObserved = true;
        releaseJob?.();
      });
      await new Promise((resolve) => {
        releaseJob = resolve;
      });
      return { status: RESULT_STATUS.INTERNAL_ERROR, compile: null, executions: [] };
    },
  });

  await withServer(app, async (baseUrl) => {
    const ac = new AbortController();
    const reqPromise = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
      signal: ac.signal,
    }).catch(() => {});

    await new Promise((r) => setTimeout(r, 40));
    ac.abort();
    await reqPromise;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(abortedObserved, true);
  });
});
