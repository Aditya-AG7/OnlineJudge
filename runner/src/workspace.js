const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_JOBS_DIR = process.env.JOBS_DIR || '/opt/onlinejudge/jobs';

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const SANDBOX_UID = 65534;
const SANDBOX_GID = 65534;

const PERMISSIONS = {
  JOBS_ROOT: 0o711,
  JOB_DIR: 0o700,
  SRC_DIR: 0o755,
  SRC_FILE: 0o644,
  BUILD_DIR: 0o733,
  META_DIR: 0o700,
};

function validateJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid jobId: "${jobId}"`);
  }
  return jobId;
}

function validateSourceFilePath(srcDir, fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0 || fileName.includes('\0')) {
    throw new Error(`Invalid source file name: "${fileName}"`);
  }
  if (path.isAbsolute(fileName)) {
    throw new Error(`Source file name must be relative: "${fileName}"`);
  }
  const normalized = path.posix.normalize(fileName.replace(/\\/g, '/'));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal is not allowed in source file name: "${fileName}"`);
  }
  const resolved = path.resolve(srcDir, normalized);
  const rel = path.relative(srcDir, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Resolved source path escapes src directory: "${fileName}"`);
  }
  return resolved;
}

async function ensureDirWithMode(dirPath, mode) {
  await fs.mkdir(dirPath, { recursive: true });
  await fs.chmod(dirPath, mode);
}

/**
 * Creates a per-job workspace under jobsRoot with the required permissions:
 * - job dir: 0700
 * - src dir: 0755, source files: 0644
 * - build dir: 0733
 * - meta dir: 0700
 */
async function createJobWorkspace(jobId, files = {}, options = {}) {
  validateJobId(jobId);
  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  const jobDir = path.join(jobsRoot, jobId);
  const srcDir = path.join(jobDir, 'src');
  const buildDir = path.join(jobDir, 'build');
  const metaDir = path.join(jobDir, 'meta');

  await fs.mkdir(jobsRoot, { recursive: true });
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    await fs.chmod(jobsRoot, PERMISSIONS.JOBS_ROOT);
  }
  await ensureDirWithMode(jobDir, PERMISSIONS.JOB_DIR);
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    await fs.chown(jobDir, SANDBOX_UID, SANDBOX_GID);
  }
  await ensureDirWithMode(srcDir, PERMISSIONS.SRC_DIR);
  await ensureDirWithMode(buildDir, PERMISSIONS.BUILD_DIR);
  await ensureDirWithMode(metaDir, PERMISSIONS.META_DIR);

  for (const [fileName, content] of Object.entries(files)) {
    const targetPath = validateSourceFilePath(srcDir, fileName);
    const parentDir = path.dirname(targetPath);
    if (parentDir !== srcDir) {
      await ensureDirWithMode(parentDir, PERMISSIONS.SRC_DIR);
    }
    await fs.writeFile(targetPath, content, { encoding: 'utf8' });
    await fs.chmod(targetPath, PERMISSIONS.SRC_FILE);
  }

  return { jobId, jobDir, srcDir, buildDir, metaDir };
}

async function cleanupJobWorkspace(jobId, options = {}) {
  validateJobId(jobId);
  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  const jobDir = path.join(jobsRoot, jobId);
  await fs.rm(jobDir, { recursive: true, force: true });
}

module.exports = {
  DEFAULT_JOBS_DIR,
  PERMISSIONS,
  validateJobId,
  createJobWorkspace,
  cleanupJobWorkspace,
};
