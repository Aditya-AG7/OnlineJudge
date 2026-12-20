const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RESOURCE_PROFILES,
  EXECUTION_LIMITS,
  COMPILE_LIMITS,
  AZURE_SMALL_EXECUTION_LIMITS,
  AZURE_SMALL_COMPILE_LIMITS,
  resolveResourceProfile,
  getExecutionLimits,
  getCompileLimits,
  toNsjailTimeLimitSeconds,
} = require('../src/resourceLimits');

test('execution limits match approved specification for all languages', () => {
  assert.equal(EXECUTION_LIMITS.c.memoryBytes, 134217728);
  assert.equal(EXECUTION_LIMITS.c.pidsMax, 1);
  assert.equal(EXECUTION_LIMITS.c.cpuMsPerSec, 1000);

  assert.equal(EXECUTION_LIMITS.cpp.memoryBytes, 134217728);
  assert.equal(EXECUTION_LIMITS.cpp.pidsMax, 1);
  assert.equal(EXECUTION_LIMITS.cpp.cpuMsPerSec, 1000);

  assert.equal(EXECUTION_LIMITS.python.memoryBytes, 268435456);
  assert.equal(EXECUTION_LIMITS.python.pidsMax, 5);
  assert.equal(EXECUTION_LIMITS.python.cpuMsPerSec, 1000);

  assert.equal(EXECUTION_LIMITS.javascript.memoryBytes, 268435456);
  assert.equal(EXECUTION_LIMITS.javascript.pidsMax, 30);
  assert.equal(EXECUTION_LIMITS.javascript.cpuMsPerSec, 1000);
  assert.equal(EXECUTION_LIMITS.javascript.rlimitAsMb, 4096);

  assert.equal(EXECUTION_LIMITS.java.memoryBytes, 536870912);
  assert.equal(EXECUTION_LIMITS.java.pidsMax, 30);
  assert.equal(EXECUTION_LIMITS.java.cpuMsPerSec, 1000);

  assert.equal(COMPILE_LIMITS.memoryBytes, 536870912);
  assert.equal(COMPILE_LIMITS.pidsMax, 32);
  assert.equal(COMPILE_LIMITS.cpuMsPerSec, 1000);
});

test('getExecutionLimits and getCompileLimits validate overrides and reject unknown languages', () => {
  assert.throws(() => getExecutionLimits('ruby'), /Unsupported language/);
  assert.throws(
    () => getExecutionLimits('c', { memoryBytes: 0 }),
    /Invalid resource limit/
  );
  assert.throws(
    () => getCompileLimits({ pidsMax: -1 }),
    /Invalid resource limit/
  );

  const custom = getExecutionLimits('python', { deadlineMs: 1500 });
  assert.equal(custom.deadlineMs, 1500);
  assert.equal(toNsjailTimeLimitSeconds(1500), 2);
  assert.equal(toNsjailTimeLimitSeconds(1000), 1);
});

test('resolveResourceProfile defaults to standard and rejects unknown or invalid profile names', () => {
  assert.equal(resolveResourceProfile(undefined), RESOURCE_PROFILES.STANDARD);
  assert.equal(resolveResourceProfile('standard'), RESOURCE_PROFILES.STANDARD);
  assert.equal(resolveResourceProfile('azure-small'), RESOURCE_PROFILES.AZURE_SMALL);

  // Must not fall back to CGROUP_PROFILE or accept invalid values
  const prevCgroup = process.env.CGROUP_PROFILE;
  const prevProfile = process.env.RUNNER_RESOURCE_PROFILE;
  try {
    process.env.CGROUP_PROFILE = 'ec2';
    delete process.env.RUNNER_RESOURCE_PROFILE;
    assert.equal(resolveResourceProfile(), RESOURCE_PROFILES.STANDARD);
  } finally {
    if (prevCgroup === undefined) delete process.env.CGROUP_PROFILE;
    else process.env.CGROUP_PROFILE = prevCgroup;
    if (prevProfile === undefined) delete process.env.RUNNER_RESOURCE_PROFILE;
    else process.env.RUNNER_RESOURCE_PROFILE = prevProfile;
  }

  for (const bad of [null, '', '   ', 'unknown', 'AZURE-SMALL', ' standard', 'local', 123, {}]) {
    assert.throws(() => resolveResourceProfile(bad), /Invalid RUNNER_RESOURCE_PROFILE/);
  }
});

test('azure-small profile enforces reduced Java and compilation ceilings while preserving standard profile', () => {
  assert.equal(AZURE_SMALL_EXECUTION_LIMITS.c.memoryBytes, 134217728);
  assert.equal(AZURE_SMALL_EXECUTION_LIMITS.cpp.memoryBytes, 134217728);
  assert.equal(AZURE_SMALL_EXECUTION_LIMITS.python.memoryBytes, 268435456);
  assert.equal(AZURE_SMALL_EXECUTION_LIMITS.javascript.memoryBytes, 268435456);
  assert.equal(AZURE_SMALL_EXECUTION_LIMITS.java.memoryBytes, 301989888);
  assert.equal(AZURE_SMALL_COMPILE_LIMITS.memoryBytes, 301989888);

  // Standard profile must remain 512 MiB for Java and compile
  assert.equal(getExecutionLimits('java', {}, { resourceProfile: 'standard' }).memoryBytes, 536870912);
  assert.equal(getCompileLimits({}, { resourceProfile: 'standard' }).memoryBytes, 536870912);

  // Azure-small preserves PIDs, CPU, rlimits, deadlines while capping memory
  const azJava = getExecutionLimits('java', {}, { resourceProfile: 'azure-small' });
  assert.equal(azJava.memoryBytes, 301989888);
  assert.equal(azJava.pidsMax, 30);
  assert.equal(azJava.cpuMsPerSec, 1000);
  assert.equal(azJava.rlimitAsMb, 4096);
  assert.equal(azJava.deadlineMs, 10000);

  const azCompile = getCompileLimits({}, { resourceProfile: 'azure-small' });
  assert.equal(azCompile.memoryBytes, 301989888);
  assert.equal(azCompile.pidsMax, 32);
  assert.equal(azCompile.deadlineMs, 15000);
});

test('azure-small rejects excessive or unsafe integer internal overrides while allowing lower valid overrides', () => {
  const lowerValid = getExecutionLimits('python', { memoryBytes: 67108864 }, { resourceProfile: 'azure-small' });
  assert.equal(lowerValid.memoryBytes, 67108864);

  assert.throws(
    () => getExecutionLimits('java', { memoryBytes: 536870912 }, { resourceProfile: 'azure-small' }),
    /exceeds azure-small ceiling/
  );
  assert.throws(
    () => getCompileLimits({ memoryBytes: 536870912 }, { resourceProfile: 'azure-small' }),
    /exceeds azure-small ceiling/
  );
  assert.throws(
    () => getExecutionLimits('c', { pidsMax: 2 }, { resourceProfile: 'azure-small' }),
    /exceeds azure-small ceiling/
  );
  for (const unsafeVal of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assert.throws(
      () => getExecutionLimits('python', { memoryBytes: unsafeVal }, { resourceProfile: 'azure-small' }),
      /Invalid resource limit/
    );
  }
});
