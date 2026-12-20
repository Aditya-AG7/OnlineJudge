const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { RESULT_STATUS } = require('../src/executionEngine');
const {
  HOST_NATIVE_COMPAT_CASES,
  runHostNativeCompatSuite,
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
