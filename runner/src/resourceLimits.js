const KB = 1024;
const MB = 1024 * KB;

const DEFAULT_CPU_MS_PER_SEC = 1000;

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
    rlimitAsMb: 1024,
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

function getExecutionLimits(language, overrides = {}) {
  const base = EXECUTION_LIMITS[language];
  if (!base) {
    throw new Error(`Unsupported language for resource limits: "${language}"`);
  }
  return validateLimits({ ...base, ...overrides });
}

function getCompileLimits(overrides = {}) {
  return validateLimits({ ...COMPILE_LIMITS, ...overrides });
}

function validateLimits(limits) {
  const positiveIntFields = [
    'memoryBytes',
    'pidsMax',
    'cpuMsPerSec',
    'rlimitAsMb',
    'rlimitFsizeMb',
    'rlimitStackMb',
    'deadlineMs',
  ];

  for (const field of positiveIntFields) {
    const val = limits[field];
    if (!Number.isInteger(val) || val <= 0) {
      throw new Error(`Invalid resource limit "${field}": ${val}`);
    }
  }

  return Object.freeze({ ...limits });
}

function toNsjailTimeLimitSeconds(deadlineMs) {
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0) {
    throw new Error(`Invalid deadlineMs: ${deadlineMs}`);
  }
  return Math.max(1, Math.ceil(deadlineMs / 1000));
}

module.exports = {
  MB,
  DEFAULT_CPU_MS_PER_SEC,
  EXECUTION_LIMITS,
  COMPILE_LIMITS,
  getExecutionLimits,
  getCompileLimits,
  validateLimits,
  toNsjailTimeLimitSeconds,
};
