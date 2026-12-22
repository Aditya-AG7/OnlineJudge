const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const {
  createBrokerExecutionEngine,
  computePhaseIpcTimeoutMs,
} = require('../src/brokerExecutionEngine');
const { evaluateStatusPayload } = require('../src/healthcheck');
const { BrokerClientError, encodeFrame } = require('../src/brokerClient');

const TEST_SECRET = 'test-broker-runner-secret';

function makeEndpoint(label) {
  const id = `${label}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  if (process.platform === 'win32') {
    return { socketPath: `\\\\.\\pipe\\oj-d11-${id}`, cleanup: () => {} };
  }
  const socketPath = path.join(os.tmpdir(), `oj-d11-${id}.sock`);
  return {
    socketPath,
    cleanup: () => {
      try { fs.unlinkSync(socketPath); } catch {}
    },
  };
}

/**
 * Fake BrokerClient harness that enforces real BrokerClient semantics:
 * - At most 1 pending request per client connection (throws ERR_REQUEST_IN_FLIGHT if violated).
 * - Resolves `{ ok: false, error: { code, message } }` for valid protocol rejections.
 * - Rejects promises ONLY for transport/timeout errors.
 */
function createFakeBrokerHarness(behavior = {}) {
  const calls = [];
  let connectedExec = false;
  let connectedCtrl = false;
  let sessionCounter = 0;
  let jobCounter = 0;
  let activeJobId = null;

  const factory = ({ channel }) => {
    let pending = false;
    const guardPending = async (fn) => {
      if (pending) {
        throw new BrokerClientError('ERR_REQUEST_IN_FLIGHT', `Another request is already pending on ${channel}`);
      }
      pending = true;
      try {
        return await fn();
      } finally {
        pending = false;
      }
    };

    const client = {
      channel,
      connected: false,
      sessionId: behavior.sessionId || null,
      uncertainActiveJob: false,
      async connect() {
        calls.push({ op: 'connect', channel });
        if (behavior.failConnect) {
          throw new BrokerClientError('ERR_CONNECT_FAILED', 'Broker socket missing');
        }
        if (channel === 'execution') {
          sessionCounter += 1;
          client.sessionId = `sess-mock-${sessionCounter}`;
          connectedExec = true;
        } else {
          connectedCtrl = true;
        }
        client.connected = true;
      },
      async close() {
        calls.push({ op: 'close', channel });
        client.connected = false;
        if (channel === 'execution') connectedExec = false;
        else connectedCtrl = false;
      },
      async getStatus(opts = {}) {
        return guardPending(async () => {
          calls.push({ op: 'get_status', channel, opts });
          if (behavior.statusDelayMs) {
            await new Promise((r) => setTimeout(r, behavior.statusDelayMs));
          }
          if (behavior.failStatus) {
            throw new BrokerClientError('ERR_NOT_CONNECTED', 'Status failed');
          }
          if (behavior.protocolStatusErrorCode) {
            return {
              ok: false,
              error: { code: behavior.protocolStatusErrorCode, message: 'Protocol status rejection' },
            };
          }
          return {
            ok: true,
            ready: behavior.ready !== undefined ? behavior.ready : activeJobId === null,
            state: behavior.state || (activeJobId ? 'EXECUTING' : 'IDLE'),
            cleanup_failed: Boolean(behavior.cleanupFailed),
            active_job_id: behavior.unrelatedActiveJobId || activeJobId,
            execution_owner_connected: connectedExec,
            query_request_status: 'unknown',
          };
        });
      },
      async beginJob(params) {
        return guardPending(async () => {
          calls.push({ op: 'begin_job', channel, params });
          if (behavior.beginDelayMs) {
            await new Promise((r) => setTimeout(r, behavior.beginDelayMs));
          }
          if (behavior.uncertainBegin) {
            client.uncertainActiveJob = true;
            throw new BrokerClientError('ERR_RESPONSE_TIMEOUT', 'begin_job timed out', { uncertain: true });
          }
          if (behavior.rejectBeginCode) {
            // Real BrokerClient resolves protocol rejections with ok: false!
            return {
              ok: false,
              error: { code: behavior.rejectBeginCode, message: 'begin_job rejected by broker' },
            };
          }
          jobCounter += 1;
          activeJobId = `job-11111111-2222-4333-8444-${String(jobCounter).padStart(12, '0')}`;
          const requiresCompile = params.language === 'c' || params.language === 'cpp' || params.language === 'java';
          return {
            ok: true,
            job_id: activeJobId,
            requires_compile: requiresCompile,
          };
        });
      },
      async runPhase(params) {
        return guardPending(async () => {
          calls.push({ op: 'run_phase', channel, params });
          if (behavior.uncertainRunPhase) {
            client.uncertainActiveJob = true;
            throw new BrokerClientError('ERR_CONNECTION_EOF', 'Lost run_phase response', { uncertain: true });
          }
          if (typeof behavior.onRunPhase === 'function') {
            return behavior.onRunPhase(params, { activeJobId });
          }
          return {
            ok: true,
            job_id: params.jobId,
            phase: params.phase,
            phase_index: params.phaseIndex,
            status: 'Success',
            stdout: Buffer.from('ok\n', 'utf8'),
            stderr: Buffer.alloc(0),
            duration_ms: 12,
            memory_peak_bytes: 131073,
            output_bytes: 3,
            output_truncated: false,
            timed_out: false,
            oom_killed: false,
            artifact_verified: params.phase === 'compile',
          };
        });
      },
      async cancelJob(params) {
        return guardPending(async () => {
          calls.push({ op: 'cancel_job', channel, params });
          if (behavior.failCancel) {
            return { ok: false, error: { code: 'ERR_CLEANUP_FAILED', message: 'Cancel cleanup failed' } };
          }
          activeJobId = null;
          return { ok: true, job_id: params.jobId, cancelled: true };
        });
      },
      async finishJob(params) {
        return guardPending(async () => {
          calls.push({ op: 'finish_job', channel, params });
          if (behavior.finishDelayMs) {
            await new Promise((r) => setTimeout(r, behavior.finishDelayMs));
          }
          if (behavior.failFinish) {
            return { ok: false, error: { code: 'ERR_CLEANUP_FAILED', message: 'Finish cleanup failed' } };
          }
          activeJobId = null;
          return { ok: true, job_id: params.jobId, state: 'IDLE', cleaned_up: true };
        });
      },
    };
    return client;
  };

  return { factory, calls, isConnected: () => connectedExec && connectedCtrl };
}

async function startTestApp(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Phase 11.1.7D.1.1: Phase-specific IPC timeouts derive from azure-small ceilings + teardown allowance', () => {
  assert.equal(
    computePhaseIpcTimeoutMs({ phase: 'compile', language: 'cpp', resourceProfile: 'azure-small' }),
    17000
  );
  assert.equal(
    computePhaseIpcTimeoutMs({ phase: 'execute', language: 'java', resourceProfile: 'azure-small' }),
    12000
  );
  assert.equal(
    computePhaseIpcTimeoutMs({ phase: 'execute', language: 'python', resourceProfile: 'azure-small' }),
    7000
  );
  assert.equal(
    computePhaseIpcTimeoutMs({
      phase: 'execute',
      language: 'cpp',
      executionLimitsOverride: { deadlineMs: 3000 },
      resourceProfile: 'azure-small',
    }),
    5000
  );
});

test('Phase 11.1.7D.1.1: Confirmed begin_job ok:false rejection never runs phases/cleanup, never increments jobs_started, and latches ERR_CLEANUP_FAILED', async (t) => {
  // 1. Clean rejection (ERR_JOB_ALREADY_ACTIVE) -> 503, jobs_started remains 0, no run_phase/finish_job
  const h1 = createFakeBrokerHarness({ rejectBeginCode: 'ERR_JOB_ALREADY_ACTIVE' });
  const eng1 = createBrokerExecutionEngine({ clientFactory: h1.factory });
  const app1 = createApp({
    brokerEngine: eng1,
    isProduction: true,
    resourceProfile: 'azure-small',
    maxConcurrentJobs: 1,
    getSecret: () => TEST_SECRET,
    getStartupCleanupVerified: () => true,
  });
  const srv1 = await startTestApp(app1);
  t.after(async () => {
    await eng1.shutdown();
    await srv1.close();
  });

  const r1 = await fetch(`${srv1.baseUrl}/api/v1/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_SECRET}` },
    body: JSON.stringify({ language: 'python', source_code: 'print(1)', stdin: '' }),
  });
  assert.equal(r1.status, 503);
  assert.equal(h1.calls.some((c) => c.op === 'run_phase' || c.op === 'finish_job' || c.op === 'cancel_job'), false);

  const st1 = await (await fetch(`${srv1.baseUrl}/api/v1/status`, {
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  })).json();
  assert.equal(st1.jobs_started, 0);

  // 2. ERR_CLEANUP_FAILED on begin_job -> latches cleanup_failed=true
  const h2 = createFakeBrokerHarness({ rejectBeginCode: 'ERR_CLEANUP_FAILED' });
  const eng2 = createBrokerExecutionEngine({ clientFactory: h2.factory });
  const app2 = createApp({
    brokerEngine: eng2,
    isProduction: true,
    resourceProfile: 'azure-small',
    maxConcurrentJobs: 1,
    getSecret: () => TEST_SECRET,
    getStartupCleanupVerified: () => true,
  });
  const srv2 = await startTestApp(app2);
  t.after(async () => {
    await eng2.shutdown();
    await srv2.close();
  });

  const r2 = await fetch(`${srv2.baseUrl}/api/v1/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_SECRET}` },
    body: JSON.stringify({ language: 'python', source_code: 'print(1)', stdin: '' }),
  });
  assert.equal(r2.status, 500);
  const st2 = await (await fetch(`${srv2.baseUrl}/api/v1/status`, {
    headers: { Authorization: `Bearer ${TEST_SECRET}` },
  })).json();
  assert.equal(st2.cleanup_failed, true);
  assert.equal(st2.accepting_jobs, false);
});

test('Phase 11.1.7D.1.1: Compile requires artifact_verified===true before executing compiled binary', async () => {
  const h = createFakeBrokerHarness({
    onRunPhase: async (params) => ({
      ok: true,
      job_id: params.jobId,
      phase: 'compile',
      status: 'Success',
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      duration_ms: 5,
      memory_peak_bytes: 65536,
      output_bytes: 0,
      artifact_verified: false, // Missing artifact verification!
    }),
  });
  const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
  const res = await eng.executeJob({
    language: 'cpp',
    sourceCode: 'int main(){return 0;}',
    testCases: [{ id: 't1', stdin: '' }],
  });
  assert.equal(res.status, 'InternalError');
  assert.equal(res.cleanupFailed, true);
  assert.equal(h.calls.filter((c) => c.op === 'run_phase').length, 1);
  await eng.shutdown();
});

test('Phase 11.1.7D.1.1: Evaluation compares immediately, discards raw outputs for 100 large testcases, and suppresses hidden stderr', async (t) => {
  const largePayload = Buffer.alloc(100 * 1024, 'A'); // 100 KiB per testcase x 100 = 10 MiB total
  const h = createFakeBrokerHarness({
    onRunPhase: async (params) => ({
      ok: true,
      job_id: params.jobId,
      phase: 'execute',
      phase_index: params.phaseIndex,
      status: 'Success',
      stdout: Buffer.from(largePayload),
      stderr: Buffer.from(`HIDDEN_ERR_${params.phaseIndex}`),
      duration_ms: 2,
      memory_peak_bytes: 65536,
      output_bytes: largePayload.length,
    }),
  });
  const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
  const app = createApp({
    brokerEngine: eng,
    isProduction: true,
    resourceProfile: 'azure-small',
    maxConcurrentJobs: 1,
    getSecret: () => TEST_SECRET,
    getStartupCleanupVerified: () => true,
  });
  const srv = await startTestApp(app);
  t.after(async () => {
    await eng.shutdown();
    await srv.close();
  });

  const expected = largePayload.toString('utf8');
  const testCases = Array.from({ length: 100 }, (_, i) => ({
    id: `tc-${i}`,
    input: String(i),
    expected_output: expected,
    is_sample: i === 0,
  }));

  const res = await fetch(`${srv.baseUrl}/api/v1/evaluate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_SECRET}` },
    body: JSON.stringify({
      language: 'python',
      source_code: 'print("A"*102400)',
      test_cases: testCases,
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.verdict, 'Accepted');
  assert.equal(body.summary.total, 100);
  assert.equal(body.summary.passed, 100);
  assert.equal(body.results[0].stderr, 'HIDDEN_ERR_0');
  assert.equal(body.results[1].stderr, '');
});

test('Phase 11.1.7D.1.1: Cancellation before connect, during begin_job, and control-channel priority under 1-pending-request enforcement', async () => {
  // 1. Abort before connect -> never calls begin_job
  {
    const h = createFakeBrokerHarness();
    const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
    const ac = new AbortController();
    ac.abort();
    const res = await eng.executeJob({
      language: 'python',
      sourceCode: 'print(1)',
      testCases: [{ id: '1', stdin: '' }],
      abortSignal: ac.signal,
    });
    assert.equal(res.status, 'InternalError');
    assert.equal(h.calls.some((c) => c.op === 'begin_job'), false);
    await eng.shutdown();
  }

  // 2. Abort while begin_job is in flight -> waits for job_id then cancels, never launches compile/execute
  {
    const h = createFakeBrokerHarness({ beginDelayMs: 60 });
    const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
    const ac = new AbortController();
    const p = eng.executeJob({
      language: 'cpp',
      sourceCode: 'int main(){return 0;}',
      testCases: [{ id: '1', stdin: '' }],
      abortSignal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const res = await p;
    assert.equal(res.status, 'InternalError');
    assert.equal(res.cleanupFailed, false);
    assert.equal(h.calls.some((c) => c.op === 'run_phase'), false);
    assert.equal(h.calls.some((c) => c.op === 'cancel_job'), true);
    await eng.shutdown();
  }

  // 3. Concurrent getBrokerStatus() calls coalesce & never trigger ERR_REQUEST_IN_FLIGHT
  {
    const h = createFakeBrokerHarness({ statusDelayMs: 40 });
    const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
    const [s1, s2, s3] = await Promise.all([
      eng.getBrokerStatus(),
      eng.getBrokerStatus(),
      eng.getBrokerStatus(),
    ]);
    assert.equal(s1.brokerConnected, true);
    assert.equal(s2.brokerConnected, true);
    assert.equal(s3.brokerConnected, true);
    assert.equal(h.calls.filter((c) => c.op === 'get_status').length, 1);
    await eng.shutdown();
  }
});

test('Phase 11.1.7D.1.1: Real BrokerClient over socket handles protocol ok:false errors and compilation timeouts > 5000ms without hitting default 5s IPC timeout', async (t) => {
  const endpoint = makeEndpoint('d11-real');
  let mode = 'reject_begin';
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        if (req.op === 'hello') {
          socket.write(encodeFrame(JSON.stringify({
            protocol_version: 1,
            op: 'hello',
            channel: req.channel,
            ok: true,
            session_id: 'sess-d11-real-001',
          })));
        } else if (req.op === 'get_status') {
          socket.write(encodeFrame(JSON.stringify({
            protocol_version: 1,
            op: 'get_status',
            request_id: req.request_id,
            session_id: req.session_id,
            seq: req.seq,
            ok: true,
            state: 'IDLE',
            ready: true,
            cleanup_failed: false,
            active_job_id: null,
            execution_owner_connected: true,
            control_connections: 1,
            last_mutating_seq: 0,
          })));
        } else if (req.op === 'begin_job') {
          if (mode === 'reject_begin') {
            socket.write(encodeFrame(JSON.stringify({
              protocol_version: 1,
              op: 'begin_job',
              request_id: req.request_id,
              session_id: req.session_id,
              seq: req.seq,
              ok: false,
              error: { code: 'ERR_JOB_ALREADY_ACTIVE', message: 'Busy', retryable: false },
            })));
          } else {
            socket.write(encodeFrame(JSON.stringify({
              protocol_version: 1,
              op: 'begin_job',
              request_id: req.request_id,
              session_id: req.session_id,
              seq: req.seq,
              ok: true,
              state: 'JOB_ADMITTED',
              job_id: 'job-11111111-2222-4333-8444-555555555555',
              requires_compile: true,
            })));
          }
        } else if (req.op === 'run_phase') {
          socket.write(encodeFrame(JSON.stringify({
            protocol_version: 1,
            op: 'run_phase',
            request_id: req.request_id,
            session_id: req.session_id,
            seq: req.seq,
            ok: true,
            state: 'COMPILE_FAILED',
            job_id: req.job_id,
            phase: 'compile',
            status: 'CompilationTimeout',
            exit_code: null,
            signal: 'SIGKILL',
            stdout_base64: '',
            stderr_base64: '',
            output_bytes: 0,
            output_truncated: false,
            timed_out: true,
            oom_killed: false,
            duration_ms: 15000,
            memory_peak_bytes: 65536,
          })));
        } else if (req.op === 'finish_job') {
          socket.write(encodeFrame(JSON.stringify({
            protocol_version: 1,
            op: 'finish_job',
            request_id: req.request_id,
            session_id: req.session_id,
            seq: req.seq,
            ok: true,
            state: 'IDLE',
            job_id: req.job_id,
            cleaned_up: true,
          })));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(endpoint.socketPath, resolve));
  const eng = createBrokerExecutionEngine({ socketPath: endpoint.socketPath });
  t.after(async () => {
    await eng.shutdown();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    endpoint.cleanup();
  });

  const rejected = await eng.executeJob({
    language: 'cpp',
    sourceCode: 'int main(){return 0;}',
    testCases: [{ id: '1', stdin: '' }],
  });
  assert.equal(rejected.brokerUnavailable, true);
  assert.equal(rejected.cleanupFailed, false);

  mode = 'compile_timeout';
  const compiledTimeout = await eng.executeJob({
    language: 'cpp',
    sourceCode: 'int main(){return 0;}',
    testCases: [{ id: '1', stdin: '' }],
  });
  assert.ifError(compiledTimeout.error);
  assert.equal(compiledTimeout.status, 'CompilationTimeout');
  assert.equal(compiledTimeout.cleanupFailed, false);
});

test('Phase 11.1.7D.2 Section 1: Sequential status transitions (false->true->false & cleanup_failed), abort/shutdown during finish_job, control-disconnect fail-closed, and precomputedStatus injection rejection', async (t) => {
  // 1. Sequential getBrokerStatus() calls reflect readiness transitions & cleanup failure
  {
    let seqReady = false;
    let seqCleanupFailed = false;
    let statusCalls = 0;
    const h = createFakeBrokerHarness();
    const eng = createBrokerExecutionEngine({
      clientFactory: ({ channel }) => {
        const c = h.factory({ channel });
        const origGetStatus = c.getStatus.bind(c);
        c.getStatus = async (opts) => {
          statusCalls += 1;
          const r = await origGetStatus(opts);
          r.ready = seqReady;
          r.cleanup_failed = seqCleanupFailed;
          return r;
        };
        return c;
      },
    });
    const s1 = await eng.getBrokerStatus();
    assert.equal(s1.brokerReady, false);
    seqReady = true;
    const s2 = await eng.getBrokerStatus();
    assert.equal(s2.brokerReady, true);
    seqReady = false;
    seqCleanupFailed = true;
    const s3 = await eng.getBrokerStatus();
    assert.equal(s3.brokerReady, false);
    assert.equal(s3.cleanupFailed, true);
    assert.equal(statusCalls, 3);
    await eng.shutdown();
  }

  // 2. Abort & shutdown arriving during finish_job await finish_job without sending competing cancel_job
  {
    const h = createFakeBrokerHarness({ finishDelayMs: 60 });
    const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
    const ac = new AbortController();
    const jobPromise = eng.executeJob({
      language: 'python',
      sourceCode: 'print(1)',
      testCases: [{ id: '1', stdin: '' }],
    });
    // Wait until finish_job is in flight
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const sdPromise = eng.shutdown({ drainTimeoutMs: 1000 });
    const [jobRes, sdRes] = await Promise.all([jobPromise, sdPromise]);
    assert.equal(jobRes.cleanupFailed, false);
    assert.equal(sdRes.ok, true);
    assert.equal(h.calls.filter((c) => c.op === 'finish_job').length, 1);
    assert.equal(h.calls.filter((c) => c.op === 'cancel_job').length, 0);
  }

  // 3. Control-channel disconnect during shutdown with admitted job fails closed (ok:false)
  {
    let releasePhase;
    const gate = new Promise((r) => { releasePhase = r; });
    const h = createFakeBrokerHarness({
      onRunPhase: async (params) => {
        await gate;
        return {
          ok: true,
          job_id: params.jobId,
          phase: 'execute',
          phase_index: 0,
          status: 'Success',
          stdout: Buffer.from('1\n'),
          stderr: Buffer.alloc(0),
          duration_ms: 5,
          memory_peak_bytes: 65536,
          output_bytes: 2,
        };
      },
    });
    let ctrlRef = null;
    const eng = createBrokerExecutionEngine({
      clientFactory: (opts) => {
        const c = h.factory(opts);
        if (opts.channel === 'control') ctrlRef = c;
        return c;
      },
    });
    const jobP = eng.executeJob({
      language: 'python',
      sourceCode: 'print(1)',
      testCases: [{ id: '1', stdin: '' }],
    });
    await new Promise((r) => setTimeout(r, 25));
    ctrlRef.connected = false; // Control channel disappears mid-job!
    const sdRes = await eng.shutdown({ drainTimeoutMs: 500 });
    assert.equal(sdRes.ok, false);
    assert.equal(sdRes.cleanupFailed, true);
    releasePhase();
    await jobP.catch(() => {});
  }

  // 4. Contestant HTTP body cannot inject precomputedStatus to bypass output comparison
  {
    const h = createFakeBrokerHarness();
    const eng = createBrokerExecutionEngine({ clientFactory: h.factory });
    const app = createApp({
      brokerEngine: eng,
      isProduction: true,
      resourceProfile: 'azure-small',
      maxConcurrentJobs: 1,
      getSecret: () => TEST_SECRET,
      getStartupCleanupVerified: () => true,
    });
    const srv = await startTestApp(app);
    t.after(async () => {
      await eng.shutdown();
      await srv.close();
    });
    const res = await fetch(`${srv.baseUrl}/api/v1/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_SECRET}` },
      body: JSON.stringify({
        language: 'python',
        source_code: 'print(1)',
        test_cases: [
          { id: 'tc1', input: '', expected_output: 'WRONG', is_sample: true, precomputedStatus: 'Accepted' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, 'WrongAnswer');
    assert.equal(body.results[0].passed, false);
  }
});
