const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  RESULT_STATUS,
  buildPhaseCgroupId,
  isNsjailInternalFailure,
  classifyCompileResult,
  classifyExecutionResult,
  formatRunOutcome,
  executeJob,
} = require('../src/executionEngine');

test('buildPhaseCgroupId preserves valid IDs <= 64 chars', () => {
  assert.equal(buildPhaseCgroupId('job-1', 'compile'), 'job-1-compile');
  const longId = 'a'.repeat(64);
  const phaseId = buildPhaseCgroupId(longId, 'compile');
  assert.ok(phaseId.length <= 64);
  assert.match(phaseId, /^[A-Za-z0-9_-]{1,64}$/);
});

test('classifyCompileResult distinguishes CompileError, CompilationTimeout, CompilationResourceLimitExceeded, and InternalError', () => {
  assert.equal(
    classifyCompileResult({ exitCode: 0, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false, pidsLimitHit: false } }).status,
    RESULT_STATUS.SUCCESS
  );
  assert.equal(
    classifyCompileResult({ exitCode: 1, signal: null, stderr: 'syntax error', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false, pidsLimitHit: false } }).status,
    RESULT_STATUS.COMPILE_ERROR
  );
  assert.equal(
    classifyCompileResult({ exitCode: 0, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false, pidsLimitHit: false } }, 'Main.class').status,
    RESULT_STATUS.COMPILE_ERROR
  );
  assert.equal(
    classifyCompileResult({ exitCode: null, signal: 'SIGKILL', stderr: '', timedOut: true, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false, pidsLimitHit: false } }).status,
    RESULT_STATUS.COMPILATION_TIMEOUT
  );
  assert.equal(
    classifyCompileResult({ exitCode: 137, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: true, pidsLimitHit: false } }).status,
    RESULT_STATUS.COMPILATION_RESOURCE_LIMIT_EXCEEDED
  );
  assert.equal(
    classifyCompileResult({ exitCode: 255, signal: null, stderr: '[F][1] main(): Couldn\'t prepare sandboxing policy', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false, pidsLimitHit: false } }).status,
    RESULT_STATUS.INTERNAL_ERROR
  );
});

test('classifyExecutionResult distinguishes cgroup OOM from ordinary SIGKILL and handles all statuses', () => {
  assert.equal(
    classifyExecutionResult({ exitCode: 0, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.SUCCESS
  );
  // Ordinary SIGKILL (e.g., raise(SIGKILL)) without cgroup OOM must be RuntimeError, NOT MemoryLimitExceeded
  assert.equal(
    classifyExecutionResult({ exitCode: 137, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.RUNTIME_ERROR
  );
  assert.equal(
    classifyExecutionResult({ exitCode: null, signal: 'SIGKILL', stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.RUNTIME_ERROR
  );
  // Actual cgroup OOM event -> MemoryLimitExceeded
  assert.equal(
    classifyExecutionResult({ exitCode: 137, signal: null, stderr: '', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: true } }).status,
    RESULT_STATUS.MEMORY_LIMIT_EXCEEDED
  );
  assert.equal(
    classifyExecutionResult({ exitCode: null, signal: 'SIGKILL', stderr: '', timedOut: true, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.TIME_LIMIT_EXCEEDED
  );
  assert.equal(
    classifyExecutionResult({ exitCode: null, signal: 'SIGKILL', stderr: '', timedOut: false, outputLimitExceeded: true, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED
  );
  assert.equal(
    classifyExecutionResult({ exitCode: 255, signal: null, stderr: '[F][1] runChild(): Launching child process failed', timedOut: false, outputLimitExceeded: false, cgroupTelemetry: { oomKilled: false } }).status,
    RESULT_STATUS.INTERNAL_ERROR
  );
});

test('executeJob compiles once, reuses build artifact across test cases, and cleans up workspace', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-ok-'));
  const calls = [];
  let cleanedUp = false;

  try {
    const res = await executeJob(
      {
        jobId: 'engine-reuse-1',
        language: 'c',
        sourceCode: 'int main(){return 0;}',
        testCases: [{ id: 't0', stdin: '1\n' }, { id: 't1', stdin: '2\n' }],
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async (opts) => {
          calls.push(opts);
          if (opts.phase === 'compile') {
            await fs.writeFile(path.join(opts.buildDir, 'main'), 'bin', 'utf8');
            return {
              exitCode: 0, signal: null, stdout: '', stderr: '',
              outputBytes: 0, outputLimitExceeded: false, timedOut: false, durationMs: 20,
              cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 4096 },
            };
          }
          return {
            exitCode: 0, signal: null, stdout: `out:${opts.stdin}`, stderr: '',
            outputBytes: 6, outputLimitExceeded: false, timedOut: false, durationMs: 5,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 2048 },
          };
        },
        cleanupJobWorkspace: async (jobId, opts) => {
          cleanedUp = true;
          await fs.rm(path.join(opts.jobsRoot, jobId), { recursive: true, force: true });
        },
      }
    );

    assert.equal(res.status, RESULT_STATUS.SUCCESS);
    assert.equal(res.compile.status, RESULT_STATUS.SUCCESS);
    assert.equal(res.executions.length, 2);
    assert.equal(res.executions[0].stdout, 'out:1\n');
    assert.equal(res.executions[1].stdout, 'out:2\n');
    assert.equal(calls.filter((c) => c.phase === 'compile').length, 1);
    assert.equal(calls.filter((c) => c.phase === 'execute').length, 2);
    assert.equal(calls[0].buildMode, 'rw');
    assert.equal(calls[1].buildMode, 'ro');
    assert.equal(calls[2].buildMode, 'ro');
    assert.equal(cleanedUp, true);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('executeJob skips execution on CompileError and cleans up workspace', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-ce-'));
  let execCount = 0;

  try {
    const res = await executeJob(
      {
        jobId: 'engine-ce-1',
        language: 'cpp',
        sourceCode: 'bad code',
        testCases: [{ stdin: '' }],
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async (opts) => {
          if (opts.phase === 'execute') execCount += 1;
          return {
            exitCode: 1, signal: null, stdout: '', stderr: 'error: expected ;',
            outputBytes: 17, outputLimitExceeded: false, timedOut: false, durationMs: 12,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 1024 },
          };
        },
      }
    );

    assert.equal(res.status, RESULT_STATUS.COMPILE_ERROR);
    assert.equal(res.compile.status, RESULT_STATUS.COMPILE_ERROR);
    assert.match(res.compile.stderr, /expected ;/);
    assert.equal(res.executions.length, 0);
    assert.equal(execCount, 0);
    await assert.rejects(fs.stat(path.join(tmpRoot, 'engine-ce-1')), { code: 'ENOENT' });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('executeJob classifies infrastructure exceptions as InternalError and still cleans up workspace', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-err-'));

  try {
    const res = await executeJob(
      {
        jobId: 'engine-internal-1',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ stdin: '' }],
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async () => {
          const err = new Error('cgroups v2 read-only');
          err.code = 'CGROUP_READ_ONLY';
          throw err;
        },
      }
    );

    assert.equal(res.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(res.error.code, 'CGROUP_READ_ONLY');
    await assert.rejects(fs.stat(path.join(tmpRoot, 'engine-internal-1')), { code: 'ENOENT' });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('executeJob enforces definitive full-job deadline across phases and tracks workspace cleanup failure', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-deadline-'));
  let observedCleanupPendingStates = [];

  try {
    const deadlineRes = await executeJob(
      {
        jobId: 'engine-deadline-1',
        language: 'python',
        sourceCode: 'print(1)',
        jobDeadlineMs: 80,
        testCases: [
          { id: 't1', stdin: '' },
          { id: 't2', stdin: '' },
        ],
        onCleanupStateChange: (pending) => observedCleanupPendingStates.push(pending),
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async ({ abortSignal }) => {
          await new Promise((resolve) => {
            if (abortSignal.aborted) return resolve();
            abortSignal.addEventListener('abort', resolve, { once: true });
          });
          return {
            exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '',
            outputBytes: 0, outputLimitExceeded: false, timedOut: true, durationMs: 85,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 1024 },
          };
        },
      }
    );

    assert.equal(deadlineRes.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(deadlineRes.error.code, 'JOB_DEADLINE_EXCEEDED');
    assert.equal(deadlineRes.cleanupFailed, false);
    assert.deepEqual(observedCleanupPendingStates, [true, false]);

    // Cleanup failure must set cleanupFailed=true rather than swallowing silently
    const cleanupErrRes = await executeJob(
      {
        jobId: 'engine-cleanfail-1',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async () => ({
          exitCode: 0, signal: null, stdout: '1\n', stderr: '',
          outputBytes: 2, outputLimitExceeded: false, timedOut: false, durationMs: 5,
          cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 1024 },
        }),
        cleanupJobWorkspace: async () => {
          throw new Error('EBUSY: directory locked');
        },
      }
    );
    assert.equal(cleanupErrRes.cleanupFailed, true);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('executeJob discardOutputsAfterComparison preserves full lossless comparison before freeing stdout', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-discard-'));
  const bigPrefix = 'x'.repeat(250_000);

  try {
    const res = await executeJob(
      {
        jobId: 'engine-discard-1',
        language: 'python',
        sourceCode: 'print(1)',
        discardOutputsAfterComparison: true,
        testCases: [
          { id: 't1', stdin: '', expected_output: `${bigPrefix}A`, is_sample: false },
          { id: 't2', stdin: '', expected_output: `${bigPrefix}B`, is_sample: true },
        ],
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async ({ jobId }) => ({
          exitCode: 0,
          signal: null,
          // Differs only at the very end (>250 KB); must not be truncated before comparison!
          stdout: jobId.endsWith('tc-0') ? `${bigPrefix}A\n` : `${bigPrefix}WRONG\n`,
          stderr: 'S'.repeat(16_000),
          outputBytes: 250_002,
          outputLimitExceeded: false,
          timedOut: false,
          durationMs: 10,
          cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, memoryPeakBytes: 1024 },
        }),
      }
    );

    assert.equal(res.executions[0].precomputedStatus, 'Accepted');
    assert.equal(res.executions[0].stdout, '');
    assert.equal(res.executions[0].stderr, '');
    assert.equal(res.executions[1].precomputedStatus, 'WrongAnswer');
    assert.equal(res.executions[1].stdout, '');
    assert.ok(Buffer.byteLength(res.executions[1].stderr, 'utf8') <= 8 * 1024);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('classifyCompileResult and classifyExecutionResult fail closed on unreadable cgroup telemetry', () => {
  const brokenTelemetry = { oomKilled: null, pidsLimitHit: null, telemetryFailed: true };

  // Exit 0 must NOT classify as Success when telemetry failed
  const compileZeroFailed = classifyCompileResult({
    exitCode: 0,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: brokenTelemetry,
  });
  assert.equal(compileZeroFailed.status, RESULT_STATUS.INTERNAL_ERROR);
  assert.equal(compileZeroFailed.error.code, 'CGROUP_TELEMETRY_FAILED');

  const execZeroFailed = classifyExecutionResult({
    exitCode: 0,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: brokenTelemetry,
  });
  assert.equal(execZeroFailed.status, RESULT_STATUS.INTERNAL_ERROR);
  assert.equal(execZeroFailed.error.code, 'CGROUP_TELEMETRY_FAILED');

  // SIGKILL/137 must NOT masquerade as ordinary RuntimeError when oomKilled cannot be confirmed
  const execSigkillFailed = classifyExecutionResult({
    exitCode: 137,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: { oomKilled: null, pidsLimitHit: false, telemetryFailed: false },
  });
  assert.equal(execSigkillFailed.status, RESULT_STATUS.INTERNAL_ERROR);
  assert.equal(execSigkillFailed.error.code, 'CGROUP_TELEMETRY_FAILED');
});

test('executeJob unconditionally verifies cgroup removal before workspace cleanup and detects hashed 64-char phase cgroups', async () => {
  // 1. formatRunOutcome preserves nullable oomKilled telemetry (true, false, null, undefined -> null)
  const trueOut = formatRunOutcome(
    { exitCode: 137, signal: null, stdout: '', stderr: '', outputBytes: 0, outputLimitExceeded: false, timedOut: false, durationMs: 12, cgroupTelemetry: { oomKilled: true, memoryPeakBytes: 1024 } },
    { status: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED, error: null }
  );
  assert.equal(trueOut.oomKilled, true);

  const falseOut = formatRunOutcome(
    { exitCode: 0, signal: null, stdout: 'ok', stderr: '', outputBytes: 2, outputLimitExceeded: false, timedOut: false, durationMs: 10, cgroupTelemetry: { oomKilled: false, memoryPeakBytes: 1024 } },
    { status: RESULT_STATUS.SUCCESS, error: null }
  );
  assert.equal(falseOut.oomKilled, false);

  const nullOut = formatRunOutcome(
    { exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, outputLimitExceeded: false, timedOut: false, durationMs: 10, cgroupTelemetry: { oomKilled: null, telemetryFailed: true, memoryPeakBytes: null } },
    { status: RESULT_STATUS.INTERNAL_ERROR, error: { code: 'CGROUP_TELEMETRY_FAILED', message: 'failed' } }
  );
  assert.equal(nullOut.oomKilled, null);

  const missingOut = formatRunOutcome(
    { exitCode: 0, signal: null, stdout: '', stderr: '', outputBytes: 0, outputLimitExceeded: false, timedOut: false, durationMs: 10 },
    { status: RESULT_STATUS.INTERNAL_ERROR, error: null }
  );
  assert.equal(missingOut.oomKilled, null);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-cgverify-'));
  const jobsRoot = path.join(tmpDir, 'jobs');
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await fs.mkdir(jobsParent, { recursive: true });
    await fs.writeFile(path.join(serviceDir, 'cgroup.controllers'), 'cpu memory pids\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cgroup.subtree_control'), '+cpu +memory +pids\n', 'utf8');
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');
    const cgOpts = {
      profile: 'ec2',
      cgroupRoot: cgRoot,
      servicePath: serviceRel,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
      disableCache: true,
    };

    // 2. 64-char jobId uses hashed phase cgroup IDs; lingering empty hashed cgroup blocks cleanup and preserves workspace
    const longJobId = 'j'.repeat(64);
    const compilePhaseId = buildPhaseCgroupId(longJobId, 'compile');
    const execPhaseId = buildPhaseCgroupId(longJobId, 'tc-0');
    const seenPhaseIds = [];
    const resEmpty = await executeJob(
      {
        jobId: longJobId,
        language: 'c',
        sourceCode: 'int main(){return 0;}',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot },
        cgroupOptions: cgOpts,
      },
      {
        runSandboxedJob: async ({ jobId: phaseId, phase, buildDir }) => {
          seenPhaseIds.push(phaseId);
          if (phase === 'compile') {
            await fs.writeFile(path.join(buildDir, 'main'), 'bin', 'utf8');
            const leftoverCompileCg = path.join(jobsParent, phaseId);
            await fs.mkdir(leftoverCompileCg, { recursive: true });
            await fs.writeFile(path.join(leftoverCompileCg, 'cgroup.procs'), '', 'utf8');
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: '1\n',
            stderr: '',
            outputBytes: 2,
            outputLimitExceeded: false,
            timedOut: false,
            durationMs: 5,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, telemetryFailed: false, memoryPeakBytes: 1024 },
          };
        },
      }
    );
    assert.deepEqual(seenPhaseIds, [compilePhaseId, execPhaseId]);
    assert.equal(resEmpty.cleanupFailed, true);
    assert.equal(resEmpty.status, RESULT_STATUS.INTERNAL_ERROR);
    // Workspace must remain preserved for operator inspection!
    await fs.access(path.join(jobsRoot, longJobId));
    await fs.rm(path.join(jobsRoot, longJobId), { recursive: true, force: true });
    await fs.rm(path.join(jobsParent, compilePhaseId), { recursive: true, force: true });

    // 3. Residual populated cgroup preserves workspace and fails closed
    const resPop = await executeJob(
      {
        jobId: 'engine-pop-cg',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot },
        cgroupOptions: cgOpts,
      },
      {
        runSandboxedJob: async ({ jobId: phaseId }) => {
          const popCg = path.join(jobsParent, phaseId);
          await fs.mkdir(popCg, { recursive: true });
          await fs.writeFile(path.join(popCg, 'cgroup.procs'), '9999\n', 'utf8');
          return {
            exitCode: 0, signal: null, stdout: '1\n', stderr: '', outputBytes: 2,
            outputLimitExceeded: false, timedOut: false, durationMs: 5,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, telemetryFailed: false, memoryPeakBytes: 1024 },
          };
        },
      }
    );
    assert.equal(resPop.cleanupFailed, true);
    assert.equal(resPop.status, RESULT_STATUS.INTERNAL_ERROR);
    await fs.access(path.join(jobsRoot, 'engine-pop-cg'));
    await fs.rm(path.join(jobsRoot, 'engine-pop-cg'), { recursive: true, force: true });
    await fs.rm(path.join(jobsParent, 'engine-pop-cg-tc-0'), { recursive: true, force: true });

    // 4. Unreadable/malformed cgroup state preserves workspace and fails closed
    await fs.mkdir(path.join(jobsParent, 'engine-badcg-tc-0'), { recursive: true });
    await fs.writeFile(path.join(jobsParent, 'engine-badcg-tc-0', 'cgroup.procs'), 'corrupt\n', 'utf8');
    const resBadCg = await executeJob(
      {
        jobId: 'engine-badcg',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot },
        cgroupOptions: cgOpts,
      },
      {
        runSandboxedJob: async () => ({
          exitCode: 0, signal: null, stdout: '1\n', stderr: '', outputBytes: 2,
          outputLimitExceeded: false, timedOut: false, durationMs: 5,
          cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, telemetryFailed: false, memoryPeakBytes: 1024 },
        }),
      }
    );
    assert.equal(resBadCg.cleanupFailed, true);
    assert.equal(resBadCg.status, RESULT_STATUS.INTERNAL_ERROR);
    await fs.access(path.join(jobsRoot, 'engine-badcg'));
    await fs.rm(path.join(jobsRoot, 'engine-badcg'), { recursive: true, force: true });
    await fs.rm(path.join(jobsParent, 'engine-badcg-tc-0'), { recursive: true, force: true });

    // 5. Clean cgroups allow workspace deletion without permission escalation -> cleanupFailed=false, status=Success
    const resClean = await executeJob(
      {
        jobId: 'engine-clean-ok',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot },
        cgroupOptions: cgOpts,
      },
      {
        runSandboxedJob: async () => ({
          exitCode: 0, signal: null, stdout: '1\n', stderr: '', outputBytes: 2,
          outputLimitExceeded: false, timedOut: false, durationMs: 5,
          cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, telemetryFailed: false, memoryPeakBytes: 1024 },
        }),
      }
    );
    assert.equal(resClean.cleanupFailed, false);
    assert.equal(resClean.status, RESULT_STATUS.SUCCESS);
    assert.equal(resClean.executions[0].oomKilled, false);
    await assert.rejects(fs.access(path.join(jobsRoot, 'engine-clean-ok')), { code: 'ENOENT' });

    // 6. Failed partial workspace cleanup (WORKSPACE_CLEANUP_FAILED) latches cleanupFailed=true even before workspaceCreated=true
    const partialFailRes = await executeJob(
      {
        jobId: 'engine-partial-ws-fail',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [{ id: 't1', stdin: '' }],
        workspaceOptions: { jobsRoot },
      },
      {
        createJobWorkspace: async () => {
          const e = new Error('Partial workspace cleanup failed');
          e.code = 'WORKSPACE_CLEANUP_FAILED';
          throw e;
        },
        runSandboxedJob: async () => {
          throw new Error('Should not run sandbox');
        },
      }
    );
    assert.equal(partialFailRes.cleanupFailed, true);
    assert.equal(partialFailRes.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(partialFailRes.error.code, 'WORKSPACE_CLEANUP_FAILED');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('executeJob propagates azure-small Java commands and profile ceilings and rejects excessive overrides', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-engine-azsmall-'));
  const observedCalls = [];

  try {
    const res = await executeJob(
      {
        jobId: 'engine-az-java-1',
        language: 'java',
        sourceCode: 'public class Main { public static void main(String[] a) {} }',
        testCases: [{ id: 't0', stdin: '' }],
        resourceProfile: 'azure-small',
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async (opts) => {
          observedCalls.push({ phase: opts.phase, command: opts.command, resourceProfile: opts.resourceProfile });
          if (opts.phase === 'compile') {
            await fs.writeFile(path.join(opts.buildDir, 'Main.class'), 'cls', 'utf8');
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
            outputBytes: 0,
            outputLimitExceeded: false,
            timedOut: false,
            durationMs: 5,
            cgroupTelemetry: { oomKilled: false, pidsLimitHit: false, telemetryFailed: false, memoryPeakBytes: 1024 },
          };
        },
      }
    );

    assert.equal(res.status, RESULT_STATUS.SUCCESS);
    assert.equal(observedCalls.length, 2);
    assert.equal(observedCalls[0].resourceProfile, 'azure-small');
    assert.ok(observedCalls[0].command.includes('-J-Xmx192m'));
    assert.ok(observedCalls[0].command.includes('-J-XX:ActiveProcessorCount=1'));
    assert.equal(observedCalls[1].resourceProfile, 'azure-small');
    assert.ok(observedCalls[1].command.includes('-Xmx192m'));
    assert.ok(observedCalls[1].command.includes('-XX:ActiveProcessorCount=1'));

    // Excessive internal override rejected before running sandbox
    await assert.rejects(
      executeJob(
        {
          jobId: 'engine-az-excessive',
          language: 'java',
          sourceCode: 'class Main {}',
          testCases: [{ id: 't0', stdin: '' }],
          resourceProfile: 'azure-small',
          executionLimitsOverride: { memoryBytes: 536870912 },
          workspaceOptions: { jobsRoot: tmpRoot },
        },
        {
          runSandboxedJob: async () => {
            throw new Error('Must not invoke sandbox on excessive override');
          },
        }
      ),
      /exceeds azure-small ceiling/
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('classifyCompileResult and classifyExecutionResult distinguish sandbox-local OOM from aggregate-local and daemon-local OOM', () => {
  const localOom = classifyExecutionResult({
    exitCode: 137,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: { oomKilled: true, aggregateOomKilled: false, daemonOomKilled: false },
  });
  assert.equal(localOom.status, RESULT_STATUS.MEMORY_LIMIT_EXCEEDED);

  const aggExecOom = classifyExecutionResult({
    exitCode: 137,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: { oomKilled: true, aggregateOomKilled: true, daemonOomKilled: false },
  });
  assert.equal(aggExecOom.status, RESULT_STATUS.INTERNAL_ERROR);
  assert.equal(aggExecOom.error.code, 'AGGREGATE_CGROUP_OOM');

  const daemonCompileOom = classifyCompileResult({
    exitCode: 0,
    signal: null,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false,
    cgroupTelemetry: { oomKilled: false, aggregateOomKilled: false, daemonOomKilled: true },
  });
  assert.equal(daemonCompileOom.status, RESULT_STATUS.INTERNAL_ERROR);
  assert.equal(daemonCompileOom.error.code, 'DAEMON_CGROUP_OOM');
});

test('executeJob halts remaining test cases on parent telemetry failure and preserves both error and cleanupError', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-eng-ptel-'));
  let sandboxCalls = 0;

  try {
    const res = await executeJob(
      {
        jobId: 'eng-ptel-1',
        language: 'python',
        sourceCode: 'print(1)',
        testCases: [
          { id: 't0', stdin: '' },
          { id: 't1', stdin: '' },
        ],
        resourceProfile: 'azure-small',
        workspaceOptions: { jobsRoot: tmpRoot },
      },
      {
        runSandboxedJob: async () => {
          sandboxCalls += 1;
          const err = new Error('Required parent memory.events.local is missing');
          err.code = 'CGROUP_PARENT_TELEMETRY_MISSING';
          throw err;
        },
        verifyJobCgroupsClean: async () => {
          const err = new Error('Residual job cgroup remains');
          err.code = 'CGROUP_CLEANUP_INCOMPLETE';
          throw err;
        },
      }
    );

    assert.equal(sandboxCalls, 1);
    assert.equal(res.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(res.resourceLimitFailed, true);
    assert.equal(res.cleanupFailed, true);
    assert.equal(res.error.code, 'CGROUP_PARENT_TELEMETRY_MISSING');
    assert.equal(res.cleanupError.code, 'CGROUP_CLEANUP_INCOMPLETE');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('classifyExecutionResult prioritizes parent-local OOM over MemoryLimitExceeded, timeout, and success', () => {
  for (const scenario of [
    { exitCode: 137, timedOut: false, oomKilled: true },
    { exitCode: null, timedOut: true, oomKilled: false },
    { exitCode: 0, timedOut: false, oomKilled: false },
  ]) {
    const aggRes = classifyExecutionResult({
      ...scenario,
      signal: null,
      stderr: '',
      outputLimitExceeded: false,
      cgroupTelemetry: {
        oomKilled: scenario.oomKilled,
        aggregateOomKilled: true,
        daemonOomKilled: false,
      },
    });
    assert.equal(aggRes.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(aggRes.error.code, 'AGGREGATE_CGROUP_OOM');

    const daemonRes = classifyExecutionResult({
      ...scenario,
      signal: null,
      stderr: '',
      outputLimitExceeded: false,
      cgroupTelemetry: {
        oomKilled: scenario.oomKilled,
        aggregateOomKilled: false,
        daemonOomKilled: true,
      },
    });
    assert.equal(daemonRes.status, RESULT_STATUS.INTERNAL_ERROR);
    assert.equal(daemonRes.error.code, 'DAEMON_CGROUP_OOM');
  }
});
