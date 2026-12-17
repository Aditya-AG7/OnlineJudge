const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_STATE_DIR = process.env.RUNNER_STATE_DIR || '/opt/onlinejudge/state';
const STATE_FILENAME = 'cleanup-failure.json';
const MAX_STATE_FILE_BYTES = 64 * 1024;
const VALID_SOURCES = new Set(['startup', 'execution', 'shutdown']);

function resolveStatePaths(options = {}) {
  const stateDir = path.resolve(options.stateDir || DEFAULT_STATE_DIR);
  const stateFilePath = path.join(stateDir, STATE_FILENAME);
  return { stateDir, stateFilePath };
}

function sanitizeFailureReason(reason) {
  const raw = typeof reason === 'string' && reason.trim()
    ? reason
    : 'Runner sandbox cleanup failure recorded';
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 512);
}

function validateFailureRecord(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.version !== 1 || parsed.cleanup_failed !== true) {
    return null;
  }
  if (typeof parsed.reason !== 'string' || parsed.reason.trim().length === 0) {
    return null;
  }
  if (typeof parsed.failed_at !== 'string' || parsed.failed_at.trim().length === 0) {
    return null;
  }
  if (typeof parsed.source !== 'string' || !VALID_SOURCES.has(parsed.source)) {
    return null;
  }
  return parsed;
}

/**
 * Reads persistent cleanup-failure state. Fails closed if the state directory or file
 * is an unexpected symlink, oversized, unreadable, or malformed JSON.
 */
async function readCleanupFailureState(options = {}) {
  const { stateDir, stateFilePath } = resolveStatePaths(options);

  try {
    const dirStat = await fs.lstat(stateDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        exists: true,
        corrupted: true,
        cleanupFailed: true,
        stateFilePath,
        record: null,
        reason: `Runner state directory "${stateDir}" is invalid or a symlink`,
      };
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        exists: false,
        corrupted: false,
        cleanupFailed: false,
        stateFilePath,
        record: null,
        reason: null,
      };
    }
    return {
      exists: true,
      corrupted: true,
      cleanupFailed: true,
      stateFilePath,
      record: null,
      reason: `Unable to inspect runner state directory "${stateDir}": ${err.message}`,
    };
  }

  let fileStat;
  try {
    fileStat = await fs.lstat(stateFilePath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        exists: false,
        corrupted: false,
        cleanupFailed: false,
        stateFilePath,
        record: null,
        reason: null,
      };
    }
    return {
      exists: true,
      corrupted: true,
      cleanupFailed: true,
      stateFilePath,
      record: null,
      reason: `Unable to stat cleanup-failure state file: ${err.message}`,
    };
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      exists: true,
      corrupted: true,
      cleanupFailed: true,
      stateFilePath,
      record: null,
      reason: 'Cleanup-failure state path is not a regular file',
    };
  }

  if (fileStat.size > MAX_STATE_FILE_BYTES) {
    return {
      exists: true,
      corrupted: true,
      cleanupFailed: true,
      stateFilePath,
      record: null,
      reason: 'Cleanup-failure state file exceeds maximum allowed size',
    };
  }

  try {
    const raw = await fs.readFile(stateFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    const valid = validateFailureRecord(parsed);
    if (!valid) {
      return {
        exists: true,
        corrupted: true,
        cleanupFailed: true,
        stateFilePath,
        record: null,
        reason: 'Cleanup-failure state file failed schema validation; operator recovery required',
      };
    }

    return {
      exists: true,
      corrupted: false,
      cleanupFailed: true,
      stateFilePath,
      record: valid,
      reason: valid.reason,
    };
  } catch (err) {
    return {
      exists: true,
      corrupted: true,
      cleanupFailed: true,
      stateFilePath,
      record: null,
      reason: `Cleanup-failure state file is corrupted or unreadable: ${err.message}`,
    };
  }
}

/**
 * Atomically persists non-secret cleanup-failure state outside release directories.
 */
async function persistCleanupFailureState(
  {
    reason,
    source = 'execution',
    runnerInstanceId = null,
    jobId = null,
  } = {},
  options = {}
) {
  const { stateDir, stateFilePath } = resolveStatePaths(options);

  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const dirStat = await fs.lstat(stateDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Unsafe runner state directory: "${stateDir}"`);
  }
  await fs.chmod(stateDir, 0o700);

  const normalizedSource = VALID_SOURCES.has(source) ? source : 'execution';
  const payload = {
    version: 1,
    cleanup_failed: true,
    source: normalizedSource,
    reason: sanitizeFailureReason(reason),
    failed_at: new Date().toISOString(),
    runner_instance_id:
      typeof runnerInstanceId === 'string' && runnerInstanceId.trim()
        ? runnerInstanceId.trim().slice(0, 128)
        : null,
    job_id:
      typeof jobId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(jobId)
        ? jobId
        : null,
  };

  const tmpPath = path.join(
    stateDir,
    `.cleanup-failure.tmp.${process.pid}.${crypto.randomUUID()}`
  );
  let handle;
  try {
    handle = await fs.open(tmpPath, 'w', 0o600);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, stateFilePath);
    await fs.chmod(stateFilePath, 0o600);
    return { stateFilePath, record: payload };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function acknowledgeCleanupRecovery({
  confirmCleanHost = false,
  stateOptions = {},
  verifyCleanFn = null,
} = {}) {
  if (confirmCleanHost !== true) {
    throw new Error('Explicit --confirm-clean-host acknowledgement is required');
  }

  const state = await readCleanupFailureState(stateOptions);
  if (!state.exists) {
    return { cleared: false, reason: 'No persistent cleanup-failure state file exists' };
  }

  if (typeof verifyCleanFn === 'function') {
    const clean = await verifyCleanFn();
    if (!clean || !clean.verified) {
      throw new Error(
        `Refusing recovery acknowledgement while residual cgroups or workspaces remain: ${
          clean?.reason || 'unverified host state'
        }`
      );
    }
  }

  await fs.rm(state.stateFilePath, { force: false });
  return {
    cleared: true,
    stateFilePath: state.stateFilePath,
    previousRecord: state.record,
  };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  if (!args.has('--acknowledge-recovery')) {
    console.error('Usage: node cleanupState.js --acknowledge-recovery --confirm-clean-host');
    process.exit(1);
  }
  const { verifyRunnerShutdownClean } = require('./startupCleanup');
  acknowledgeCleanupRecovery({
    confirmCleanHost: args.has('--confirm-clean-host'),
    verifyCleanFn: () => verifyRunnerShutdownClean(),
  })
    .then((res) => {
      console.log(JSON.stringify(res));
      process.exit(0);
    })
    .catch((err) => {
      console.error(`Recovery acknowledgement refused: ${err?.message || 'Unknown error'}`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_STATE_DIR,
  STATE_FILENAME,
  resolveStatePaths,
  readCleanupFailureState,
  persistCleanupFailureState,
  acknowledgeCleanupRecovery,
};
