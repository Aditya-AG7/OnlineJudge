const fs = require('node:fs/promises');
const path = require('node:path');
const { prepareJobsCgroupParent, cleanupJobCgroup } = require('./cgroups');
const { DEFAULT_JOBS_DIR } = require('./workspace');

async function verifyRunnerStartupEnvironment(options = {}) {
  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  const cgroupOptions = options.cgroupOptions || null;
  const hasMockCgroupOptions = Boolean(cgroupOptions && Object.keys(cgroupOptions).length > 0);

  if (process.platform !== 'linux' && !hasMockCgroupOptions) {
    return {
      verified: false,
      cleanedCgroups: 0,
      cleanedWorkspaces: 0,
      reason: 'Linux cgroups v2 startup cleanup verification cannot run on non-Linux host',
    };
  }

  let cleanedCgroups = 0;
  let cleanedWorkspaces = 0;

  try {
    const { jobsParent } = await prepareJobsCgroupParent(cgroupOptions || {});
    const cgroupEntries = await fs.readdir(jobsParent, { withFileTypes: true });
    for (const entry of cgroupEntries) {
      if (!entry.isDirectory()) continue;
      const childDir = path.join(jobsParent, entry.name);
      await cleanupJobCgroup(childDir, cgroupOptions || {});
      cleanedCgroups += 1;
    }

    const remainingCgroups = await fs.readdir(jobsParent, { withFileTypes: true });
    if (remainingCgroups.some((e) => e.isDirectory())) {
      return {
        verified: false,
        cleanedCgroups,
        cleanedWorkspaces,
        reason: 'Residual job cgroup directories remain after startup cleanup',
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
      await fs.rm(path.join(jobsRoot, entry.name), { recursive: true, force: true });
      cleanedWorkspaces += 1;
    }

    return {
      verified: true,
      cleanedCgroups,
      cleanedWorkspaces,
      reason: null,
    };
  } catch (err) {
    return {
      verified: false,
      cleanedCgroups,
      cleanedWorkspaces,
      reason: err?.message || 'Runner startup environment cleanup verification failed',
    };
  }
}

module.exports = {
  verifyRunnerStartupEnvironment,
};
