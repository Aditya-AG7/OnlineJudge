const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RESULT_STATUS } = require('../src/executionEngine');
const {
  HOST_NATIVE_COMPAT_CASES,
  runHostNativeCompatSuite,
  runBrokerCompatSuite,
} = require('./host-native-compat');

test('HOST_NATIVE_COMPAT_CASES defines all 9 required trusted compatibility programs across 5 languages', () => {
  assert.equal(HOST_NATIVE_COMPAT_CASES.length, 9);
  const ids = HOST_NATIVE_COMPAT_CASES.map((c) => c.id);
  assert.deepEqual(ids, [
    'c-stdin',
    'cpp-stdin',
    'python-stdin',
    'javascript-stdin',
    'java-stdin',
    'c-memory',
    'python-stdlib-tmp',
    'java-threads',
    'javascript-workers',
  ]);
});

// Validates orchestration logic only; real nsjail/cgroups v2 runtime compatibility requires Azure Linux execution.
test('runHostNativeCompatSuite runs all 9 cases sequentially, checks cgroups/workspaces, and stops on cleanup failure', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-compat-mock-'));
  try {
    const seenOrder = [];
    const summary = await runHostNativeCompatSuite({
      jobsRoot: tmpRoot,
      runId: 'unit1',
      verifyJobCgroupsRemovedFn: async () => ({ removed: true, existingDirs: [], remainingPids: [] }),
      executeJobFn: async ({ jobId, language, testCases }) => {
        seenOrder.push({ jobId, language });
        const matchedCase = HOST_NATIVE_COMPAT_CASES.find((c) => jobId.startsWith(`compat-${c.id}-`));
        assert.ok(matchedCase, `Unexpected jobId ${jobId}`);
        assert.equal(testCases.length, 1);
        assert.equal(testCases[0].stdin, matchedCase.stdin);

        return {
          jobId,
          language,
          status: RESULT_STATUS.SUCCESS,
          cleanupFailed: false,
          compile: matchedCase.requiresCompile
            ? {
                status: RESULT_STATUS.SUCCESS,
                exitCode: 0,
                signal: null,
                timedOut: false,
                oomKilled: false,
                memoryPeakBytes: 2048,
              }
            : null,
          executions: [
            {
              status: RESULT_STATUS.SUCCESS,
              exitCode: 0,
              signal: null,
              timedOut: false,
              oomKilled: false,
              stdout: `${matchedCase.expectedStdout}\n`,
              memoryPeakBytes: 4096,
            },
          ],
        };
      },
    });

    assert.equal(summary.total, 9);
    assert.equal(summary.passed, 9);
    assert.equal(seenOrder.length, 9);

    // Stop immediately on cleanupFailed without running subsequent cases
    const haltedOrder = [];
    await assert.rejects(
      runHostNativeCompatSuite({
        jobsRoot: tmpRoot,
        runId: 'halt1',
        verifyJobCgroupsRemovedFn: async () => ({ removed: true, existingDirs: [], remainingPids: [] }),
        executeJobFn: async ({ jobId }) => {
          haltedOrder.push(jobId);
          return {
            jobId,
            status: RESULT_STATUS.INTERNAL_ERROR,
            cleanupFailed: true,
            compile: null,
            executions: [],
            error: { message: 'mock cleanup failure' },
          };
        },
      }),
      /stopping immediately/
    );
    assert.equal(haltedOrder.length, 1);

    // Stop if residual cgroup remains
    await assert.rejects(
      runHostNativeCompatSuite({
        jobsRoot: tmpRoot,
        runId: 'cgfail1',
        verifyJobCgroupsRemovedFn: async (jobId) => ({
          removed: false,
          existingDirs: [`/sys/fs/cgroup/oj-jobs/${jobId}`],
          remainingPids: [],
        }),
        executeJobFn: async ({ jobId }) => ({
          jobId,
          status: RESULT_STATUS.SUCCESS,
          cleanupFailed: false,
          compile: { status: RESULT_STATUS.SUCCESS, exitCode: 0, signal: null, timedOut: false, oomKilled: false },
          executions: [{ status: RESULT_STATUS.SUCCESS, exitCode: 0, signal: null, timedOut: false, oomKilled: false, stdout: '42\n' }],
        }),
      }),
      /Residual job cgroup/
    );

    // Stop if residual job workspace directory remains
    await fs.mkdir(path.join(tmpRoot, 'compat-c-stdin-wsfail1'), { recursive: true });
    await assert.rejects(
      runHostNativeCompatSuite({
        jobsRoot: tmpRoot,
        runId: 'wsfail1',
        verifyJobCgroupsRemovedFn: async () => ({ removed: true, existingDirs: [], remainingPids: [] }),
        executeJobFn: async ({ jobId }) => ({
          jobId,
          status: RESULT_STATUS.SUCCESS,
          cleanupFailed: false,
          compile: { status: RESULT_STATUS.SUCCESS, exitCode: 0, signal: null, timedOut: false, oomKilled: false },
          executions: [{ status: RESULT_STATUS.SUCCESS, exitCode: 0, signal: null, timedOut: false, oomKilled: false, stdout: '42\n' }],
        }),
      }),
      /Residual job workspace/
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('runBrokerCompatSuite preserves primary execution error when subsequent shutdown also fails', async () => {
  let err = null;
  try {
    await runBrokerCompatSuite({
      socketPath: '/tmp/mock-broker.sock',
      cases: [HOST_NATIVE_COMPAT_CASES[0]],
      createEngineFn: () => ({
        async executeJob() {
          return {
            status: RESULT_STATUS.INTERNAL_ERROR,
            cleanupFailed: true,
            resourceLimitFailed: false,
            error: { message: 'Broker sync pipe reached EOF before pre-exec handshake (supervisor exit_code=1)' },
          };
        },
        async shutdown() {
          return {
            ok: false,
            cleanupFailed: true,
            reason: 'Broker cleanup failure or uncertain state latched',
          };
        },
      }),
    });
  } catch (caught) {
    err = caught;
  }
  assert.ok(err instanceof Error);
  assert.match(err.message, /Broker cleanup\/infra failure on "C compile and stdin addition": Broker sync pipe reached EOF before pre-exec handshake/);
  assert.ok(err.shutdownError instanceof Error);
  assert.match(err.shutdownError.message, /Broker engine shutdown failed:/);
});

test('runBrokerCompatSuite still throws shutdown error when execution succeeds but shutdown fails', async () => {
  let callCount = 0;
  let statusCalls = 0;
  await assert.rejects(
    runBrokerCompatSuite({
      socketPath: '/tmp/mock-broker.sock',
      cases: [
        {
          id: 'js-ok',
          name: 'JS ok',
          language: 'javascript',
          requiresCompile: false,
          sourceCode: 'console.log(42);',
          stdin: '',
          expectedStdout: '42',
        },
      ],
      createEngineFn: () => ({
        async executeJob({ abortSignal }) {
          callCount += 1;
          if (callCount === 1) {
            return {
              status: RESULT_STATUS.SUCCESS,
              cleanupFailed: false,
              resourceLimitFailed: false,
              executions: [
                {
                  status: RESULT_STATUS.SUCCESS,
                  stdout: '42\n',
                  durationMs: 5,
                  memoryPeakBytes: 1024,
                },
              ],
            };
          }
          if (callCount === 2) {
            return await new Promise((resolve) => {
              abortSignal.addEventListener('abort', () => {
                resolve({
                  status: RESULT_STATUS.INTERNAL_ERROR,
                  cleanupFailed: false,
                  executions: [],
                });
              }, { once: true });
            });
          }
          return {
            status: RESULT_STATUS.SUCCESS,
            cleanupFailed: false,
            executions: [
              {
                status: RESULT_STATUS.SUCCESS,
                stdout: 'POST_CANCEL_OK\n',
                durationMs: 5,
                memoryPeakBytes: 1024,
              },
            ],
          };
        },
        async getBrokerStatus() {
          statusCalls += 1;
          if (statusCalls === 1) {
            return {
              brokerConnected: true,
              cleanupFailed: false,
              activeJobId: 'job-00000000-0000-4000-8000-000000000001',
              brokerState: 'EXECUTING',
            };
          }
          return {
            brokerConnected: true,
            cleanupFailed: false,
            activeJobId: null,
            brokerState: 'IDLE',
          };
        },
        async shutdown() {
          return {
            ok: false,
            cleanupFailed: true,
            reason: 'Shutdown failure',
          };
        },
      }),
    }),
    /Broker engine shutdown failed:/
  );
});
