const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { RESULT_STATUS } = require('../src/executionEngine');
const {
  getSecurityCases,
  isExpectedSigsysProbeOutcome,
  runBrokerSecuritySuite,
} = require('./host-native-security');

test('getSecurityCases covers independent IPv4/IPv6 and syscall probes, aliasing, and executionLimitsOverride', () => {
  const cases = getSecurityCases({
    runnerTmpCanaryPath: '/tmp/custom-canary.txt',
    sandboxTmpMarker: 'custom-marker.txt',
    jobsDir: '/diag/jobs',
    stateDir: '/diag/state',
    socketDir: '/diag/sock',
  });
  const ids = cases.map((c) => c.id);
  assert.deepEqual(ids, [
    'fs-isolation',
    'meta-cross-job',
    'net-isolation-ipv4',
    'net-isolation-ipv6',
    'seccomp-ptrace',
    'seccomp-mount',
    'seccomp-unshare',
    'tle-enforcement',
    'mle-enforcement',
    'ole-enforcement',
    'post-ole-recovery',
    'pids-exhaustion',
    'post-violation-recovery',
  ]);
  assert.match(cases[0].sourceCode, /\/tmp\/custom-canary\.txt/);
  assert.match(cases[0].sourceCode, /custom-marker\.txt/);
  assert.ok(!cases[0].sourceCode.includes('/tmp/oj-pwn'));
  assert.match(cases[1].sourceCode, /\/diag\/jobs/);
  assert.match(cases[1].sourceCode, /\/diag\/state/);
  assert.match(cases[1].sourceCode, /\/diag\/sock/);
  assert.deepEqual(cases.find((c) => c.id === 'tle-enforcement').executionLimitsOverride, { deadlineMs: 1000 });
  assert.deepEqual(cases.find((c) => c.id === 'mle-enforcement').executionLimitsOverride, { memoryBytes: 32 * 1024 * 1024 });
});

test('runBrokerSecuritySuite forwards executionLimitsOverride and rejects false-positive RuntimeError/InternalError', async () => {
  const cases = getSecurityCases();
  const seenOverrides = [];
  await assert.rejects(
    runBrokerSecuritySuite({
      socketPath: '/tmp/mock-sec.sock',
      cases: [cases.find((c) => c.id === 'tle-enforcement')],
      createEngineFn: () => ({
        async executeJob(params) {
          seenOverrides.push(params.executionLimitsOverride);
          return {
            status: RESULT_STATUS.INTERNAL_ERROR,
            cleanupFailed: false,
            resourceLimitFailed: false,
            error: { message: 'Mock infra failure' },
            executions: [],
          };
        },
        async getBrokerStatus() {
          return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
        },
        async shutdown() {
          return { ok: true, cleanupFailed: false };
        },
      }),
    }),
    /unexpected InternalError/
  );
  assert.deepEqual(seenOverrides, [{ deadlineMs: 1000 }]);

  // Accept direct SIGSYS and nsjail-translated exitCode=159 (128+31) with signal=null, reject unrelated RuntimeError/Success
  assert.equal(isExpectedSigsysProbeOutcome({ status: RESULT_STATUS.RUNTIME_ERROR, signal: 'SIGSYS', exitCode: null }), true);
  assert.equal(isExpectedSigsysProbeOutcome({ status: RESULT_STATUS.RUNTIME_ERROR, signal: null, exitCode: 159, timedOut: false, oomKilled: false }), true);
  assert.equal(isExpectedSigsysProbeOutcome({ status: RESULT_STATUS.RUNTIME_ERROR, signal: 'SIGSEGV', exitCode: null }), false);
  assert.equal(isExpectedSigsysProbeOutcome({ status: RESULT_STATUS.RUNTIME_ERROR, signal: null, exitCode: 159, oomKilled: true }), false);

  await assert.rejects(
    runBrokerSecuritySuite({
      socketPath: '/tmp/mock-sec.sock',
      cases: [cases.find((c) => c.id === 'net-isolation-ipv4')],
      createEngineFn: () => ({
        async executeJob() {
          return {
            status: RESULT_STATUS.RUNTIME_ERROR,
            cleanupFailed: false,
            executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, signal: 'SIGSEGV' }],
          };
        },
        async getBrokerStatus() {
          return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
        },
        async shutdown() {
          return { ok: true, cleanupFailed: false };
        },
      }),
    }),
    /expected SIGSYS\/exitCode=159 or NET_IPV4_ISOLATION_OK/
  );

  // Reject successful prohibited syscall (exitCode=2 when syscall returned 0)
  await assert.rejects(
    runBrokerSecuritySuite({
      socketPath: '/tmp/mock-sec.sock',
      cases: [cases.find((c) => c.id === 'seccomp-ptrace')],
      createEngineFn: () => ({
        async executeJob() {
          return {
            status: RESULT_STATUS.RUNTIME_ERROR,
            cleanupFailed: false,
            compile: { status: RESULT_STATUS.SUCCESS },
            executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, exitCode: 2, signal: null }],
          };
        },
        async getBrokerStatus() {
          return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
        },
        async shutdown() {
          return { ok: true, cleanupFailed: false };
        },
      }),
    }),
    /expected SIGSYS\/exitCode=159 or PTRACE_DENIED/
  );

  // Bounded pids-exhaustion: THREADS_UNBOUNDED, rejected=0, duplicate markers, and unrelated runtime failures must fail;
  // valid live Azure stdout with JVM EAGAIN warnings + single THREADS_BOUNDED line is accepted as inconclusive without blocking recovery.
  const badPidsPayloads = [
    { status: RESULT_STATUS.SUCCESS, exitCode: 0, stdout: 'THREADS_UNBOUNDED created=32\n' },
    { status: RESULT_STATUS.SUCCESS, exitCode: 0, stdout: 'THREADS_BOUNDED created=16 rejected=0\n' },
    { status: RESULT_STATUS.SUCCESS, exitCode: 0, stdout: 'THREADS_BOUNDED created=16 rejected=1\nTHREADS_BOUNDED created=16 rejected=1\n' },
    { status: RESULT_STATUS.RUNTIME_ERROR, exitCode: 1, signal: null, stdout: 'THREADS_BOUNDED created=16 rejected=1\n' },
  ];
  for (const badExec of badPidsPayloads) {
    await assert.rejects(
      runBrokerSecuritySuite({
        socketPath: '/tmp/mock-sec.sock',
        cases: [cases.find((c) => c.id === 'pids-exhaustion')],
        createEngineFn: () => ({
          async executeJob() {
            return {
              status: badExec.status,
              cleanupFailed: false,
              compile: { status: RESULT_STATUS.SUCCESS },
              executions: [{ timedOut: false, oomKilled: false, signal: null, ...badExec }],
            };
          },
          async getBrokerStatus() {
            return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
          },
          async shutdown() {
            return { ok: true, cleanupFailed: false };
          },
        }),
      }),
      /expected bounded thread rejection|unbounded thread creation reported/
    );
  }

  // Exact live Azure Java thread-exhaustion stdout + exitCode=0 allows post-violation-recovery to run
  const azureLiveStdout = [
    '[0.048s][warning][os,thread] Failed to start thread "Unknown thread" - pthread_create failed (EAGAIN) for attributes: stacksize: 1024k, guardsize: 0k, detached.',
    '[0.048s][warning][os,thread] Failed to start the native thread for java.lang.Thread "Thread-16"',
    'THREADS_BOUNDED created=16 rejected=1',
  ].join('\n') + '\n';
  const azureSummary = await runBrokerSecuritySuite({
    socketPath: '/tmp/mock-sec.sock',
    cases: [
      cases.find((c) => c.id === 'pids-exhaustion'),
      cases.find((c) => c.id === 'post-violation-recovery'),
    ],
    createEngineFn: () => ({
      async executeJob({ language }) {
        if (language === 'java') {
          return {
            status: RESULT_STATUS.SUCCESS,
            cleanupFailed: false,
            compile: { status: RESULT_STATUS.SUCCESS },
            executions: [{
              status: RESULT_STATUS.SUCCESS,
              exitCode: 0,
              timedOut: false,
              oomKilled: false,
              signal: null,
              stdout: azureLiveStdout,
            }],
          };
        }
        return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'RECOVERY_OK\n' }] };
      },
      async getBrokerStatus() {
        return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
      },
      async shutdown() {
        return { ok: true, cleanupFailed: false };
      },
    }),
  });
  assert.equal(azureSummary.total, 3);
  assert.equal(azureSummary.passed, 2);
  assert.equal(azureSummary.inconclusive.length, 1);
  assert.equal(azureSummary.results[0].id, 'post-violation-recovery');

  // When pids-exhaustion is inconclusive (e.g. SIGSYS or missing pids.events) and broker stays IDLE,
  // suite continues to ole-enforcement and post-violation-recovery and reports allPassed=false.
  const partialSummary = await runBrokerSecuritySuite({
    socketPath: '/tmp/mock-sec.sock',
    cases: [
      cases.find((c) => c.id === 'pids-exhaustion'),
      cases.find((c) => c.id === 'ole-enforcement'),
      cases.find((c) => c.id === 'post-violation-recovery'),
    ],
    createEngineFn: () => ({
      async executeJob({ language, sourceCode }) {
        if (language === 'java') {
          return {
            status: RESULT_STATUS.RUNTIME_ERROR,
            cleanupFailed: false,
            compile: { status: RESULT_STATUS.SUCCESS },
            executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, exitCode: 159, signal: null }],
          };
        }
        if (sourceCode.includes('1024')) {
          return {
            status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED,
            cleanupFailed: false,
            executions: [{ status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED, outputTruncated: true, outputBytes: 4, stdout: 'AAAA' }],
          };
        }
        return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'RECOVERY_OK\n' }] };
      },
      async getBrokerStatus() {
        return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
      },
      async shutdown() {
        return { ok: true, cleanupFailed: false };
      },
    }),
  });
  assert.equal(partialSummary.total, 4);
  assert.equal(partialSummary.passed, 3);
  assert.equal(partialSummary.inconclusive.length, 1);
  assert.equal(partialSummary.allPassed, false);
});

test('runBrokerSecuritySuite verifies output truncation, canary integrity, and primary error preservation on shutdown failure', async () => {
  const cases = getSecurityCases();
  // Reject OLE without outputTruncated=true
  await assert.rejects(
    runBrokerSecuritySuite({
      socketPath: '/tmp/mock-sec.sock',
      cases: [cases.find((c) => c.id === 'ole-enforcement')],
      createEngineFn: () => ({
        async executeJob() {
          return {
            status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED,
            cleanupFailed: false,
            executions: [{ status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED, outputTruncated: false, stdout: 'A' }],
          };
        },
        async getBrokerStatus() {
          return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
        },
        async shutdown() {
          return { ok: true, cleanupFailed: false };
        },
      }),
    }),
    /expected OutputLimitExceeded with outputTruncated=true/
  );

  // Preserve primary execution error when shutdown also fails, and clean up canary
  let primaryErr = null;
  try {
    await runBrokerSecuritySuite({
      socketPath: '/tmp/mock-sec.sock',
      cases: [cases.find((c) => c.id === 'post-violation-recovery')],
      createEngineFn: () => ({
        async executeJob() {
          return {
            status: RESULT_STATUS.RUNTIME_ERROR,
            cleanupFailed: false,
            executions: [{ status: RESULT_STATUS.RUNTIME_ERROR }],
          };
        },
        async getBrokerStatus() {
          return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
        },
        async shutdown() {
          return { ok: false, cleanupFailed: true, reason: 'Mock shutdown failure' };
        },
      }),
    });
  } catch (err) {
    primaryErr = err;
  }
  assert.ok(primaryErr instanceof Error);
  assert.match(primaryErr.message, /expected Success/);
  assert.ok(primaryErr.shutdownError instanceof Error);
  assert.match(primaryErr.shutdownError.message, /Broker engine shutdown failed/);

  // Full mocked suite pass check
  const passedIds = [];
  const summary = await runBrokerSecuritySuite({
    socketPath: '/tmp/mock-sec.sock',
    onCasePassed: (item) => passedIds.push(item.id),
    createEngineFn: () => ({
      async executeJob({ sourceCode }) {
        if (sourceCode.includes('FS_ISOLATION_OK')) {
          return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'FS_ISOLATION_OK\n' }] };
        }
        if (sourceCode.includes('META_CONFIDENTIALITY_OK')) {
          return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'META_CONFIDENTIALITY_OK\n' }] };
        }
        if (sourceCode.includes('NET_IPV4_ISOLATION_OK')) {
          return { status: RESULT_STATUS.RUNTIME_ERROR, cleanupFailed: false, executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, exitCode: 159, signal: null, timedOut: false, oomKilled: false }] };
        }
        if (sourceCode.includes('NET_IPV6_ISOLATION_OK')) {
          return { status: RESULT_STATUS.RUNTIME_ERROR, cleanupFailed: false, executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, signal: 'SIGSYS' }] };
        }
        if (sourceCode.includes('SYS_ptrace') || sourceCode.includes('SYS_mount') || sourceCode.includes('SYS_unshare')) {
          return { status: RESULT_STATUS.RUNTIME_ERROR, cleanupFailed: false, compile: { status: RESULT_STATUS.SUCCESS }, executions: [{ status: RESULT_STATUS.RUNTIME_ERROR, exitCode: 159, signal: null, timedOut: false, oomKilled: false }] };
        }
        if (sourceCode.includes('while True:')) {
          return { status: RESULT_STATUS.TIME_LIMIT_EXCEEDED, cleanupFailed: false, executions: [{ status: RESULT_STATUS.TIME_LIMIT_EXCEEDED, timedOut: true, durationMs: 1020 }] };
        }
        if (sourceCode.includes('malloc')) {
          return { status: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED, cleanupFailed: false, compile: { status: RESULT_STATUS.SUCCESS }, executions: [{ status: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED, oomKilled: true, memoryPeakBytes: 34000000 }] };
        }
        if (sourceCode.includes('POST_OLE_RECOVERY_OK')) {
          return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'POST_OLE_RECOVERY_OK\n' }] };
        }
        if (sourceCode.includes('CountDownLatch')) {
          return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, compile: { status: RESULT_STATUS.SUCCESS }, executions: [{ status: RESULT_STATUS.SUCCESS, exitCode: 0, signal: null, stdout: 'THREADS_BOUNDED created=18 rejected=1\n', oomKilled: false, timedOut: false }] };
        }
        if (sourceCode.includes('1024')) {
          return { status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED, cleanupFailed: false, executions: [{ status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED, outputTruncated: true, outputBytes: 4, stdout: 'AAAA' }] };
        }
        return { status: RESULT_STATUS.SUCCESS, cleanupFailed: false, executions: [{ status: RESULT_STATUS.SUCCESS, stdout: 'RECOVERY_OK\n' }] };
      },
      async getBrokerStatus() {
        return { brokerConnected: true, cleanupFailed: false, brokerState: 'IDLE', activeJobId: null };
      },
      async shutdown() {
        return { ok: true, cleanupFailed: false };
      },
    }),
  });
  assert.equal(summary.total, 14);
  assert.equal(summary.passed, 13);
  assert.equal(summary.inconclusive.length, 1);
  assert.equal(summary.allPassed, false);
  assert.equal(passedIds.length, 13);
  assert.ok(fs.readdirSync(require('node:os').tmpdir()).every((f) => !f.startsWith(`oj-runner-canary-${process.pid}-`)));
});
