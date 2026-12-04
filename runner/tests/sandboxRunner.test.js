const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { getExecutionLimits, getCompileLimits } = require('../src/resourceLimits');
const {
  buildNsjailArgs,
  runWithMonotonicDeadline,
} = require('../src/sandboxRunner');

test('buildNsjailArgs constructs cgroups v2 flags and resource units without v1 parent flags', () => {
  const limits = getExecutionLimits('c');
  const args = buildNsjailArgs({
    language: 'c',
    command: ['/sandbox/build/main'],
    srcDir: '/opt/onlinejudge/jobs/j1/src',
    buildDir: '/opt/onlinejudge/jobs/j1/build',
    buildMode: 'ro',
    jobCgroupDir: '/sys/fs/cgroup/oj-jobs/j1',
    limits,
  });

  const joined = args.join(' ');
  assert.match(joined, /--use_cgroupv2/);
  assert.match(joined, /--cgroupv2_mount \/sys\/fs\/cgroup\/oj-jobs\/j1/);
  assert.match(joined, /--cgroup_mem_max 134217728/);
  assert.match(joined, /--cgroup_mem_swap_max 0/);
  assert.match(joined, /--cgroup_pids_max 1/);
  assert.match(joined, /--cgroup_cpu_ms_per_sec 1000/);
  assert.match(joined, /--rlimit_as 256/);
  assert.match(joined, /--rlimit_fsize 16/);
  assert.match(joined, /--rlimit_stack 64/);
  assert.match(joined, /--time_limit 5/);
  assert.match(joined, /--seccomp_policy .*c\.kafel/);

  assert.doesNotMatch(joined, /--cgroup_mem_parent/);
  assert.doesNotMatch(joined, /--cgroup_pids_parent/);
  assert.doesNotMatch(joined, /--cgroup_cpu_parent/);
  assert.doesNotMatch(joined, /--disable_clone_newuser/);

  const compileArgs = buildNsjailArgs({
    language: 'cpp',
    phase: 'compile',
    command: ['/opt/toolchain/bin/g++', '/sandbox/src/main.cpp', '-o', '/sandbox/build/main'],
    srcDir: '/opt/onlinejudge/jobs/j1/src',
    buildDir: '/opt/onlinejudge/jobs/j1/build',
    buildMode: 'rw',
    jobCgroupDir: '/sys/fs/cgroup/oj-jobs/j1-compile',
    limits: getCompileLimits(),
  });
  const compileJoined = compileArgs.join(' ');
  assert.match(compileJoined, /--cgroup_mem_max 536870912/);
  assert.match(compileJoined, /--cgroup_pids_max 32/);
  assert.match(compileJoined, /--seccomp_policy .*compile\.kafel/);
  assert.match(compileJoined, /--bindmount \/opt\/onlinejudge\/jobs\/j1\/build:\/sandbox\/build/);

  assert.throws(
    () =>
      buildNsjailArgs({
        language: 'c',
        phase: 'execute',
        command: ['/sandbox/build/main'],
        srcDir: '/opt/onlinejudge/jobs/j1/src',
        jobCgroupDir: '/sys/fs/cgroup/oj-jobs/j1',
        limits,
        seccompPolicyPath: '/nonexistent/missing.kafel',
      }),
    /Required seccomp policy file not found/
  );
});

test('runWithMonotonicDeadline enforces millisecond deadline and kills process tree', async () => {
  const result = await runWithMonotonicDeadline({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => console.log("late"), 5000)'],
    deadlineMs: 250,
  });

  assert.equal(result.timedOut, true);
  assert.ok(result.durationMs >= 200 && result.durationMs < 2000, `durationMs=${result.durationMs}`);
  assert.notEqual(result.exitCode, 0);
});

test('runWithMonotonicDeadline returns normal exit before deadline', async () => {
  const result = await runWithMonotonicDeadline({
    executable: process.execPath,
    args: ['-e', 'console.log("fast-ok")'],
    deadlineMs: 3000,
  });

  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'fast-ok');
});
