const { spawn } = require('node:child_process');
const path = require('node:path');
const {
  getExecutionLimits,
  getCompileLimits,
  validateLimits,
  toNsjailTimeLimitSeconds,
} = require('./resourceLimits');
const {
  createJobCgroup,
  killCgroupProcesses,
  cleanupJobCgroup,
} = require('./cgroups');
const { resolveSeccompPolicySync } = require('./seccomp');

const DEFAULT_BASE_DIR = process.env.ONLINEJUDGE_BASE_DIR || '/opt/onlinejudge';

function buildNsjailArgs({
  language,
  phase = 'execute',
  command,
  rootfsDir,
  toolchainDir,
  srcDir,
  buildDir,
  buildMode = 'none',
  jobCgroupDir,
  limits,
  seccompPolicyPath,
  seccompPolicyDir,
  quiet = true,
  extraEnv = {},
}) {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('command must be a non-empty array');
  }
  if (!jobCgroupDir) {
    throw new Error('jobCgroupDir is required to enforce cgroups v2 limits');
  }
  const validatedLimits = validateLimits(limits);
  const resolvedSeccompPolicy = resolveSeccompPolicySync({
    language,
    phase,
    policyDir: seccompPolicyDir,
    overridePath: seccompPolicyPath,
  });
  const timeLimitSeconds = toNsjailTimeLimitSeconds(validatedLimits.deadlineMs);

  const resolvedRootfs =
    rootfsDir || path.join(DEFAULT_BASE_DIR, 'rootfs', language);
  const resolvedToolchain =
    toolchainDir || path.join(DEFAULT_BASE_DIR, 'toolchains', language);

  const args = [
    ...(quiet ? ['--really_quiet'] : []),
    '--mode',
    'o',
    '--user',
    '65534:65534:1',
    '--group',
    '65534:65534:1',
    '--chroot',
    resolvedRootfs,
    '--cwd',
    '/sandbox',
    '--use_cgroupv2',
    '--cgroupv2_mount',
    jobCgroupDir,
    '--cgroup_mem_max',
    String(validatedLimits.memoryBytes),
    '--cgroup_mem_swap_max',
    '0',
    '--cgroup_pids_max',
    String(validatedLimits.pidsMax),
    '--cgroup_cpu_ms_per_sec',
    String(validatedLimits.cpuMsPerSec),
    '--rlimit_as',
    String(validatedLimits.rlimitAsMb),
    '--rlimit_fsize',
    String(validatedLimits.rlimitFsizeMb),
    '--rlimit_stack',
    String(validatedLimits.rlimitStackMb),
    '--rlimit_nofile',
    '256',
    '--time_limit',
    String(timeLimitSeconds),
    '--seccomp_policy',
    resolvedSeccompPolicy,
    '--env',
    'PATH=/opt/toolchain/bin:/usr/bin:/bin',
    '--env',
    'TMPDIR=/sandbox/tmp',
    '--env',
    'TEMP=/sandbox/tmp',
    '--env',
    'TMP=/sandbox/tmp',
    '--env',
    'HOME=/sandbox/tmp',
    '--bindmount',
    '/dev/null:/dev/null',
    '--bindmount',
    '/dev/zero:/dev/zero',
    '--bindmount_ro',
    '/dev/urandom:/dev/urandom',
    '--bindmount_ro',
    `${resolvedToolchain}:/opt/toolchain`,
    '--bindmount_ro',
    `${srcDir}:/sandbox/src`,
    '--tmpfsmount',
    '/sandbox/tmp',
  ];

  for (const [k, v] of Object.entries(extraEnv)) {
    args.push('--env', `${k}=${v}`);
  }

  if (buildMode === 'rw' && buildDir) {
    args.push('--bindmount', `${buildDir}:/sandbox/build`);
  } else if (buildMode === 'ro' && buildDir) {
    args.push('--bindmount_ro', `${buildDir}:/sandbox/build`);
  }

  args.push('--', ...command);
  return args;
}

function terminateProcessTree(child, processKillFn = process.kill) {
  if (!child || child.pid == null) return;
  if (process.platform !== 'win32') {
    try {
      processKillFn(-child.pid, 'SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

async function runWithMonotonicDeadline({
  executable = process.env.NSJAIL_BIN || 'nsjail',
  args,
  deadlineMs,
  jobCgroupDir = null,
  spawnFn = spawn,
  killCgroupFn = killCgroupProcesses,
  processKillFn = process.kill,
}) {
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0) {
    throw new Error(`Invalid deadlineMs: ${deadlineMs}`);
  }

  const startNs = process.hrtime.bigint();
  const deadlineNs = startNs + BigInt(deadlineMs) * 1_000_000n;

  return new Promise((resolve, reject) => {
    const child = spawnFn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleDeadline = () => {
      const remainingNs = deadlineNs - process.hrtime.bigint();
      if (remainingNs <= 0n) {
        triggerTimeout();
        return;
      }
      const remainingMs = Math.max(1, Math.ceil(Number(remainingNs) / 1e6));
      timer = setTimeout(() => {
        if (process.hrtime.bigint() < deadlineNs) {
          scheduleDeadline();
          return;
        }
        triggerTimeout();
      }, remainingMs);
    };

    const triggerTimeout = () => {
      if (settled || timedOut) return;
      timedOut = true;
      Promise.resolve()
        .then(() =>
          jobCgroupDir ? killCgroupFn(jobCgroupDir, processKillFn) : undefined
        )
        .catch(() => {})
        .finally(() => {
          terminateProcessTree(child, processKillFn);
        });
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimer();
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      resolve({
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
        durationMs,
      });
    });

    scheduleDeadline();
  });
}

async function runSandboxedJob({
  jobId,
  language,
  phase = 'execute',
  command,
  srcDir,
  buildDir,
  buildMode = phase === 'compile' ? 'rw' : 'ro',
  limitsOverride = {},
  cgroupOptions = {},
  seccompPolicyPath,
  seccompPolicyDir,
  rootfsDir,
  toolchainDir,
  quiet = true,
  extraEnv = {},
}) {
  const limits =
    phase === 'compile'
      ? getCompileLimits(limitsOverride)
      : getExecutionLimits(language, limitsOverride);

  // Fail closed before creating cgroups if required seccomp policy is missing or invalid
  const resolvedSeccompPolicy = resolveSeccompPolicySync({
    language,
    phase,
    policyDir: seccompPolicyDir,
    overridePath: seccompPolicyPath,
  });

  const { jobCgroupDir } = await createJobCgroup(jobId, cgroupOptions);

  try {
    const args = buildNsjailArgs({
      language,
      phase,
      command,
      rootfsDir,
      toolchainDir,
      srcDir,
      buildDir,
      buildMode,
      jobCgroupDir,
      limits,
      seccompPolicyPath: resolvedSeccompPolicy,
      quiet,
      extraEnv,
    });

    return await runWithMonotonicDeadline({
      args,
      deadlineMs: limits.deadlineMs,
      jobCgroupDir,
    });
  } finally {
    await cleanupJobCgroup(jobCgroupDir);
  }
}

module.exports = {
  DEFAULT_BASE_DIR,
  buildNsjailArgs,
  terminateProcessTree,
  runWithMonotonicDeadline,
  runSandboxedJob,
};
