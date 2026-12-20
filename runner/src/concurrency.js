const { RESOURCE_PROFILES, resolveResourceProfile } = require('./resourceLimits');

const DEFAULT_MAX_CONCURRENT_JOBS = 2;

function parseAzureSmallConcurrency(raw, label = 'RUNNER_MAX_CONCURRENT_JOBS') {
  if (raw === undefined || raw === null || raw === '') {
    throw new Error(
      `Invalid ${label}: azure-small profile requires ${label}=1`
    );
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw !== 1) {
      throw new Error(
        `Invalid ${label} "${raw}": azure-small profile requires ${label}=1`
      );
    }
    return 1;
  }
  if (typeof raw !== 'string' || !/^1$/.test(raw)) {
    throw new Error(
      `Invalid ${label} "${String(raw)}": azure-small profile requires ${label}=1`
    );
  }
  return 1;
}

function parseMaxConcurrentJobs(
  raw = process.env.RUNNER_MAX_CONCURRENT_JOBS,
  { resourceProfile } = {}
) {
  const profile = resolveResourceProfile(resourceProfile);

  if (profile === RESOURCE_PROFILES.AZURE_SMALL) {
    return parseAzureSmallConcurrency(raw, 'RUNNER_MAX_CONCURRENT_JOBS');
  }

  // Standard profile preserves pre-phase fallback behavior
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_MAX_CONCURRENT_JOBS;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_CONCURRENT_JOBS;
  }
  return parsed;
}

function createConcurrencyLimiter(maxConcurrent, { resourceProfile } = {}) {
  const profile = resolveResourceProfile(resourceProfile);
  let normalizedExplicit = null;

  if (maxConcurrent !== undefined && maxConcurrent !== null) {
    if (profile === RESOURCE_PROFILES.AZURE_SMALL) {
      normalizedExplicit = parseAzureSmallConcurrency(maxConcurrent, 'maxConcurrentJobs');
    } else if (typeof maxConcurrent === 'number' && Number.isInteger(maxConcurrent) && maxConcurrent >= 1) {
      normalizedExplicit = maxConcurrent;
    }
  }

  let active = 0;

  function getLimit() {
    if (normalizedExplicit !== null) {
      return normalizedExplicit;
    }
    return parseMaxConcurrentJobs(undefined, { resourceProfile: profile });
  }

  if (profile === RESOURCE_PROFILES.AZURE_SMALL) {
    getLimit();
  }

  return {
    tryAcquire() {
      const limit = getLimit();
      if (active >= limit) {
        return false;
      }
      active += 1;
      return true;
    },
    release() {
      if (active > 0) {
        active -= 1;
      }
    },
    get activeCount() {
      return active;
    },
    get maxLimit() {
      return getLimit();
    },
  };
}

module.exports = {
  DEFAULT_MAX_CONCURRENT_JOBS,
  parseMaxConcurrentJobs,
  createConcurrencyLimiter,
};
