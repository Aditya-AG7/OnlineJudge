const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SECCOMP_DIR =
  process.env.SECCOMP_POLICY_DIR ||
  path.resolve(__dirname, '..', 'config', 'seccomp');

const EXECUTION_POLICY_MAP = Object.freeze({
  c: 'c.kafel',
  cpp: 'cpp.kafel',
  python: 'python.kafel',
  java: 'java.kafel',
  javascript: 'javascript.kafel',
});

const COMPILE_POLICY_FILE = 'compile.kafel';

class SeccompPolicyError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'SeccompPolicyError';
    this.code = code;
    if (cause) {
      this.cause = cause;
    }
  }
}

function getSeccompPolicyPath({
  language,
  phase = 'execute',
  policyDir = DEFAULT_SECCOMP_DIR,
  overridePath = null,
} = {}) {
  if (overridePath) {
    if (typeof overridePath !== 'string' || overridePath.trim() === '') {
      throw new SeccompPolicyError(
        'SECCOMP_POLICY_INVALID',
        'Seccomp policy override path must be a non-empty string'
      );
    }
    return path.resolve(overridePath);
  }

  if (phase === 'compile') {
    return path.resolve(policyDir, COMPILE_POLICY_FILE);
  }

  if (phase === 'execute') {
    const fileName = EXECUTION_POLICY_MAP[language];
    if (!fileName) {
      throw new SeccompPolicyError(
        'SECCOMP_UNSUPPORTED_LANGUAGE',
        `Unsupported language for seccomp policy: "${language}"`
      );
    }
    return path.resolve(policyDir, fileName);
  }

  throw new SeccompPolicyError(
    'SECCOMP_INVALID_PHASE',
    `Unsupported phase for seccomp policy: "${phase}"`
  );
}

function validateSeccompPolicyFileSync(policyPath) {
  let stat;
  try {
    stat = fs.statSync(policyPath);
  } catch (err) {
    throw new SeccompPolicyError(
      'SECCOMP_POLICY_MISSING',
      `Required seccomp policy file not found: ${policyPath}`,
      err
    );
  }

  if (!stat.isFile()) {
    throw new SeccompPolicyError(
      'SECCOMP_POLICY_INVALID',
      `Seccomp policy path is not a regular file: ${policyPath}`
    );
  }

  let content;
  try {
    content = fs.readFileSync(policyPath, 'utf8');
  } catch (err) {
    throw new SeccompPolicyError(
      'SECCOMP_POLICY_UNREADABLE',
      `Unable to read seccomp policy file ${policyPath}: ${err.message}`,
      err
    );
  }

  if (!content.trim()) {
    throw new SeccompPolicyError(
      'SECCOMP_POLICY_INVALID',
      `Seccomp policy file is empty: ${policyPath}`
    );
  }

  if (!/\bPOLICY\s+\w+\s*\{/.test(content) || !/\bUSE\s+\w+\s+DEFAULT\s+(KILL|KILL_PROCESS)\b/.test(content)) {
    throw new SeccompPolicyError(
      'SECCOMP_POLICY_INVALID',
      `Seccomp policy file must define a POLICY and enforce DEFAULT KILL or DEFAULT KILL_PROCESS: ${policyPath}`
    );
  }

  return policyPath;
}

function resolveSeccompPolicySync(options = {}) {
  const policyPath = getSeccompPolicyPath(options);
  return validateSeccompPolicyFileSync(policyPath);
}

module.exports = {
  DEFAULT_SECCOMP_DIR,
  EXECUTION_POLICY_MAP,
  COMPILE_POLICY_FILE,
  SeccompPolicyError,
  getSeccompPolicyPath,
  validateSeccompPolicyFileSync,
  resolveSeccompPolicySync,
};
