const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  SeccompPolicyError,
  getSeccompPolicyPath,
  resolveSeccompPolicySync,
} = require('../src/seccomp');

test('resolveSeccompPolicySync resolves default compile and per-language execution policies', () => {
  const compilePath = resolveSeccompPolicySync({ phase: 'compile' });
  assert.ok(compilePath.endsWith(path.join('config', 'seccomp', 'compile.kafel')));

  for (const lang of ['c', 'cpp', 'python', 'java', 'javascript']) {
    const execPath = resolveSeccompPolicySync({ language: lang, phase: 'execute' });
    assert.ok(execPath.endsWith(path.join('config', 'seccomp', `${lang}.kafel`)));
  }
});

test('resolveSeccompPolicySync fails closed on missing, empty, or default-allow policies', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-seccomp-test-'));

  try {
    assert.throws(
      () => resolveSeccompPolicySync({ overridePath: path.join(tmpDir, 'missing.kafel') }),
      (err) => err instanceof SeccompPolicyError && err.code === 'SECCOMP_POLICY_MISSING'
    );

    const emptyFile = path.join(tmpDir, 'empty.kafel');
    await fs.writeFile(emptyFile, '   \n', 'utf8');
    assert.throws(
      () => resolveSeccompPolicySync({ overridePath: emptyFile }),
      (err) => err instanceof SeccompPolicyError && err.code === 'SECCOMP_POLICY_INVALID'
    );

    const allowDefaultFile = path.join(tmpDir, 'allow.kafel');
    await fs.writeFile(allowDefaultFile, 'POLICY p { KILL { ptrace } } USE p DEFAULT ALLOW\n', 'utf8');
    assert.throws(
      () => resolveSeccompPolicySync({ overridePath: allowDefaultFile }),
      (err) => err instanceof SeccompPolicyError && err.code === 'SECCOMP_POLICY_INVALID'
    );

    const killProcessFile = path.join(tmpDir, 'kp.kafel');
    await fs.writeFile(killProcessFile, 'POLICY p { ALLOW { read } } USE p DEFAULT KILL_PROCESS\n', 'utf8');
    assert.equal(resolveSeccompPolicySync({ overridePath: killProcessFile }), killProcessFile);

    assert.throws(
      () => getSeccompPolicyPath({ language: 'ruby', phase: 'execute' }),
      (err) => err instanceof SeccompPolicyError && err.code === 'SECCOMP_UNSUPPORTED_LANGUAGE'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
