const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  RESULT_STATUS,
  buildPhaseCgroupId,
  classifyCompileResult,
  classifyExecutionResult,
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
