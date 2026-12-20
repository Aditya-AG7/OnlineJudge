const KB = 1024;
const MB = 1024 * KB;

const DEFAULT_CPU_MS_PER_SEC = 1000;

const RESOURCE_PROFILES = Object.freeze({
  STANDARD: 'standard',
  AZURE_SMALL: 'azure-small',
});

const DEFAULT_RESOURCE_PROFILE = RESOURCE_PROFILES.STANDARD;
const VALID_RESOURCE_PROFILES = new Set(Object.values(RESOURCE_PROFILES));

const EXECUTION_LIMITS = Object.freeze({
  c: Object.freeze({
    memoryBytes: 134217728, // 128 MiB
    pidsMax: 1,
    cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
    rlimitAsMb: 256,
    rlimitFsizeMb: 16,
    rlimitStackMb: 64,
    deadlineMs: 5000,
  }),
  cpp: Object.freeze({
    memoryBytes: 134217728, // 128 MiB
    pidsMax: 1,
    cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
    rlimitAsMb: 256,
    rlimitFsizeMb: 16,
    rlimitStackMb: 64,
    deadlineMs: 5000,
  }),
  python: Object.freeze({
    memoryBytes: 268435456, // 256 MiB
    pidsMax: 5,
    cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
    rlimitAsMb: 512,
    rlimitFsizeMb: 16,
    rlimitStackMb: 64,
    deadlineMs: 5000,
  }),
  javascript: Object.freeze({
    memoryBytes: 268435456, // 256 MiB
    pidsMax: 30,
    cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
    rlimitAsMb: 4096,
    rlimitFsizeMb: 16,
    rlimitStackMb: 64,
    deadlineMs: 5000,
  }),
  java: Object.freeze({
    memoryBytes: 536870912, // 512 MiB
    pidsMax: 30,
    cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
    rlimitAsMb: 4096,
    rlimitFsizeMb: 16,
    rlimitStackMb: 64,
    deadlineMs: 10000,
  }),
});

const COMPILE_LIMITS = Object.freeze({
  memoryBytes: 536870912, // 512 MiB
  pidsMax: 32,
  cpuMsPerSec: DEFAULT_CPU_MS_PER_SEC,
  rlimitAsMb: 4096,
  rlimitFsizeMb: 64,
  rlimitStackMb: 64,
  deadlineMs: 15000,
});

const AZURE_SMALL_EXECUTION_LIMITS = Object.freeze({
  c: EXECUTION_LIMITS.c,
  cpp: EXECUTION_LIMITS.cpp,
  python: EXECUTION_LIMITS.python,
  javascript: EXECUTION_LIMITS.javascript,
  java: Object.freeze({
    ...EXECUTION_LIMITS.java,
    memoryBytes: 301989888, // 288 MiB
  }),
});

const AZURE_SMALL_COMPILE_LIMITS = Object.freeze({
  ...COMPILE_LIMITS,
  memoryBytes: 301989888, // 288 MiB
});

const AZURE_SMALL_AGGREGATE_CGROUP_LIMITS = Object.freeze({
  memoryMaxBytes: 335544320, // 320 MiB
  memorySwapMaxBytes: 0,
  pidsMax: 64,
});

const AZURE_SMALL_SERVICE_CGROUP_LIMITS = Object.freeze({
  memoryMaxBytes: 469762048, // 448 MiB
  memoryHighBytes: 402653184, // 384 MiB
  memorySwapMaxBytes: 0,
  pidsMax: 128,
  cpuMax: '125000 100000',
});

const PROFILE_DEFINITIONS = Object.freeze({
  [RESOURCE_PROFILES.STANDARD]: Object.freeze({
    name: RESOURCE_PROFILES.STANDARD,
    execution: EXECUTION_LIMITS,
    compile: COMPILE_LIMITS,
    aggregateCgroup: null,
    serviceCgroup: null,
  }),
  [RESOURCE_PROFILES.AZURE_SMALL]: Object.freeze({
    name: RESOURCE_PROFILES.AZURE_SMALL,
    execution: AZURE_SMALL_EXECUTION_LIMITS,
    compile: AZURE_SMALL_COMPILE_LIMITS,
    aggregateCgroup: AZURE_SMALL_AGGREGATE_CGROUP_LIMITS,
    serviceCgroup: AZURE_SMALL_SERVICE_CGROUP_LIMITS,
  }),
});

const POSITIVE_SAFE_INT_FIELDS = Object.freeze([
  'memoryBytes',
  'pidsMax',
  'cpuMsPerSec',
  'rlimitAsMb',
  'rlimitFsizeMb',
  'rlimitStackMb',
  'deadlineMs',
]);

function resolveResourceProfile(raw = process.env.RUNNER_RESOURCE_PROFILE) {
  if (raw === undefined) {
    return DEFAULT_RESOURCE_PROFILE;
  }
  if (typeof raw !== 'string' || !VALID_RESOURCE_PROFILES.has(raw)) {
    throw new Error(
      `Invalid RUNNER_RESOURCE_PROFILE "${String(raw)}". Supported profiles: standard, azure-small`
    );
  }
  return raw;
}

function getProfileDefinition(resourceProfile) {
  const profile = resolveResourceProfile(resourceProfile);
  return PROFILE_DEFINITIONS[profile];
}

function validateLimits(limits, ceiling = null, profileName = null) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new Error('Resource limits must be an object');
  }

  for (const field of POSITIVE_SAFE_INT_FIELDS) {
    const val = limits[field];
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new Error(`Invalid resource limit "${field}": ${val}`);
    }
    if (ceiling && val > ceiling[field]) {
      throw new Error(
        `Resource limit "${field}" (${val}) exceeds ${profileName || 'profile'} ceiling (${ceiling[field]})`
      );
    }
  }

  return Object.freeze({ ...limits });
}

function getExecutionLimits(language, overrides = {}, options = {}) {
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) {
    throw new Error('Resource limit overrides must be a plain object');
  }
  const def = getProfileDefinition(options.resourceProfile);
  const base = def.execution[language];
  if (!base) {
    throw new Error(`Unsupported language for resource limits: "${language}"`);
  }
  const enforceCeiling = def.name === RESOURCE_PROFILES.AZURE_SMALL ? base : null;
  return validateLimits({ ...base, ...overrides }, enforceCeiling, def.name);
}

function getCompileLimits(overrides = {}, options = {}) {
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) {
    throw new Error('Resource limit overrides must be a plain object');
  }
  const def = getProfileDefinition(options.resourceProfile);
  const base = def.compile;
  const enforceCeiling = def.name === RESOURCE_PROFILES.AZURE_SMALL ? base : null;
  return validateLimits({ ...base, ...overrides }, enforceCeiling, def.name);
}

function toNsjailTimeLimitSeconds(deadlineMs) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    throw new Error(`Invalid deadlineMs: ${deadlineMs}`);
  }
  return Math.max(1, Math.ceil(deadlineMs / 1000));
}

module.exports = {
  MB,
  DEFAULT_CPU_MS_PER_SEC,
  RESOURCE_PROFILES,
  DEFAULT_RESOURCE_PROFILE,
  EXECUTION_LIMITS,
  COMPILE_LIMITS,
  AZURE_SMALL_EXECUTION_LIMITS,
  AZURE_SMALL_COMPILE_LIMITS,
  AZURE_SMALL_AGGREGATE_CGROUP_LIMITS,
  AZURE_SMALL_SERVICE_CGROUP_LIMITS,
  PROFILE_DEFINITIONS,
  resolveResourceProfile,
  getProfileDefinition,
  getExecutionLimits,
  getCompileLimits,
  validateLimits,
  toNsjailTimeLimitSeconds,
};
