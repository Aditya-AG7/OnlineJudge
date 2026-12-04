const DEFAULT_MAX_CONCURRENT_JOBS = 2;

function parseMaxConcurrentJobs(raw = process.env.RUNNER_MAX_CONCURRENT_JOBS) {
  if (raw === undefined || raw === '') {
    return DEFAULT_MAX_CONCURRENT_JOBS;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_CONCURRENT_JOBS;
  }
  return parsed;
}

function createConcurrencyLimiter(maxConcurrent) {
  let active = 0;

  function getLimit() {
    if (typeof maxConcurrent === 'number' && Number.isInteger(maxConcurrent) && maxConcurrent >= 1) {
      return maxConcurrent;
    }
    return parseMaxConcurrentJobs();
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
