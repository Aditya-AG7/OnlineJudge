const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const { loadAndValidateConfig } = require('../config/env');
const { createRateLimiters } = require('../middleware/rateLimiters');
const {
  RunnerClientError,
  EVAL_MAX_DIAGNOSTIC_BYTES,
  EVAL_HARD_MAX_RESPONSE_BYTES,
  computeEvaluationBudget,
  computeExecutionDeadlineMs,
  createRunnerClient,
} = require('../services/runnerClient');
const { AdmissionError, createExecutionAdmission } = require('../services/executionAdmission');
const { createCompileController } = require('../controllers/compileController');
const { createSubmissionController, getSubmissionById } = require('../controllers/submissionController');
const { createApp } = require('../server');
const Problem = require('../models/Problem');
const TestCase = require('../models/TestCase');
const Submission = require('../models/Submission');
const SubmissionResult = require('../models/SubmissionResult');

// Reuse actual runner HTTP app with mocked sandbox executor for real HTTP contract integration
const { createApp: createRunnerApp } = require('../../runner/src/app');
const { RESULT_STATUS: RUNNER_RESULT_STATUS } = require('../../runner/src/executionEngine');

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
const RUNNER_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210';

async function withHttpServer(handlerOrApp, fn) {
  const server = typeof handlerOrApp.listen === 'function'
    ? await new Promise((resolve) => {
        const s = handlerOrApp.listen(0, '127.0.0.1', () => resolve(s));
      })
    : await new Promise((resolve) => {
        const s = http.createServer(handlerOrApp);
        s.listen(0, '127.0.0.1', () => resolve(s));
      });

  try {
    const { port } = server.address();
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeRes() {
  const headers = {};
  const listeners = new Map();
  const res = {
    statusCode: 200,
    body: null,
    writableEnded: false,
    headers,
    set(name, value) {
      headers[String(name).toLowerCase()] = value;
      return res;
    },
    on(evt, fn) {
      listeners.set(evt, fn);
    },
    off(evt) {
      listeners.delete(evt);
    },
    status(code) {
      this.statusCode = code;
      return {
        json: (payload) => {
          res.body = payload;
          res.writableEnded = true;
          return res;
        },
      };
    },
  };
  return res;
}

test('Phase 10.2 Runner Client, Admission Control & Execution Integration', async (t) => {
  const origJwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = TEST_SECRET;
  t.after(() => {
    if (origJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origJwtSecret;
  });

  await t.test('Legacy compiler utility is removed and runner config validation fails closed', () => {
    assert.equal(fs.existsSync(path.resolve(__dirname, '../utils/compiler.js')), false);

    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://oj.vercel.app',
      }),
      /RUNNER_API_SECRET/
    );

    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://oj.vercel.app',
        RUNNER_API_SECRET: 'replace-with-strong-shared-secret',
      }),
      /weak or placeholder/
    );

    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'development',
        JWT_SECRET: TEST_SECRET,
        RUNNER_API_SECRET: 'dev-secret',
        RUNNER_BASE_URL: 'http://runner:8080/api',
      }, { requireMongoUri: false }),
      /RUNNER_BASE_URL/
    );

    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'development',
        JWT_SECRET: TEST_SECRET,
        RUNNER_API_SECRET: 'dev-secret',
        RUNNER_MAX_QUEUE_SIZE: '0',
      }, { requireMongoUri: false }),
      /RUNNER_MAX_QUEUE_SIZE/
    );

    // Disabled execution mode allowed without runner secret
    const disabledCfg = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://oj.vercel.app',
      TRUSTED_PROXY_IPS: '172.30.240.10',
      EXECUTION_ENABLED: 'false',
    });
    assert.equal(disabledCfg.runnerConfig.enabled, false);
  });

  await t.test('Runner API client validates endpoints, auth, request IDs, redirects, bounded responses, errors, and never retries', async () => {
    let mode = 'ok-run';
    const seenRequests = [];

    await withHttpServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seenRequests.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          requestId: req.headers['x-request-id'],
          body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null,
        });

        if (mode === 'redirect') {
          res.writeHead(302, { Location: 'http://127.0.0.1:9999/evil' });
          res.end();
          return;
        }
        if (mode === 'auth-fail') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (mode === 'busy') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Runner concurrency capacity exhausted' }));
          return;
        }
        if (mode === 'bad-content-type') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('not json');
          return;
        }
        if (mode === 'malformed-schema') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'UnknownStatus' }));
          return;
        }
        if (mode === 'too-large') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(10 * 1024 * 1024),
          });
          res.end(JSON.stringify({ status: 'Success', stdout: 'a', stderr: '', compile_error: null, execution_time_ms: 1, memory_kb: 1 }));
          return;
        }
        if (mode === 'hang') {
          // Intentionally do not respond until timeout
          return;
        }
        if (mode === 'drop') {
          res.socket.destroy();
          return;
        }
        if (mode === 'ok-eval') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job_id: 'j-1',
            verdict: 'Accepted',
            compile: null,
            results: [{ id: 'tc1', status: 'Accepted', passed: true, stderr: '', execution_time_ms: 5, memory_kb: 512 }],
            summary: { total: 1, passed: 1 },
          }));
          return;
        }
        if (mode === 'eval-oversized-resp') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Length': String(EVAL_HARD_MAX_RESPONSE_BYTES + 1024),
          });
          res.end(JSON.stringify({ job_id: 'j', verdict: 'Accepted', results: [], summary: { total: 1, passed: 1 } }));
          return;
        }
        if (mode === 'eval-oversized-diag') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job_id: 'j-2',
            verdict: 'RuntimeError',
            compile: null,
            results: [{
              id: 'tc1',
              status: 'RuntimeError',
              passed: false,
              stderr: 'Z'.repeat(EVAL_MAX_DIAGNOSTIC_BYTES + 100),
              execution_time_ms: 5,
              memory_kb: 512,
            }],
            summary: { total: 1, passed: 0 },
          }));
          return;
        }
        if (mode === 'eval-unexpected-stdout') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            job_id: 'j-3',
            verdict: 'Accepted',
            compile: null,
            results: [{
              id: 'tc1',
              status: 'Accepted',
              passed: true,
              stdout: 'LEAKED_STDOUT',
              stderr: '',
              execution_time_ms: 5,
              memory_kb: 512,
            }],
            summary: { total: 1, passed: 1 },
          }));
          return;
        }
        if (mode === 'bad-400') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid request' }));
          return;
        }
        if (mode === 'internal-500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal runner error', status: 'InternalError' }));
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'Success',
          stdout: 'hello\n',
          stderr: '',
          compile_error: null,
          execution_time_ms: 12,
          memory_kb: 1024,
        }));
      });
    }, async (baseUrl) => {
      const client = createRunnerClient({ baseUrl, apiSecret: RUNNER_SECRET });

      // 1. Valid /run + unique X-Request-Id
      const r1 = await client.run({ language: 'python', source_code: 'print("hello")', stdin: '' });
      const r2 = await client.run({ language: 'python', source_code: 'print("hello")', stdin: '' });
      assert.equal(r1.status, 'Success');
      assert.equal(r1.stdout, 'hello\n');
      assert.equal(seenRequests[0].url, '/api/v1/run');
      assert.equal(seenRequests[0].auth, `Bearer ${RUNNER_SECRET}`);
      assert.ok(seenRequests[0].requestId);
      assert.notEqual(seenRequests[0].requestId, seenRequests[1].requestId);

      // 2. Valid /evaluate
      mode = 'ok-eval';
      const ev = await client.evaluate({
        language: 'python',
        source_code: 'print(42)',
        test_cases: [{ id: 'tc1', input: '', expected_output: '42' }],
      });
      assert.equal(ev.verdict, 'Accepted');
      assert.equal(seenRequests[2].url, '/api/v1/evaluate');

      // 3. Redirect rejected -> conservative uncertainCompletion=true
      mode = 'redirect';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_REDIRECT_BLOCKED' && err.uncertainCompletion === true
      );

      // 4. Auth failure -> no secret leak, no retry, uncertainCompletion=false (auth runs before admission)
      mode = 'auth-fail';
      const countBeforeAuth = seenRequests.length;
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_AUTH_FAILED' && err.uncertainCompletion === false && !err.message.includes(RUNNER_SECRET)
      );
      assert.equal(seenRequests.length, countBeforeAuth + 1);

      // 4b. Runner 400 validation failure -> uncertainCompletion=false
      mode = 'bad-400';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_BAD_REQUEST' && err.uncertainCompletion === false
      );

      // 5. Runner 503 busy -> no retry, uncertainCompletion=true (waits for runner status idle)
      mode = 'busy';
      const countBeforeBusy = seenRequests.length;
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_BUSY' && err.uncertainCompletion === true
      );
      assert.equal(seenRequests.length, countBeforeBusy + 1);

      // 5b. Runner 500 InternalError -> uncertainCompletion=true (cleanup state must be checked via /status)
      mode = 'internal-500';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_INTERNAL_ERROR' && err.uncertainCompletion === true
      );

      // 6. Content-Type & Schema & Size validations -> conservative uncertainCompletion=true
      mode = 'bad-content-type';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_MALFORMED_RESPONSE' && err.uncertainCompletion === true
      );

      mode = 'malformed-schema';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_MALFORMED_RESPONSE' && err.uncertainCompletion === true
      );

      mode = 'too-large';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_RESPONSE_TOO_LARGE' && err.uncertainCompletion === true
      );

      // 6b. Evaluate response size cap (4 MiB), 8 KiB diagnostic cap, and unexpected stdout rejection
      assert.equal(EVAL_HARD_MAX_RESPONSE_BYTES, 4 * 1024 * 1024);
      mode = 'eval-oversized-resp';
      await assert.rejects(
        () => client.evaluate({ language: 'python', source_code: 'print(1)', test_cases: [{ id: 'tc1', input: '', expected_output: '1' }] }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_RESPONSE_TOO_LARGE' && err.uncertainCompletion === true
      );
      mode = 'eval-oversized-diag';
      await assert.rejects(
        () => client.evaluate({ language: 'python', source_code: 'print(1)', test_cases: [{ id: 'tc1', input: '', expected_output: '1' }] }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_MALFORMED_RESPONSE' && err.uncertainCompletion === true
      );
      mode = 'eval-unexpected-stdout';
      await assert.rejects(
        () => client.evaluate({ language: 'python', source_code: 'print(1)', test_cases: [{ id: 'tc1', input: '', expected_output: '1' }] }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_MALFORMED_RESPONSE' && err.uncertainCompletion === true
      );

      // 7. Timeout -> uncertainCompletion=true, preserves requestId, no retry
      mode = 'hang';
      const countBeforeHang = seenRequests.length;
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }, { timeoutMs: 80 }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_TIMEOUT' && err.uncertainCompletion === true && Boolean(err.requestId)
      );
      assert.equal(seenRequests.length, countBeforeHang + 1);

      // 8. Mid-flight socket drop -> uncertainCompletion=true
      mode = 'drop';
      await assert.rejects(
        () => client.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
        (err) => err instanceof RunnerClientError && err.code === 'RUNNER_UNAVAILABLE' && err.uncertainCompletion === true
      );
    });

    // 9. Connection refused to closed local port -> uncertainCompletion=false (definitely never dispatched)
    const closedPort = await new Promise((resolve) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
    const deadClient = createRunnerClient({ baseUrl: `http://127.0.0.1:${closedPort}`, apiSecret: RUNNER_SECRET });
    await assert.rejects(
      () => deadClient.run({ language: 'python', source_code: 'print(1)', stdin: '' }),
      (err) => err instanceof RunnerClientError && err.code === 'RUNNER_UNAVAILABLE' && err.uncertainCompletion === false
    );
  });

  await t.test('Shared execution admission enforces FIFO, queue cap, queue timeout, per-user cap, abort cleanup, strict terminal recovery, startup policy, shutdown, and format coordination', async () => {
    let statusSnapshot = {
      status: 'ok',
      runner_instance_id: 'runner-inst-1',
      jobs_started: 1,
      startup_cleanup_verified: true,
      active_jobs: 0,
      cleanup_pending: true,
      cleanup_failed: false,
      accepting_jobs: false,
      recent_request_status: 'active',
    };

    const admission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      maxQueueSize: 3,
      queueTimeoutMs: 120,
      maxPerUserOutstanding: 1,
      recoveryPollIntervalMs: 25,
      recoveryMaxAttempts: 12,
      checkRunnerStatus: async ({ requestId } = {}) => ({
        ...statusSnapshot,
        recent_request_status: requestId ? statusSnapshot.recent_request_status : 'unknown',
      }),
    });

    // 1. Active execution blocks formatting; releasing execution allows formatting
    const lease1 = await admission.acquireExecution({ userId: 'u1' });
    assert.equal(admission.getStats().activeExecutionJobs, 1);
    assert.equal(admission.tryAcquireFormat(), false);

    // 2. Per-user outstanding limit (429)
    await assert.rejects(
      () => admission.acquireExecution({ userId: 'u1' }),
      (err) => err instanceof AdmissionError && err.statusCode === 429
    );

    // 3. FIFO queue ordering + queue capacity enforcement (3 queued max)
    const order = [];
    const p2 = admission.acquireExecution({ userId: 'u2' }).then((l) => { order.push('u2'); return l; });
    const p3Ac = new AbortController();
    const p3 = admission.acquireExecution({ userId: 'u3', abortSignal: p3Ac.signal }).catch((e) => e);
    const p4 = admission.acquireExecution({ userId: 'u4' }).then((l) => { order.push('u4'); return l; });

    assert.equal(admission.getStats().queuedExecutionJobs, 3);
    // 5th overall (4th queued) rejected immediately with 503 Retry-After
    await assert.rejects(
      () => admission.acquireExecution({ userId: 'u5' }),
      (err) => err instanceof AdmissionError && err.statusCode === 503 && err.retryAfterSeconds > 0
    );

    // Queued disconnect removes u3 without dispatching
    p3Ac.abort();
    const u3Err = await p3;
    assert.ok(u3Err instanceof AdmissionError && u3Err.code === 'QUEUE_CANCELLED');
    assert.equal(admission.getStats().queuedExecutionJobs, 2);

    // Release lease1 -> u2 acquires first (FIFO)
    lease1.release({ uncertainCompletion: false });
    const lease2 = await p2;
    assert.deepEqual(order, ['u2']);

    // Hold lease2 beyond u4's queueTimeoutMs (120ms) -> u4 times out
    const u4Outcome = await p4.catch((e) => e);
    assert.ok(u4Outcome instanceof AdmissionError && u4Outcome.code === 'QUEUE_TIMEOUT');
    lease2.release({ uncertainCompletion: false });
    assert.equal(admission.getStats().activeExecutionJobs, 0);

    // 4. Active formatting blocks execution dispatch until format finishes
    assert.equal(admission.tryAcquireFormat(), true);
    let dispatchedWhileFormatting = false;
    const queuedDuringFormat = admission.acquireExecution({ userId: 'u6' }).then((l) => {
      dispatchedWhileFormatting = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(dispatchedWhileFormatting, false);
    admission.releaseFormat();
    const lease6 = await queuedDuringFormat;
    assert.equal(dispatchedWhileFormatting, true);

    // Regression 3 & 5 & 8: Active never recovers; formatting blocked; matching 'completed' + clean idleness recovers
    statusSnapshot = {
      status: 'ok',
      runner_instance_id: 'runner-inst-1',
      jobs_started: 1,
      startup_cleanup_verified: true,
      active_jobs: 0, // even if snapshot reports 0 active_jobs, recent_request_status='active' must NEVER clear
      cleanup_pending: false,
      cleanup_failed: false,
      accepting_jobs: true,
      recent_request_status: 'active',
    };
    lease6.release({ uncertainCompletion: true, requestId: 'req-uncertain-1' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(admission.getStats().runnerUncertain, true);
    assert.equal(admission.getStats().activeExecutionJobs, 1);
    assert.equal(admission.tryAcquireFormat(), false);

    statusSnapshot.recent_request_status = 'completed';
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(admission.getStats().activeExecutionJobs, 0);
    assert.equal(admission.getStats().runnerUncertain, false);

    // Regression 4: Matching 'rejected' + clean idleness permits recovery
    const leaseRej = await admission.acquireExecution({ userId: 'u-rej' });
    statusSnapshot.recent_request_status = 'rejected';
    leaseRej.release({ uncertainCompletion: true, requestId: 'req-rej-1' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(admission.getStats().runnerUncertain, false);
    assert.equal(admission.getStats().activeExecutionJobs, 0);

    // Regression 1 & 7: 'unknown' MUST NOT recover across multiple clean idle snapshots, and latches intervention on exhaustion
    let unknownIdlePolls = 0;
    const unknownAdmission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      recoveryPollIntervalMs: 20,
      recoveryMaxAttempts: 5,
      checkRunnerStatus: async () => {
        unknownIdlePolls += 1;
        return {
          status: 'ok',
          runner_instance_id: 'runner-inst-u',
          jobs_started: 1,
          startup_cleanup_verified: true,
          active_jobs: 0,
          cleanup_pending: false,
          cleanup_failed: false,
          accepting_jobs: true,
          recent_request_status: 'unknown',
        };
      },
    });
    const unkLease = await unknownAdmission.acquireExecution({ userId: 'u-unk' });
    unkLease.release({ uncertainCompletion: true, requestId: 'req-unk-1' });
    await new Promise((r) => setTimeout(r, 85));
    // Multiple clean idle polls with 'unknown' have occurred; recovery must still remain blocked
    assert.ok(unknownIdlePolls >= 3);
    assert.equal(unknownAdmission.getStats().runnerUncertain, true);
    assert.equal(unknownAdmission.tryAcquireFormat(), false);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(unknownIdlePolls, 5);
    assert.equal(unknownAdmission.getStats().interventionRequired, true);
    assert.equal(unknownAdmission.tryAcquireFormat(), false);
    unknownAdmission.beginShutdown();

    // Missing requestId after uncertain dispatch fails closed immediately requiring intervention
    const missingIdAdmission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      checkRunnerStatus: async () => {
        throw new Error('Should not even poll when requestId is missing');
      },
    });
    const mLease = await missingIdAdmission.acquireExecution({ userId: 'u-miss' });
    mLease.release({ uncertainCompletion: true, requestId: null });
    assert.equal(missingIdAdmission.getStats().interventionRequired, true);
    assert.equal(missingIdAdmission.tryAcquireFormat(), false);
    missingIdAdmission.beginShutdown();

    // Regression 2: Delayed request sees clean idle ('unknown') snapshots, then becomes 'active', keeping execution + format blocked until 'completed'
    let delayedSeq = 0;
    const delayedStates = ['unknown', 'unknown', 'active', 'active', 'completed'];
    const delayedRaceAdmission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      recoveryPollIntervalMs: 20,
      recoveryMaxAttempts: 10,
      checkRunnerStatus: async () => {
        const state = delayedStates[Math.min(delayedSeq, delayedStates.length - 1)];
        delayedSeq += 1;
        return {
          status: 'ok',
          runner_instance_id: 'runner-inst-del',
          jobs_started: state === 'unknown' ? 0 : 1,
          startup_cleanup_verified: true,
          active_jobs: state === 'active' ? 1 : 0,
          cleanup_pending: false,
          cleanup_failed: false,
          accepting_jobs: state !== 'active',
          recent_request_status: state,
        };
      },
    });
    const dLease = await delayedRaceAdmission.acquireExecution({ userId: 'u-delayed' });
    dLease.release({ uncertainCompletion: true, requestId: 'req-delayed-1' });
    // After 3 polls ('unknown', 'unknown', 'active'), still blocked for both execution and format
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(delayedRaceAdmission.getStats().runnerUncertain, true);
    assert.equal(delayedRaceAdmission.tryAcquireFormat(), false);
    await assert.rejects(
      () => delayedRaceAdmission.acquireExecution({ userId: 'u-delayed-2' }),
      (err) => err instanceof AdmissionError && err.code === 'RUNNER_RECOVERING'
    );
    // Once delayed job reaches 'completed' + clean idleness, recovers safely
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(delayedRaceAdmission.getStats().runnerUncertain, false);
    assert.equal(delayedRaceAdmission.tryAcquireFormat(), true);
    delayedRaceAdmission.releaseFormat();
    delayedRaceAdmission.beginShutdown();

    // Regression 6: Cleanup failure immediately requires intervention and stops polling
    let failPollCount = 0;
    const failAdmission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      recoveryPollIntervalMs: 25,
      recoveryMaxAttempts: 10,
      checkRunnerStatus: async () => {
        failPollCount += 1;
        return {
          status: 'unavailable',
          runner_instance_id: 'runner-inst-f',
          jobs_started: 1,
          startup_cleanup_verified: true,
          active_jobs: 0,
          cleanup_pending: false,
          cleanup_failed: true,
          accepting_jobs: false,
          recent_request_status: 'cleanup_failed',
        };
      },
    });
    const fLease = await failAdmission.acquireExecution({ userId: 'u-fail' });
    fLease.release({ uncertainCompletion: true, requestId: 'req-fail' });
    await new Promise((r) => setTimeout(r, 80));
    const pollsAtLatch = failPollCount;
    assert.equal(failAdmission.getStats().interventionRequired, true);
    assert.equal(failAdmission.tryAcquireFormat(), false);
    await assert.rejects(
      () => failAdmission.acquireExecution({ userId: 'u-fail-2' }),
      (err) => err instanceof AdmissionError && err.code === 'RUNNER_INTERVENTION_REQUIRED'
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(failPollCount, pollsAtLatch, 'Polling must stop once cleanup failure latches interventionRequired');

    // Regression 9: Independent backend restart cannot bypass unresolved prior runner state (even when idle now!)
    const indRestartAdmission = createExecutionAdmission({
      maxConcurrentJobs: 1,
      recoveryPollIntervalMs: 20,
      recoveryMaxAttempts: 5,
      checkRunnerStatus: async () => ({
        status: 'ok',
        runner_instance_id: 'old-longlived-runner',
        jobs_started: 3, // Prior backend process ran jobs here; idle snapshots cannot rule out delayed old requests!
        startup_cleanup_verified: true,
        active_jobs: 0,
        cleanup_pending: false,
        cleanup_failed: false,
        accepting_jobs: true,
        recent_request_status: 'unknown',
      }),
    });
    const indInit = await indRestartAdmission.verifyStartupRunnerState();
    assert.equal(indInit.ready, false);
    assert.equal(indInit.state, 'intervention_required');
    assert.equal(indRestartAdmission.getStats().interventionRequired, true);
    assert.equal(indRestartAdmission.tryAcquireFormat(), false);
    await assert.rejects(
      () => indRestartAdmission.acquireExecution({ userId: 'u-ind' }),
      (err) => err instanceof AdmissionError && err.code === 'RUNNER_INTERVENTION_REQUIRED'
    );
    indRestartAdmission.beginShutdown();

    // Regression 10: Coordinated clean startup succeeds ONLY when jobs_started === 0 && startup_cleanup_verified === true && idle
    const cleanRunnerApp = createRunnerApp({
      getSecret: () => RUNNER_SECRET,
      runnerInstanceId: 'clean-runner-epoch-1',
      startupCleanupVerified: true,
      maxConcurrentJobs: 1,
      executeJob: async () => ({ status: RUNNER_RESULT_STATUS.SUCCESS, compile: null, executions: [] }),
    });
    await withHttpServer(cleanRunnerApp, async (cleanRunnerUrl) => {
      const cleanClient = createRunnerClient({ baseUrl: cleanRunnerUrl, apiSecret: RUNNER_SECRET });
      const coordAdmission = createExecutionAdmission({
        maxConcurrentJobs: 1,
        checkRunnerStatus: ({ requestId } = {}) => cleanClient.getStatus({ requestId }),
      });
      const coordState = await coordAdmission.verifyStartupRunnerState();
      assert.equal(coordState.ready, true);
      assert.equal(coordState.state, 'clean_startup');
      assert.equal(coordAdmission.getStats().boundRunnerInstanceId, 'clean-runner-epoch-1');
      assert.equal(coordAdmission.tryAcquireFormat(), true);
      coordAdmission.releaseFormat();
      const coordLease = await coordAdmission.acquireExecution({ userId: 'u-coord' });
      coordLease.release({ uncertainCompletion: false });
      coordAdmission.beginShutdown();
    });

    // 6. Shutdown cancels queued requests and rejects new ones
    const lease8 = await admission.acquireExecution({ userId: 'u8' });
    const p9 = admission.acquireExecution({ userId: 'u9' }).catch((e) => e);
    admission.beginShutdown();
    const u9Err = await p9;
    assert.ok(u9Err instanceof AdmissionError && u9Err.code === 'SHUTTING_DOWN');
    await assert.rejects(
      () => admission.acquireExecution({ userId: 'u10' }),
      (err) => err instanceof AdmissionError && err.code === 'SHUTTING_DOWN'
    );
    lease8.release({ uncertainCompletion: false });
  });

  await t.test('End-to-end backend -> real Runner HTTP app supports all 5 languages, verdict mapping, rate limits, and hidden TC protection', async () => {
    const runnerRequests = [];
    const runnerApp = createRunnerApp({
      getSecret: () => RUNNER_SECRET,
      maxConcurrentJobs: 1,
      executeJob: async ({ language, sourceCode, testCases, executionLimitsOverride }) => {
        runnerRequests.push({ language, sourceCode, testCases, executionLimitsOverride });

        if (sourceCode.includes('TRIGGER_CE')) {
          return {
            status: RUNNER_RESULT_STATUS.COMPILE_ERROR,
            compile: { status: RUNNER_RESULT_STATUS.COMPILE_ERROR, durationMs: 12, memoryPeakBytes: 1024, stdout: '', stderr: 'syntax error' },
            executions: [],
          };
        }
        if (sourceCode.includes('TRIGGER_COMP_TIMEOUT')) {
          return {
            status: RUNNER_RESULT_STATUS.COMPILATION_TIMEOUT,
            compile: { status: RUNNER_RESULT_STATUS.COMPILATION_TIMEOUT, durationMs: 15000, memoryPeakBytes: 1024, stdout: '', stderr: '' },
            executions: [],
          };
        }
        if (sourceCode.includes('TRIGGER_TLE')) {
          return {
            status: RUNNER_RESULT_STATUS.TIME_LIMIT_EXCEEDED,
            compile: null,
            executions: testCases.map((tc) => ({
              id: tc.id,
              status: RUNNER_RESULT_STATUS.TIME_LIMIT_EXCEEDED,
              stdout: '',
              stderr: '',
              durationMs: 2001,
              memoryPeakBytes: 2048,
            })),
          };
        }
        if (sourceCode.includes('TRIGGER_MLE')) {
          return {
            status: RUNNER_RESULT_STATUS.MEMORY_LIMIT_EXCEEDED,
            compile: null,
            executions: testCases.map((tc) => ({
              id: tc.id,
              status: RUNNER_RESULT_STATUS.MEMORY_LIMIT_EXCEEDED,
              stdout: '',
              stderr: 'killed',
              durationMs: 40,
              memoryPeakBytes: 134217728,
            })),
          };
        }
        if (sourceCode.includes('TRIGGER_OLE')) {
          return {
            status: RUNNER_RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED,
            compile: null,
            executions: testCases.map((tc) => ({
              id: tc.id,
              status: RUNNER_RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED,
              stdout: 'spam',
              stderr: '',
              durationMs: 25,
              memoryPeakBytes: 4096,
            })),
          };
        }
        if (sourceCode.includes('TRIGGER_RE')) {
          return {
            status: RUNNER_RESULT_STATUS.RUNTIME_ERROR,
            compile: null,
            executions: testCases.map((tc) => ({
              id: tc.id,
              status: RUNNER_RESULT_STATUS.RUNTIME_ERROR,
              stdout: '',
              stderr: 'LEAK_CHECK_STDERR',
              durationMs: 15,
              memoryPeakBytes: 4096,
            })),
          };
        }
        if (sourceCode.includes('TRIGGER_INFRA_ERR')) {
          return {
            status: RUNNER_RESULT_STATUS.INTERNAL_ERROR,
            compile: null,
            executions: [],
          };
        }
        if (sourceCode.includes('TRIGGER_WA')) {
          return {
            status: RUNNER_RESULT_STATUS.SUCCESS,
            compile: null,
            executions: testCases.map((tc) => ({
              id: tc.id,
              status: RUNNER_RESULT_STATUS.SUCCESS,
              stdout: 'wrong-answer\n',
              stderr: '',
              durationMs: 8,
              memoryPeakBytes: 2048,
            })),
          };
        }

        return {
          status: RUNNER_RESULT_STATUS.SUCCESS,
          compile: ['c', 'cpp', 'java'].includes(language)
            ? { status: RUNNER_RESULT_STATUS.SUCCESS, durationMs: 30, memoryPeakBytes: 4096, stdout: '', stderr: '' }
            : null,
          executions: testCases.map((tc) => ({
            id: tc.id,
            status: RUNNER_RESULT_STATUS.SUCCESS,
            stdout: tc.stdin ? `echo:${tc.stdin}` : '42\n',
            stderr: '',
            durationMs: 7,
            memoryPeakBytes: 2048,
          })),
        };
      },
    });

    const origProblemFindOne = Problem.findOne;
    const origTestCaseFind = TestCase.find;
    const origTestCaseCount = TestCase.countDocuments;
    const origSubmissionCreate = Submission.create;
    const origSubmissionFindById = Submission.findById;
    const origResultCreate = SubmissionResult.create;
    const origResultFind = SubmissionResult.find;

    let sampleCases = [
      { _id: 'tc-sample-1', input: 'SAMPLE_IN', output: 'echo:SAMPLE_IN', is_sample: true },
      { _id: 'tc-hidden-1', input: 'SECRET_HIDDEN_INPUT', output: 'echo:SECRET_HIDDEN_INPUT', is_sample: false },
    ];
    const savedSubmissions = [];
    const savedResults = [];

    Problem.findOne = async () => ({
      _id: '507f1f77bcf86cd799439011',
      title: 'Sum',
      time_limit_ms: 2000,
      memory_limit_kb: 262144,
      is_deleted: false,
    });
    TestCase.find = () => ({
      sort: async () => sampleCases,
    });
    TestCase.countDocuments = async () => sampleCases.length;
    Submission.create = async (doc) => {
      const created = {
        _id: `sub-${savedSubmissions.length + 1}`,
        submitted_at: new Date(),
        ...doc,
        toObject() {
          return { ...this };
        },
      };
      savedSubmissions.push(created);
      return created;
    };
    SubmissionResult.create = async (doc) => {
      const created = {
        _id: `res-${savedResults.length + 1}`,
        ...doc,
        toObject() {
          return { ...this };
        },
      };
      savedResults.push(created);
      return created;
    };

    try {
      await withHttpServer(runnerApp, async (runnerUrl) => {
        const config = loadAndValidateConfig({
          NODE_ENV: 'development',
          JWT_SECRET: TEST_SECRET,
          RUNNER_BASE_URL: runnerUrl,
          RUNNER_API_SECRET: RUNNER_SECRET,
          RUNNER_MAX_CONCURRENT_JOBS: '1',
        }, { requireMongoUri: false });

        const rateLimiters = createRateLimiters({
          generalWindowMs: 60_000,
          generalMax: 200,
          authWindowMs: 60_000,
          authMax: 10,
          aiHintWindowMs: 60_000,
          aiHintMax: 5,
          formatWindowMs: 60_000,
          formatMax: 10,
          runWindowMs: 60_000,
          runMax: 25,
          submitWindowMs: 60_000,
          submitMax: 12,
        });

        const backendApp = createApp({ config, rateLimiters, isDBConnected: () => true });
        const userToken = jwt.sign({ id: 'e2e-user-1', username: 'e2e', type: 'user' }, TEST_SECRET);
        const rateUserToken = jwt.sign({ id: 'e2e-rate-user', username: 'rateu', type: 'user' }, TEST_SECRET);

        await withHttpServer(backendApp, async (backendUrl) => {
          // 1. All 5 languages + 'js' alias work via POST /run and normalize properly; client limits ignored
          for (const lang of ['c', 'cpp', 'java', 'python', 'javascript', 'js']) {
            const r = await fetch(`${backendUrl}/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
              body: JSON.stringify({
                language: lang,
                source_code: `// code ${lang}`,
                input: 'hello',
                limits: { timeout_ms: 999999, memory_limit_kb: 9999999 },
              }),
            });
            assert.equal(r.status, 200, `Expected 200 for /run ${lang}`);
            const body = await r.json();
            assert.equal(body.status, 'Success');
            assert.equal(body.output, 'echo:hello');
          }

          // Verify Java +1000ms offset applied (6000ms on /run) and 'js' mapped to 'javascript'
          const javaReq = runnerRequests.find((r) => r.language === 'java');
          assert.equal(javaReq.executionLimitsOverride.deadlineMs, 6000);
          assert.ok(runnerRequests.some((r) => r.language === 'javascript'));

          // 2. Run error & limit mappings
          for (const [marker, expectedStatus] of [
            ['TRIGGER_CE', 'CompileError'],
            ['TRIGGER_COMP_TIMEOUT', 'CompileError'],
            ['TRIGGER_TLE', 'TimeLimitExceeded'],
            ['TRIGGER_MLE', 'MemoryLimitExceeded'],
            ['TRIGGER_OLE', 'OutputLimitExceeded'],
            ['TRIGGER_RE', 'RuntimeError'],
          ]) {
            const r = await fetch(`${backendUrl}/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
              body: JSON.stringify({ language: 'cpp', source_code: marker, input: '' }),
            });
            assert.equal(r.status, 200);
            assert.equal((await r.json()).status, expectedStatus);
          }

          // 3. Valid Submit across languages -> Accepted + hidden test case info protected
          const subRes = await fetch(`${backendUrl}/submissions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              problem_id: '507f1f77bcf86cd799439011',
              language: 'cpp',
              source_code: 'int main(){return 0;}',
            }),
          });
          assert.equal(subRes.status, 201);
          const subJson = await subRes.json();
          assert.equal(subJson.status, 'Accepted');
          assert.equal(subJson.total_test_cases, 2);
          const hiddenEntry = subJson.results.find((r) => r.testcase.is_sample === false);
          assert.ok(hiddenEntry);
          assert.equal(hiddenEntry.testcase.input, undefined);
          assert.equal(hiddenEntry.testcase.output, undefined);
          assert.equal(hiddenEntry.stdout, undefined);

          // 4. RuntimeError with stderr on hidden TC: stderr MUST be redacted!
          const reSub = await fetch(`${backendUrl}/submissions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              problem_id: '507f1f77bcf86cd799439011',
              language: 'python',
              source_code: 'TRIGGER_RE',
            }),
          });
          assert.equal(reSub.status, 201);
          const reJson = await reSub.json();
          assert.equal(reJson.status, 'RuntimeError');
          const reSample = reJson.results.find((r) => r.testcase.is_sample === true);
          const reHidden = reJson.results.find((r) => r.testcase.is_sample === false);
          assert.equal(reSample.stderr, 'LEAK_CHECK_STDERR');
          assert.equal(reHidden.stderr, '');
          assert.doesNotMatch(JSON.stringify(reJson), /SECRET_HIDDEN_INPUT/);

          // Also verify GET /submissions/:id redacts hidden stderr
          Submission.findById = () => ({
            populate() { return this; },
            then(resolve) {
              return resolve({
                _id: 'sub-re',
                user: { _id: 'e2e-user-1' },
                problem: { _id: '507f1f77bcf86cd799439011' },
                status: 'RuntimeError',
                toObject() { return { ...this }; },
              });
            },
          });
          SubmissionResult.find = () => ({
            populate: async () => [
              {
                _id: 'r-h',
                stderr: 'OLD_RAW_HIDDEN_STDERR',
                testcase: { _id: 'tc-hidden-1', input: 'SECRET', output: 'OUT', is_sample: false },
                toObject() { return { ...this, testcase: { ...this.testcase } }; },
              },
            ],
          });
          const getSubRes = makeRes();
          await getSubmissionById({ params: { id: '507f1f77bcf86cd799439099' }, user: { id: 'e2e-user-1', type: 'user' } }, getSubRes);
          assert.equal(getSubRes.statusCode, 200);
          assert.equal(getSubRes.body.results[0].stderr, '');
          assert.equal(getSubRes.body.results[0].testcase.input, undefined);

          // 5. Submit verdict mappings: WA, TLE, MLE, OLE, CE
          for (const [marker, expectedStatus] of [
            ['TRIGGER_WA', 'WrongAnswer'],
            ['TRIGGER_TLE', 'TimeLimitExceeded'],
            ['TRIGGER_MLE', 'RuntimeError'],
            ['TRIGGER_OLE', 'RuntimeError'],
            ['TRIGGER_CE', 'CompileError'],
          ]) {
            const s = await fetch(`${backendUrl}/submissions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
              body: JSON.stringify({
                problem_id: '507f1f77bcf86cd799439011',
                language: 'cpp',
                source_code: marker,
              }),
            });
            assert.equal(s.status, 201);
            assert.equal((await s.json()).status, expectedStatus);
          }

          // 6. Infrastructure InternalError MUST NOT persist a Submission
          const countBeforeInfra = savedSubmissions.length;
          const infraRes = await fetch(`${backendUrl}/submissions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              problem_id: '507f1f77bcf86cd799439011',
              language: 'cpp',
              source_code: 'TRIGGER_INFRA_ERR',
            }),
          });
          assert.equal(infraRes.status, 503);
          assert.equal(savedSubmissions.length, countBeforeInfra);
          // Wait for authenticated /api/v1/status probe to confirm clean completion of InternalError request
          await new Promise((r) => setTimeout(r, 120));

          // 7. Zero test cases rejected with 400
          const savedCasesBackup = sampleCases;
          sampleCases = [];
          const zeroTcRes = await fetch(`${backendUrl}/submissions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({
              problem_id: '507f1f77bcf86cd799439011',
              language: 'cpp',
              source_code: 'int main(){}',
            }),
          });
          assert.equal(zeroTcRes.status, 400);
          sampleCases = savedCasesBackup;

          // 8. Invalid problem ID -> 400, unsupported language -> 400
          assert.equal(
            (await fetch(`${backendUrl}/submissions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
              body: JSON.stringify({ problem_id: 'not-an-id', language: 'cpp', source_code: 'int main(){}' }),
            })).status,
            400
          );
          assert.equal(
            (await fetch(`${backendUrl}/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
              body: JSON.stringify({ language: 'rust', source_code: 'fn main(){}' }),
            })).status,
            400
          );

          // 9. Execution-specific rate limiters execute after requireAuth & before JSON body parsing
          const tightLimiters = createRateLimiters({
            generalWindowMs: 60_000,
            generalMax: 100,
            authWindowMs: 60_000,
            authMax: 10,
            aiHintWindowMs: 60_000,
            aiHintMax: 5,
            formatWindowMs: 60_000,
            formatMax: 10,
            runWindowMs: 60_000,
            runMax: 1,
            submitWindowMs: 60_000,
            submitMax: 1,
          });
          const tightApp = createApp({ config, rateLimiters: tightLimiters, isDBConnected: () => true });
          await withHttpServer(tightApp, async (tightUrl) => {
            const rOk = await fetch(`${tightUrl}/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rateUserToken}` },
              body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
            });
            assert.equal(rOk.status, 200);

            // 2nd run has malformed JSON -> must return 429 before body parsing
            const r429 = await fetch(`${tightUrl}/run`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rateUserToken}` },
              body: '{broken',
            });
            assert.equal(r429.status, 429);

            const sOk = await fetch(`${tightUrl}/submissions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rateUserToken}` },
              body: JSON.stringify({ problem_id: '507f1f77bcf86cd799439011', language: 'python', source_code: 'print(1)' }),
            });
            assert.equal(sOk.status, 201);

            const s429 = await fetch(`${tightUrl}/submissions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rateUserToken}` },
              body: '{broken',
            });
            assert.equal(s429.status, 429);
          });
          // 10. Custom /run stdin UTF-8 byte boundary (256 KiB allowed, 256 KiB + 1 byte rejected 413 before admission)
          const stdinAllowed = 'अ'.repeat(Math.floor((256 * 1024) / 3)); // <= 256 KiB UTF-8
          const rAllowedStdin = await fetch(`${backendUrl}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({ language: 'python', source_code: 'print(1)', input: stdinAllowed }),
          });
          assert.equal(rAllowedStdin.status, 200);

          const requestsBeforeOversizeStdin = runnerRequests.length;
          const stdinOversized = 'अ'.repeat(Math.floor((256 * 1024) / 3) + 1); // 256 KiB + 2 bytes (> 256 KiB)
          const rOversizedStdin = await fetch(`${backendUrl}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({ language: 'python', source_code: 'print(1)', input: stdinOversized }),
          });
          assert.equal(rOversizedStdin.status, 413);
          assert.equal(runnerRequests.length, requestsBeforeOversizeStdin, 'Oversized stdin must be rejected before runner dispatch');

          // 11. Wait briefly so status probe clears after TRIGGER_INFRA_ERR, then verify healthy recovery
          await new Promise((r) => setTimeout(r, 120));
          const recoveredAfterInfra = await fetch(`${backendUrl}/run`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
            body: JSON.stringify({ language: 'python', source_code: 'print(1)', input: '' }),
          });
          assert.equal(recoveredAfterInfra.status, 200);
        });
      });

      // 12. EXECUTION_ENABLED=false returns 503 on both /run and /submissions without contacting runner
      const disabledRun = createCompileController({ executionEnabled: false });
      const dRunRes = makeRes();
      await disabledRun({ user: { id: 'u1' }, body: { language: 'python', source_code: 'print(1)' } }, dRunRes);
      assert.equal(dRunRes.statusCode, 503);

      const disabledSub = createSubmissionController({ executionEnabled: false });
      const dSubRes = makeRes();
      await disabledSub({ user: { id: 'u1' }, body: { problem_id: '507f1f77bcf86cd799439011', language: 'python', source_code: 'print(1)' } }, dSubRes);
      assert.equal(dSubRes.statusCode, 503);

      // 13. Evaluation deadline budget validation (within budget, exact boundary, exceeding budget rejected pre-admission)
      const exactBudgetTest = computeEvaluationBudget({
        language: 'python',
        testCaseCount: 32,
        perTestTimeoutMs: 5000,
        maxEvalTimeoutMs: 180_000,
      });
      // 0 + 32*5000 + 3000 + 32*500 = 179,000 <= 180,000
      assert.equal(exactBudgetTest.requiredHttpDeadlineMs, 179_000);
      assert.equal(exactBudgetTest.runnerJobDeadlineMs, 177_000);
      assert.equal(exactBudgetTest.withinBudget, true);

      const atBoundaryTest = computeEvaluationBudget({
        language: 'java',
        testCaseCount: 15,
        perTestTimeoutMs: 10000,
        maxEvalTimeoutMs: 180_000,
      });
      // compile 15000 + 15*10000 + 3000 + 15*500 = 175,500
      assert.equal(atBoundaryTest.withinBudget, true);

      const overBudget = computeEvaluationBudget({
        language: 'cpp',
        testCaseCount: 40,
        perTestTimeoutMs: 5000,
        maxEvalTimeoutMs: 180_000,
      });
      assert.equal(overBudget.withinBudget, false);
      assert.equal(overBudget.requiredHttpDeadlineMs, 15_000 + 40 * 5000 + 3000 + 40 * 500);

      // Controller rejects problem exceeding execution budget BEFORE admission & WITHOUT persisting submission
      let admissionCalledForOverBudget = false;
      const budgetSpyAdmission = {
        async acquireExecution() {
          admissionCalledForOverBudget = true;
          throw new Error('Should not acquire admission');
        },
      };
      sampleCases = Array.from({ length: 40 }, (_, i) => ({
        _id: `tc-budget-${i}`,
        input: '1',
        output: '1',
        is_sample: false,
      }));
      Problem.findOne = async () => ({
        _id: '507f1f77bcf86cd799439011',
        title: 'Heavy',
        time_limit_ms: 5000,
        memory_limit_kb: 262144,
        is_deleted: false,
      });
      const countBeforeBudgetReject = savedSubmissions.length;
      const budgetCtrl = createSubmissionController({
        runnerClient: { async evaluate() { throw new Error('Should not dispatch'); } },
        admission: budgetSpyAdmission,
        executionEnabled: true,
        maxEvalTimeoutMs: 180_000,
      });
      const budgetRes = makeRes();
      await budgetCtrl({
        user: { id: 'u-budget' },
        body: { problem_id: '507f1f77bcf86cd799439011', language: 'cpp', source_code: 'int main(){}' },
      }, budgetRes);
      assert.equal(budgetRes.statusCode, 400);
      assert.match(budgetRes.body.error, /budget/i);
      assert.equal(admissionCalledForOverBudget, false);
      assert.equal(savedSubmissions.length, countBeforeBudgetReject);

      // 14. Serialized JSON escaping expansion exceeding runner 16 MiB HTTP limit rejected BEFORE admission
      const escapedCharInput = '\u0001'.repeat(1_800_000); // 1.8 MB raw -> ~10.8 MB JSON
      sampleCases = [
        { _id: 'tc-esc-1', input: escapedCharInput, output: escapedCharInput, is_sample: false },
        { _id: 'tc-esc-2', input: escapedCharInput, output: '', is_sample: false },
      ];
      // Combined raw bytes = 5.4 MB (< 10 MiB raw cap), but JSON-escaped = ~32.4 MB (> 16 MiB HTTP body cap)
      const countBeforeEscapeReject = savedSubmissions.length;
      let admissionCalledForEscape = false;
      const escCtrl = createSubmissionController({
        runnerClient: { async evaluate() { throw new Error('Should not dispatch'); } },
        admission: {
          async acquireExecution() {
            admissionCalledForEscape = true;
            throw new Error('Should not acquire admission');
          },
        },
        executionEnabled: true,
      });
      const escRes = makeRes();
      await escCtrl({
        user: { id: 'u-esc' },
        body: { problem_id: '507f1f77bcf86cd799439011', language: 'cpp', source_code: 'int main(){}' },
      }, escRes);
      assert.equal(escRes.statusCode, 400);
      assert.match(escRes.body.error, /body size limit/i);
      assert.equal(admissionCalledForEscape, false);
      assert.equal(savedSubmissions.length, countBeforeEscapeReject);

      const evalDeadline = computeExecutionDeadlineMs({
        language: 'cpp',
        testCaseCount: 20,
        perTestTimeoutMs: 2000,
        maxEvalTimeoutMs: 180_000,
      });
      assert.equal(evalDeadline, 15_000 + 20 * 2000 + 3000 + 20 * 500);
    } finally {
      Problem.findOne = origProblemFindOne;
      TestCase.find = origTestCaseFind;
      TestCase.countDocuments = origTestCaseCount;
      Submission.create = origSubmissionCreate;
      Submission.findById = origSubmissionFindById;
      SubmissionResult.create = origResultCreate;
      SubmissionResult.find = origResultFind;
    }
  });

  await t.test('Host-native runner URL configuration validates and preserves coordinated clean-start and uncertain recovery', async () => {
    const prodConfig = loadAndValidateConfig(
      {
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://oj.vercel.app',
        TRUSTED_PROXY_IPS: '172.30.240.10',
        EXECUTION_ENABLED: 'true',
        RUNNER_BASE_URL: 'http://172.30.241.1:8080',
        RUNNER_API_SECRET: RUNNER_SECRET,
      },
      { requireMongoUri: true, requireRunnerConfig: true }
    );
    assert.equal(prodConfig.runnerConfig.baseUrl, 'http://172.30.241.1:8080');
    assert.equal(prodConfig.runnerConfig.enabled, true);

    let verified = false;
    const realRunner = createRunnerApp({
      getSecret: () => RUNNER_SECRET,
      getStartupCleanupVerified: () => verified,
      executeJob: async () => ({
        status: RUNNER_RESULT_STATUS.SUCCESS,
        compile: null,
        executions: [{ status: RUNNER_RESULT_STATUS.SUCCESS, stdout: 'OK', stderr: '', durationMs: 2, memoryPeakBytes: 1024 }],
      }),
    });

    await withHttpServer(realRunner, async (baseUrl) => {
      const client = createRunnerClient({ baseUrl, apiSecret: RUNNER_SECRET });
      const admission = createExecutionAdmission({
        maxConcurrentJobs: 1,
        maxQueueSize: 3,
        queueTimeoutMs: 5000,
        maxPerUserOutstanding: 1,
        recoveryPollIntervalMs: 50,
        recoveryMaxAttempts: 10,
        checkRunnerStatus: ({ requestId } = {}) => client.getStatus({ requestId }),
      });

      try {
        // Coordinated clean-start fails closed while runner startup cleanup is unverified
        const initialStartup = await admission.verifyStartupRunnerState();
        assert.deepEqual(initialStartup, { ready: false, state: 'awaiting_clean_startup' });
        assert.equal(admission.getStats().runnerUncertain, true);
        await assert.rejects(
          admission.acquireExecution({ userId: 'u-host-1' }),
          (err) => err instanceof AdmissionError && err.statusCode === 503
        );

        // Once host-native runner verifies startup cleanup, background sync clears runnerUncertain
        verified = true;
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(admission.getStats().runnerUncertain, false);
        const cleanStartup = await admission.verifyStartupRunnerState();
        assert.deepEqual(cleanStartup, { ready: true, state: 'clean_startup' });

        const lease = await admission.acquireExecution({ userId: 'u-host-1' });
        lease.release({ uncertainCompletion: true, requestId: 'unknown-req-id-1' });
        assert.equal(admission.getStats().runnerUncertain, true);

        const st = await client.getStatus({ requestId: 'unknown-req-id-1' });
        assert.equal(st.status, 'ok');
        assert.equal(st.startup_cleanup_verified, true);
        assert.equal(st.recent_request_status, 'unknown');
      } finally {
        admission.beginShutdown();
      }
    });
  });
});
