const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { LANGUAGES, SUPPORTED_LANGUAGES } = require('../src/languages');
const { getExecutionLimits, getCompileLimits } = require('../src/resourceLimits');
const { validateRunRequest, validateEvaluateRequest } = require('../src/validation');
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
  assert.equal(result.outputLimitExceeded, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'fast-ok');
});

test('runWithMonotonicDeadline handles multiline stdin and early exit EPIPE without crashing', async () => {
  const multiline = await runWithMonotonicDeadline({
    executable: process.execPath,
    args: [
      '-e',
      'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(d.trim().split("\\n").length+":"+d.trim()));',
    ],
    stdin: 'line1\nline2\nline3\n',
    deadlineMs: 3000,
  });
  assert.equal(multiline.exitCode, 0);
  assert.equal(multiline.stdout.trim(), '3:line1\nline2\nline3');

  // Child exits immediately while large stdin is written (EPIPE tolerance)
  const bigStdin = 'A'.repeat(512 * 1024);
  const earlyExit = await runWithMonotonicDeadline({
    executable: process.execPath,
    args: ['-e', 'process.exit(0)'],
    stdin: bigStdin,
    deadlineMs: 3000,
  });
  assert.equal(earlyExit.exitCode, 0);
  assert.equal(earlyExit.timedOut, false);
});

test('runWithMonotonicDeadline enforces combined stdout+stderr limit in bytes rather than chars', async () => {
  // 4-byte UTF-8 emoji: 300 chars = 1200 bytes > 1024 byte limit
  const res = await runWithMonotonicDeadline({
    executable: process.execPath,
    args: [
      '-e',
      'const s = "🚀".repeat(200); process.stdout.write(s); process.stderr.write(s); setTimeout(() => {}, 2000);',
    ],
    maxOutputBytes: 1024,
    deadlineMs: 3000,
  });

  assert.equal(res.outputLimitExceeded, true);
  assert.equal(res.timedOut, false);
  assert.ok(res.outputBytes <= 1024, `outputBytes=${res.outputBytes}`);
});

test('buildNsjailArgs emits --disable_proc once and sets Java LD_LIBRARY_PATH cleanly across all languages', () => {
  for (const lang of SUPPORTED_LANGUAGES) {
    const cfg = LANGUAGES[lang];
    const phases = cfg.requiresCompile ? ['compile', 'execute'] : ['execute'];

    for (const phase of phases) {
      const args = buildNsjailArgs({
        language: lang,
        phase,
        command: phase === 'compile' ? cfg.compileCommand : cfg.executeCommand,
        srcDir: '/opt/onlinejudge/jobs/j1/src',
        buildDir: '/opt/onlinejudge/jobs/j1/build',
        buildMode: phase === 'compile' ? 'rw' : cfg.executeBuildMode,
        jobCgroupDir: `/sys/fs/cgroup/oj-jobs/j1-${phase}`,
        limits: phase === 'compile' ? getCompileLimits() : getExecutionLimits(lang),
      });

      const disableProcCount = args.filter((a) => a === '--disable_proc').length;
      assert.equal(
        disableProcCount,
        1,
        `${lang}/${phase} must include --disable_proc exactly once`
      );

      const modeIdx = args.indexOf('--mode');
      const userIdx = args.indexOf('--user');
      assert.ok(modeIdx >= 0 && userIdx > modeIdx);
      assert.equal(args[modeIdx + 1], 'o');
      assert.equal(args[modeIdx + 2], '--disable_proc');

      const ldLibIdx = args.findIndex(
        (a, idx) => idx > 0 && args[idx - 1] === '--env' && a.startsWith('LD_LIBRARY_PATH=')
      );
      if (lang === 'java') {
        assert.ok(ldLibIdx > 0, `java/${phase} must define LD_LIBRARY_PATH`);
        assert.equal(args[ldLibIdx], 'LD_LIBRARY_PATH=/opt/toolchain/lib');
      } else {
        assert.equal(ldLibIdx, -1, `${lang}/${phase} must not define LD_LIBRARY_PATH`);
      }

      // HTTP validation must never pass user-controlled environment fields into execution
      const parsedRun = validateRunRequest({
        language: lang,
        source_code: 'code',
        env: { LD_PRELOAD: '/tmp/evil.so' },
        extraEnv: ['LD_LIBRARY_PATH=/tmp/evil'],
      });
      assert.equal(Object.prototype.hasOwnProperty.call(parsedRun, 'env'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(parsedRun, 'extraEnv'), false);

      const parsedEval = validateEvaluateRequest({
        language: lang,
        source_code: 'code',
        test_cases: [{ id: 't1', input: '', expected_output: '' }],
        env: { LD_PRELOAD: '/tmp/evil.so' },
        extraEnv: ['LD_AUDIT=/tmp/evil.so'],
      });
      assert.equal(Object.prototype.hasOwnProperty.call(parsedEval, 'env'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(parsedEval, 'extraEnv'), false);
    }
  }
});

test('buildNsjailArgs rejects loader and core sandbox environment overrides via extraEnv', () => {
  const limits = getExecutionLimits('java');
  const forbiddenOverrides = [
    { LD_LIBRARY_PATH: '/tmp/hijack' },
    { LD_PRELOAD: '/sandbox/build/evil.so' },
    { LD_AUDIT: '/sandbox/build/audit.so' },
    { ld_preload: '/sandbox/build/lower.so' },
    { PATH: '/tmp' },
    { HOME: '/tmp' },
    { TMPDIR: '/tmp' },
    { TEMP: '/tmp' },
    { TMP: '/tmp' },
  ];

  for (const extraEnv of forbiddenOverrides) {
    assert.throws(
      () =>
        buildNsjailArgs({
          language: 'java',
          phase: 'execute',
          command: LANGUAGES.java.executeCommand,
          srcDir: '/opt/onlinejudge/jobs/j1/src',
          buildDir: '/opt/onlinejudge/jobs/j1/build',
          buildMode: 'ro',
          jobCgroupDir: '/sys/fs/cgroup/oj-jobs/j1',
          limits,
          extraEnv,
        }),
      /Forbidden sandbox environment override/
    );
  }
});
