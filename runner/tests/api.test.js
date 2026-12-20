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

test('GET /api/v1/status requires auth, tracks active_jobs, cleanup_pending, request_id, and cleanup_failed', async () => {
  let startGate;
  let finishGate;
  let triggerCleanupFail = false;

  const app = createApp({
    getSecret: () => 'sec',
    maxConcurrentJobs: 1,
    executeJob: async ({ onCleanupStateChange }) => {
      startGate?.();
      await new Promise((resolve) => {
        finishGate = resolve;
      });
      if (triggerCleanupFail) {
        return {
          status: RESULT_STATUS.INTERNAL_ERROR,
          cleanupFailed: true,
          compile: null,
          executions: [],
        };
      }
      onCleanupStateChange?.(true);
      await new Promise((r) => setTimeout(r, 40));
      onCleanupStateChange?.(false);
      return {
        status: RESULT_STATUS.SUCCESS,
        cleanupFailed: false,
        compile: null,
        executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'ok', stderr: '', durationMs: 2, memoryPeakBytes: 1024 }],
      };
    },
  });

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated /status must return 401
    const unauth = await fetch(`${baseUrl}/api/v1/status`);
    assert.equal(unauth.status, 401);

    // 2. Idle status
    const idleRes = await fetch(`${baseUrl}/api/v1/status`, {
      headers: { authorization: 'Bearer sec' },
    });
    assert.equal(idleRes.status, 200);
    const idleBody = await idleRes.json();
    assert.equal(idleBody.status, 'ok');
    assert.equal(typeof idleBody.runner_instance_id, 'string');
    assert.ok(idleBody.runner_instance_id.length > 0);
    assert.equal(idleBody.jobs_started, 0);
    assert.equal(idleBody.startup_cleanup_verified, true);
    assert.equal(idleBody.active_jobs, 0);
    assert.equal(idleBody.cleanup_pending, false);
    assert.equal(idleBody.cleanup_failed, false);
    assert.equal(idleBody.accepting_jobs, true);
    assert.equal(idleBody.recent_request_status, 'unknown');

    // 3. Active job shows active_jobs=1, accepting_jobs=false, recent_request_status='active'
    const started = new Promise((resolve) => {
      startGate = resolve;
    });
    const runPromise = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sec',
        'x-request-id': 'req-track-1',
      },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    await started;

    const activeStatusRes = await fetch(`${baseUrl}/api/v1/status?request_id=req-track-1`, {
      headers: { authorization: 'Bearer sec' },
    });
    const activeStatus = await activeStatusRes.json();
    assert.equal(activeStatus.active_jobs, 1);
    assert.equal(activeStatus.accepting_jobs, false);
    assert.equal(activeStatus.recent_request_status, 'active');

    // Release execution -> enters 40ms cleanup window
    finishGate();
    await new Promise((r) => setTimeout(r, 15));
    const cleanupStatusRes = await fetch(`${baseUrl}/api/v1/status?request_id=req-track-1`, {
      headers: { authorization: 'Bearer sec' },
    });
    const cleanupStatus = await cleanupStatusRes.json();
    assert.equal(cleanupStatus.cleanup_pending, true);
    assert.equal(cleanupStatus.accepting_jobs, false);

    const runRes = await runPromise;
    assert.equal(runRes.status, 200);

    const doneStatusRes = await fetch(`${baseUrl}/api/v1/status?request_id=req-track-1`, {
      headers: { authorization: 'Bearer sec' },
    });
    const doneStatus = await doneStatusRes.json();
    assert.equal(doneStatus.active_jobs, 0);
    assert.equal(doneStatus.cleanup_pending, false);
    assert.equal(doneStatus.accepting_jobs, true);
    assert.equal(doneStatus.recent_request_status, 'completed');

    // 4. Failed cleanup latches status='unavailable', cleanup_failed=true, and rejects new POSTs
    triggerCleanupFail = true;
    const started2 = new Promise((resolve) => {
      startGate = resolve;
    });
    const failPromise = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sec',
        'x-request-id': 'req-track-fail',
      },
      body: JSON.stringify({ language: 'python', source_code: 'print(2)' }),
    });
    await started2;
    finishGate();
    const failRes = await failPromise;
    assert.equal(failRes.status, 500);

    const degradedRes = await fetch(`${baseUrl}/api/v1/status?request_id=req-track-fail`, {
      headers: { authorization: 'Bearer sec' },
    });
    const degraded = await degradedRes.json();
    assert.equal(degraded.status, 'unavailable');
    assert.equal(degraded.cleanup_failed, true);
    assert.equal(degraded.accepting_jobs, false);
    assert.equal(degraded.recent_request_status, 'cleanup_failed');

    const blockedRes = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(3)' }),
    });
    assert.equal(blockedRes.status, 503);
  });
});

test('POST /api/v1/evaluate bounds response size, omits stdout, hides non-sample stderr, and truncates large diagnostics', async () => {
  const app = createApp({
    getSecret: () => 'sec',
    maxConcurrentJobs: 1,
    executeJob: async ({ testCases }) => ({
      status: RESULT_STATUS.SUCCESS,
      compile: { status: RESULT_STATUS.SUCCESS, durationMs: 10, memoryPeakBytes: 2048, stdout: '', stderr: '' },
      executions: testCases.map((tc) => ({
        id: tc.id,
        status: RESULT_STATUS.SUCCESS,
        stdout: tc.id === 'tc-hidden' ? 'EXPECTED_MATCH\n' : 'WRONG\n',
        stderr: 'E'.repeat(20_000),
        durationMs: 3,
        memoryPeakBytes: 1024,
      })),
    }),
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v1/evaluate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({
        language: 'python',
        source_code: 'print(1)',
        test_cases: [
          { id: 'tc-sample', input: '1', expected_output: 'EXPECTED_MATCH', is_sample: true },
          { id: 'tc-hidden', input: 'SECRET_INPUT', expected_output: 'EXPECTED_MATCH', is_sample: false },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, 'WrongAnswer');
    assert.equal(body.results[0].stdout, undefined);
    assert.equal(body.results[1].stdout, undefined);
    assert.ok(Buffer.byteLength(body.results[0].stderr, 'utf8') <= 8 * 1024);
    assert.equal(body.results[1].stderr, '');
    assert.doesNotMatch(JSON.stringify(body), /SECRET_INPUT/);
  });
});

test('Runner fails closed when startupCleanupVerified is false and cleans orphaned jobs/cgroups cleanly', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { verifyRunnerStartupEnvironment } = require('../src/startupCleanup');

  // 1. Runner API refuses execution and marks status unavailable if startup_cleanup_verified is false
  const unverifiedApp = createApp({
    getSecret: () => 'sec',
    startupCleanupVerified: false,
    executeJob: async () => {
      throw new Error('Should not execute before startup verification');
    },
  });
  await withServer(unverifiedApp, async (baseUrl) => {
    const st = await (await fetch(`${baseUrl}/api/v1/status`, {
      headers: { authorization: 'Bearer sec' },
    })).json();
    assert.equal(st.status, 'unavailable');
    assert.equal(st.startup_cleanup_verified, false);
    assert.equal(st.accepting_jobs, false);

    const r = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r.status, 503);
  });

  // 2. Coordinated startup hygiene removes leftover job-* cgroups and workspaces
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-startup-clean-'));
  try {
    const cgroupRoot = path.join(tmpRoot, 'cgroup');
    const jobsRoot = path.join(tmpRoot, 'jobs');
    const mountsPath = path.join(tmpRoot, 'mounts');
    const selfCgroupPath = path.join(tmpRoot, 'self_cgroup');

    await fs.mkdir(path.join(cgroupRoot, 'oj-jobs', 'job-stale-1'), { recursive: true });
    await fs.writeFile(path.join(cgroupRoot, 'cgroup.controllers'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgroupRoot, 'cgroup.subtree_control'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgroupRoot, 'cgroup.procs'), '');
    await fs.writeFile(path.join(cgroupRoot, 'oj-jobs', 'cgroup.controllers'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgroupRoot, 'oj-jobs', 'cgroup.subtree_control'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgroupRoot, 'oj-jobs', 'cgroup.procs'), '');
    await fs.writeFile(mountsPath, `cgroup2 ${cgroupRoot} cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\n`);
    await fs.writeFile(selfCgroupPath, '0::/\n');

    await fs.mkdir(path.join(jobsRoot, 'job-stale-1', 'src'), { recursive: true });
    await fs.writeFile(path.join(jobsRoot, 'job-stale-1', 'src', 'main.py'), 'print(1)');

    const res = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: { profile: 'local', cgroupRoot, mountsPath, selfCgroupPath },
    });
    assert.equal(res.verified, true);
    assert.equal(res.cleanedCgroups, 1);
    assert.equal(res.cleanedWorkspaces, 1);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('parseMaxConcurrentJobs and createConcurrencyLimiter enforce strict single-job concurrency for azure-small', () => {
  const {
    DEFAULT_MAX_CONCURRENT_JOBS,
    parseMaxConcurrentJobs,
    createConcurrencyLimiter,
  } = require('../src/concurrency');

  assert.equal(parseMaxConcurrentJobs(undefined, { resourceProfile: 'standard' }), DEFAULT_MAX_CONCURRENT_JOBS);
  assert.equal(parseMaxConcurrentJobs('1', { resourceProfile: 'azure-small' }), 1);

  for (const badVal of [undefined, '', '2', '0', '-1', '1abc', '1.5', 2, 0]) {
    assert.throws(
      () => parseMaxConcurrentJobs(badVal, { resourceProfile: 'azure-small' }),
      /azure-small profile requires RUNNER_MAX_CONCURRENT_JOBS=1|positive integer/
    );
  }
  assert.throws(
    () => createConcurrencyLimiter(2, { resourceProfile: 'azure-small' }),
    /azure-small profile requires maxConcurrentJobs=1/
  );
  for (const fallbackStd of [undefined, '', '0', '-1', 'abc', 0]) {
    assert.equal(
      parseMaxConcurrentJobs(fallbackStd, { resourceProfile: 'standard' }),
      DEFAULT_MAX_CONCURRENT_JOBS
    );
  }
});

test('azure-small API status exposes resource_profile, enforces 1-slot concurrency, and restores capacity', async () => {
  let releaseJob;
  const gate = new Promise((r) => {
    releaseJob = r;
  });
  let jobStartedResolve;
  const jobStarted = new Promise((r) => {
    jobStartedResolve = r;
  });

  const app = createApp({
    getSecret: () => 'sec',
    resourceProfile: 'azure-small',
    maxConcurrentJobs: 1,
    startupCleanupVerified: true,
    executeJob: async () => {
      jobStartedResolve();
      await gate;
      return {
        status: RESULT_STATUS.SUCCESS,
        compile: null,
        executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'ok\n', stderr: '', durationMs: 5, memoryPeakBytes: 1024 }],
      };
    },
  });

  await withServer(app, async (baseUrl) => {
    const stInitial = await (
      await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
    ).json();
    assert.equal(stInitial.resource_profile, 'azure-small');
    assert.equal(stInitial.accepting_jobs, true);

    const p1 = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    await jobStarted;

    // Second simultaneous request rejected with 503
    const r2 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(2)' }),
    });
    assert.equal(r2.status, 503);

    releaseJob();
    const res1 = await p1;
    assert.equal(res1.status, 200);

    // Capacity restored after clean completion
    const r3 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(3)' }),
    });
    assert.equal(r3.status, 200);
  });
});

test('azure-small runtime limit verification failure returns 500 and latches runner unavailable', async () => {
  const app = createApp({
    getSecret: () => 'sec',
    resourceProfile: 'azure-small',
    maxConcurrentJobs: 1,
    startupCleanupVerified: true,
    executeJob: async () => ({
      status: RESULT_STATUS.INTERNAL_ERROR,
      cleanupFailed: false,
      resourceLimitFailed: true,
      compile: null,
      executions: [],
      error: { code: 'CGROUP_LIMIT_VERIFY_FAILED', message: 'aggregate memory.max mismatch' },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const r1 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r1.status, 500);

    const st = await (
      await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
    ).json();
    assert.equal(st.status, 'unavailable');
    assert.equal(st.accepting_jobs, false);
    assert.equal(st.cleanup_failed, true);

    const r2 = await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });
    assert.equal(r2.status, 503);
  });
});

test('azure-small /run with real executeJob propagates CGROUP_PARENT_TELEMETRY_MISSING as 500 and latches 503 even if persistence fails', async () => {
  const { executeJob } = require('../src/executionEngine');
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');

  const jobsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-api-prop-run-'));
  let persistedCalls = 0;
  try {
    const app = createApp({
      getSecret: () => 'sec',
      resourceProfile: 'azure-small',
      maxConcurrentJobs: 1,
      startupCleanupVerified: true,
      executeJob: (req) =>
        executeJob(
          { ...req, resourceProfile: 'azure-small', workspaceOptions: { jobsRoot } },
          {
            runSandboxedJob: async () => {
              const err = new Error('Required parent memory.events.local is missing');
              err.code = 'CGROUP_PARENT_TELEMETRY_MISSING';
              throw err;
            },
            verifyJobCgroupsRemoved: async () => ({ ok: true, remaining: [] }),
          }
        ),
      onCleanupFailure: async () => {
        persistedCalls += 1;
        throw new Error('disk full');
      },
    });

    await withServer(app, async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
      });
      assert.equal(r1.status, 500);
      assert.equal(persistedCalls, 1);

      const st = await (
        await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
      ).json();
      assert.equal(st.status, 'unavailable');
      assert.equal(st.accepting_jobs, false);
      assert.equal(st.cleanup_failed, true);

      const r2 = await fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({ language: 'python', source_code: 'print(2)' }),
      });
      assert.equal(r2.status, 503);
    });
  } finally {
    fs.rmSync(jobsRoot, { recursive: true, force: true });
  }
});

test('azure-small /evaluate with real executeJob propagates CGROUP_PARENT_TELEMETRY_MALFORMED as 500 and latches 503', async () => {
  const { executeJob } = require('../src/executionEngine');
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');

  const jobsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-api-prop-eval-'));
  let persistedCalls = 0;
  try {
    const app = createApp({
      getSecret: () => 'sec',
      resourceProfile: 'azure-small',
      maxConcurrentJobs: 1,
      startupCleanupVerified: true,
      executeJob: (req) =>
        executeJob(
          { ...req, resourceProfile: 'azure-small', workspaceOptions: { jobsRoot } },
          {
            runSandboxedJob: async () => {
              const err = new Error('Required parent memory.events.local is malformed');
              err.code = 'CGROUP_PARENT_TELEMETRY_MALFORMED';
              throw err;
            },
            verifyJobCgroupsRemoved: async () => ({ ok: true, remaining: [] }),
          }
        ),
      onCleanupFailure: async () => {
        persistedCalls += 1;
      },
    });

    await withServer(app, async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/v1/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({
          language: 'python',
          source_code: 'print(1)',
          test_cases: [{ id: 't0', input: '', expected_output: '1\n' }],
        }),
      });
      assert.equal(r1.status, 500);
      assert.equal(persistedCalls, 1);

      const st = await (
        await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
      ).json();
      assert.equal(st.status, 'unavailable');
      assert.equal(st.accepting_jobs, false);

      const r2 = await fetch(`${baseUrl}/api/v1/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({
          language: 'python',
          source_code: 'print(1)',
          test_cases: [{ id: 't0', input: '', expected_output: '1\n' }],
        }),
      });
      assert.equal(r2.status, 503);
    });
  } finally {
    fs.rmSync(jobsRoot, { recursive: true, force: true });
  }
});
