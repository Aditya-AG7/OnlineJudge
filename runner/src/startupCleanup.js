const fs = require('node:fs/promises');
const path = require('node:path');
const { prepareJobsCgroupParent, cleanupJobCgroup } = require('./cgroups');
const { DEFAULT_JOBS_DIR, cleanupJobWorkspace } = require('./workspace');
const {
  readCleanupFailureState,
  persistCleanupFailureState,
} = require('./cleanupState');

async function persistStartupFailureIfEnabled(reason, options) {
  const persistenceEnabled =
    options.persistOnFailure !== false &&
    Boolean(options.persistOnFailure || options.stateOptions);
  if (!persistenceEnabled) {
    return { persisted: false, writeError: null };
  }
  const persistStateFn = options.persistCleanupFailureState || persistCleanupFailureState;
  try {
    await persistStateFn(
      {
        reason,
        source: 'startup',
        runnerInstanceId: options.runnerInstanceId || null,
      },
      options.stateOptions || {}
    );
    return { persisted: true, writeError: null };
  } catch (err) {
    return {
      persisted: false,
      writeError: err?.message || 'Unable to persist startup cleanup failure state',
    };
  }
}

async function verifyRunnerStartupEnvironment(options = {}) {
  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  const cgroupOptions = options.cgroupOptions || null;
  const stateOptions = options.stateOptions || {};
  const hasMockCgroupOptions = Boolean(cgroupOptions && Object.keys(cgroupOptions).length > 0);
  const prepareParentFn = options.prepareJobsCgroupParent || prepareJobsCgroupParent;
  const cleanupCgroupFn = options.cleanupJobCgroup || cleanupJobCgroup;
  const cleanupWorkspaceFn = options.cleanupJobWorkspace || cleanupJobWorkspace;

  // Fail closed first if unresolved cleanup-failure state exists on disk (or is corrupted/unreadable).
  // An ordinary service restart must never silently wipe prior unresolved failure state.
  const persistedState = await readCleanupFailureState(stateOptions);
  if (persistedState.cleanupFailed) {
    return {
      verified: false,
      cleanupFailed: true,
      persistentCleanupFailed: true,
      stateFilePath: persistedState.stateFilePath,
      cleanedCgroups: 0,
      cleanedWorkspaces: 0,
      reason: `Unresolved persistent cleanup failure (${persistedState.stateFilePath}): ${persistedState.reason}`,
    };
  }

  if (process.platform !== 'linux' && !hasMockCgroupOptions) {
    return {
      verified: false,
      cleanupFailed: false,
      persistentCleanupFailed: false,
      cleanedCgroups: 0,
      cleanedWorkspaces: 0,
      reason: 'Linux cgroups v2 startup cleanup verification cannot run on non-Linux host',
    };
  }

  let cleanedCgroups = 0;
  let cleanedWorkspaces = 0;
  let cleanupAttempted = false;

  try {
    const { jobsParent } = await prepareParentFn(cgroupOptions || {});
    const cgroupEntries = await fs.readdir(jobsParent, { withFileTypes: true });
    for (const entry of cgroupEntries) {
      if (!entry.isDirectory()) continue;
      const childDir = path.join(jobsParent, entry.name);
      cleanupAttempted = true;
      await cleanupCgroupFn(childDir, cgroupOptions || {});
      cleanedCgroups += 1;
    }

    const remainingCgroups = await fs.readdir(jobsParent, { withFileTypes: true });
    if (remainingCgroups.some((e) => e.isDirectory())) {
      const reason = 'Residual job cgroup directories remain after startup cleanup';
      const persistRes = await persistStartupFailureIfEnabled(reason, options);
      return {
        verified: false,
        cleanupFailed: true,
        persistentCleanupFailed: Boolean(persistRes.persisted),
        stateWriteError: persistRes.writeError,
        cleanedCgroups,
        cleanedWorkspaces,
        reason: persistRes.writeError ? `${reason} (state write failed: ${persistRes.writeError})` : reason,
      };
    }

    let workspaceEntries = [];
    try {
      workspaceEntries = await fs.readdir(jobsRoot, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw err;
      }
    }

    for (const entry of workspaceEntries) {
      if (!entry.name.startsWith('job-')) continue;
      cleanupAttempted = true;
      await cleanupWorkspaceFn(entry.name, {
        jobsRoot,
        confirmJobTerminated: true,
        verifyJobCgroupsClean: async () => {
          const postCgroups = await fs.readdir(jobsParent, { withFileTypes: true });
          return !postCgroups.some((e) => e.isDirectory());
        },
      });
      cleanedWorkspaces += 1;
    }

    return {
      verified: true,
      cleanupFailed: false,
      persistentCleanupFailed: false,
      cleanedCgroups,
      cleanedWorkspaces,
      reason: null,
    };
  } catch (err) {
    const baseReason = err?.message || 'Runner startup environment cleanup verification failed';
    let persistRes = { persisted: false, writeError: null };
    if (cleanupAttempted) {
      persistRes = await persistStartupFailureIfEnabled(baseReason, options);
    }
    return {
      verified: false,
      cleanupFailed: cleanupAttempted,
      persistentCleanupFailed: Boolean(persistRes.persisted),
      stateWriteError: persistRes.writeError,
      cleanedCgroups,
      cleanedWorkspaces,
      reason: persistRes.writeError
        ? `${baseReason} (state write failed: ${persistRes.writeError})`
        : baseReason,
    };
  }
}

async function inspectResidualState(jobsParent, jobsRoot) {
  const remainingCgroups = (await fs.readdir(jobsParent, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  let workspaceEntries = [];
  try {
    workspaceEntries = await fs.readdir(jobsRoot, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }

  const remainingWorkspaces = workspaceEntries
    .filter((entry) => entry.name.startsWith('job-'))
    .map((entry) => entry.name);

  return { remainingCgroups, remainingWorkspaces };
}

async function verifyRunnerShutdownClean(options = {}) {
  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  const cgroupOptions = options.cgroupOptions || null;
  const hasMockCgroupOptions = Boolean(cgroupOptions && Object.keys(cgroupOptions).length > 0);

  if (process.platform !== 'linux' && !hasMockCgroupOptions) {
    return { verified: true, remainingCgroups: [], remainingWorkspaces: [], reason: null };
  }

  try {
    const { jobsParent } = await prepareJobsCgroupParent(cgroupOptions || {});
    const { remainingCgroups, remainingWorkspaces } = await inspectResidualState(
      jobsParent,
      jobsRoot
    );

    if (remainingCgroups.length > 0 || remainingWorkspaces.length > 0) {
      return {
        verified: false,
        remainingCgroups,
        remainingWorkspaces,
        reason: `Residual runner state remains after shutdown (cgroups=${remainingCgroups.length}, workspaces=${remainingWorkspaces.length})`,
      };
    }

    return { verified: true, remainingCgroups: [], remainingWorkspaces: [], reason: null };
  } catch (err) {
    return {
      verified: false,
      remainingCgroups: [],
      remainingWorkspaces: [],
      reason: err?.message || 'Runner shutdown cleanup verification failed',
    };
  }
}

module.exports = {
  verifyRunnerStartupEnvironment,
  verifyRunnerShutdownClean,
};
