const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EXECUTION_LIMITS,
  COMPILE_LIMITS,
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
