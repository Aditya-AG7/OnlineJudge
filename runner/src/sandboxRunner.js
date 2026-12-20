const { spawn } = require('node:child_process');
const path = require('node:path');
const {
  RESOURCE_PROFILES,
  resolveResourceProfile,
  getExecutionLimits,
  getCompileLimits,
  validateLimits,
  toNsjailTimeLimitSeconds,
} = require('./resourceLimits');
const {
  createJobCgroup,
  killCgroupProcesses,
  cleanupJobCgroup,
  readCgroupTelemetry,
  checkParentLocalOom,
  assertParentLocalOomClean,
} = require('./cgroups');
const { resolveSeccompPolicySync } = require('./seccomp');

const DEFAULT_BASE_DIR = process.env.ONLINEJUDGE_BASE_DIR || '/opt/onlinejudge';
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB
const FORBIDDEN_SANDBOX_ENV_KEYS = new Set([
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'LD_AUDIT',
  'LD_DEBUG',
  'LD_PROFILE',
  'LD_DYNAMIC_WEAK',
  'LD_ORIGIN_PATH',
  'LD_CONFIG_FILE',
  'GCONV_PATH',
  'GETCONF_DIR',
  'HOSTALIASES',
  'LOCPATH',
  'NLSPATH',
  'RESOLV_HOST_CONF',
  'RES_OPTIONS',
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
]);

function validateExtraEnvEntries(extraEnv) {
  if (!extraEnv || typeof extraEnv !== 'object' || Array.isArray(extraEnv)) {
    throw new Error('extraEnv must be a plain object');
  }
  const entries = [];
  for (const [key, value] of Object.entries(extraEnv)) {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.includes('=') ||
      key.includes('\0')
    ) {
      throw new Error(`Invalid sandbox environment variable name: "${key}"`);
    }
    const upper = key.toUpperCase();
    if (upper.startsWith('LD_') || FORBIDDEN_SANDBOX_ENV_KEYS.has(upper)) {
      throw new Error(`Forbidden sandbox environment override: "${key}"`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`Invalid sandbox environment value for "${key}"`);
    }
    entries.push([key, value]);
  }
  return entries;
}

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
    '--disable_proc',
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

  if (language === 'java') {
    args.push('--env', 'LD_LIBRARY_PATH=/opt/toolchain/lib');
  }

  for (const [k, v] of validateExtraEnvEntries(extraEnv)) {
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
  stdin,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  jobCgroupDir = null,
  abortSignal = null,
  spawnFn = spawn,
  killCgroupFn = killCgroupProcesses,
  processKillFn = process.kill,
}) {
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0) {
    throw new Error(`Invalid deadlineMs: ${deadlineMs}`);
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new Error(`Invalid maxOutputBytes: ${maxOutputBytes}`);
  }

  const startNs = process.hrtime.bigint();
  const deadlineNs = startNs + BigInt(deadlineMs) * 1_000_000n;

  return new Promise((resolve, reject) => {
    const child = spawnFn(executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalOutputBytes = 0;
    let outputLimitExceeded = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killing = false;
    let timer = null;

    const clearCleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      destroyStreams();
      killSandbox();
    };

    const killSandbox = () => {
      if (killing) return;
      killing = true;
      Promise.resolve()
        .then(() =>
          jobCgroupDir ? killCgroupFn(jobCgroupDir, processKillFn) : undefined
        )
        .catch(() => {})
        .finally(() => {
          terminateProcessTree(child, processKillFn);
        });
    };

    const destroyStreams = () => {
      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    };

    const appendOutputChunk = (targetChunks, chunk) => {
      if (settled || outputLimitExceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxOutputBytes - totalOutputBytes;
      if (buf.length <= remaining) {
        targetChunks.push(buf);
        totalOutputBytes += buf.length;
        return;
      }
      if (remaining > 0) {
        targetChunks.push(buf.subarray(0, remaining));
        totalOutputBytes += remaining;
      }
      outputLimitExceeded = true;
      destroyStreams();
      killSandbox();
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
      killSandbox();
    };

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE / stream destruction when sandboxed process exits early
      });
      if (stdin !== undefined && stdin !== null) {
        const inputBuf = Buffer.isBuffer(stdin)
          ? stdin
          : Buffer.from(String(stdin), 'utf8');
        if (inputBuf.length > 0) {
          child.stdin.end(inputBuf);
        } else {
          child.stdin.end();
        }
      } else {
        child.stdin.end();
      }
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        appendOutputChunk(stdoutChunks, chunk);
      });
      child.stdout.on('error', () => {});
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        appendOutputChunk(stderrChunks, chunk);
      });
      child.stderr.on('error', () => {});
    }

    child.on('exit', () => {
      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearCleanup();
      destroyStreams();
      reject(err);
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearCleanup();
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        outputBytes: totalOutputBytes,
        outputLimitExceeded,
        timedOut,
        aborted,
        durationMs,
      });
    });

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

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
  stdin,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  abortSignal = null,
  limitsOverride = {},
  resourceProfile,
  cgroupOptions = {},
  seccompPolicyPath,
  seccompPolicyDir,
  rootfsDir,
  toolchainDir,
  quiet = true,
  extraEnv = {},
}) {
  const effectiveProfile = resolveResourceProfile(resourceProfile);
  const isAzureSmall = effectiveProfile === RESOURCE_PROFILES.AZURE_SMALL;
  const limits =
    phase === 'compile'
      ? getCompileLimits(limitsOverride, { resourceProfile: effectiveProfile })
      : getExecutionLimits(language, limitsOverride, { resourceProfile: effectiveProfile });

  // Fail closed before creating cgroups if required seccomp policy is missing or invalid
  const resolvedSeccompPolicy = resolveSeccompPolicySync({
    language,
    phase,
    policyDir: seccompPolicyDir,
    overridePath: seccompPolicyPath,
  });

  const { profile, baseDir, jobsParent, jobCgroupDir } = await createJobCgroup(jobId, {
    ...cgroupOptions,
    resourceProfile: effectiveProfile,
  });

  try {
    // Pre-phase parent telemetry & OOM check for azure-small before spawning nsjail
    if (isAzureSmall) {
      await assertParentLocalOomClean({
        baseDir,
        jobsParent,
        daemonSubdir: profile.daemonSubdir,
        checkBase: true,
      });
    }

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

    const result = await runWithMonotonicDeadline({
      args,
      deadlineMs: limits.deadlineMs,
      stdin,
      maxOutputBytes,
      abortSignal,
      jobCgroupDir,
    });

    const cgroupTelemetry = await readCgroupTelemetry(jobCgroupDir);
    let aggregateOomKilled = null;
    let daemonOomKilled = null;

    if (isAzureSmall) {
      // Required parent telemetry: propagate CGROUP_PARENT_TELEMETRY_* errors directly
      const parentLocal = await checkParentLocalOom({
        baseDir,
        jobsParent,
        daemonSubdir: profile.daemonSubdir,
        checkBase: true,
        required: true,
      });
      aggregateOomKilled = parentLocal.aggregateOomKilled;
      daemonOomKilled = Boolean(parentLocal.daemonOomKilled || parentLocal.serviceOomKilled);
    } else {
      try {
        const parentLocal = await checkParentLocalOom({
          baseDir,
          jobsParent,
          daemonSubdir: profile.daemonSubdir,
          checkBase: Boolean(profile.requireDelegatedSubtree),
          required: false,
        });
        aggregateOomKilled = parentLocal.aggregateOomKilled;
        daemonOomKilled = parentLocal.daemonOomKilled;
      } catch (parentErr) {
        cgroupTelemetry.telemetryFailed = true;
        cgroupTelemetry.telemetryErrors.push(
          `parent memory.events.local inspection failed: ${parentErr?.message || parentErr}`
        );
      }
    }

    return {
      ...result,
      cgroupTelemetry: {
        ...cgroupTelemetry,
        aggregateOomKilled,
        daemonOomKilled,
      },
    };
  } finally {
    await cleanupJobCgroup(jobCgroupDir);
  }
}

module.exports = {
  DEFAULT_BASE_DIR,
  DEFAULT_MAX_OUTPUT_BYTES,
  buildNsjailArgs,
  terminateProcessTree,
  runWithMonotonicDeadline,
  runSandboxedJob,
};
