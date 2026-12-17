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
  if (
    typeof jobId !== 'string' ||
    !JOB_ID_PATTERN.test(jobId) ||
    jobId === '.' ||
    jobId === '..' ||
    jobId.startsWith('.')
  ) {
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

function isPermissionError(err) {
  return Boolean(err && (err.code === 'EACCES' || err.code === 'EPERM'));
}

async function ensureMinimalDirectoryCleanupAccess(dirPath, dirStat, fsOps, ownerIds = {}) {
  const modeBits = dirStat.mode & 0o777;
  const currentUid =
    ownerIds.uid !== undefined
      ? ownerIds.uid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;
  const currentGid =
    ownerIds.gid !== undefined
      ? ownerIds.gid
      : typeof process.getgid === 'function'
        ? process.getgid()
        : null;

  // Never change permissions on symlinks, non-directories, or multiply-linked files;
  // never grant world-writable (o+w) bits.
  if (currentUid !== null && dirStat.uid !== currentUid) {
    await fsOps.chown(dirPath, currentUid, currentGid ?? dirStat.gid);
  }

  const nextMode = (modeBits | 0o700) & 0o775;
  if (nextMode !== modeBits || (currentUid !== null && dirStat.uid !== currentUid)) {
    await fsOps.chmod(dirPath, nextMode);
  }
}

async function unlinkEntryWithEscalation(parentDirPath, entryPath, parentStat, ctx) {
  const { fsOps, confirmTermination, ownerIds } = ctx;
  try {
    await fsOps.unlink(entryPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    if (!isPermissionError(err)) throw err;
    await confirmTermination();
    await ensureMinimalDirectoryCleanupAccess(parentDirPath, parentStat, fsOps, ownerIds);
    await fsOps.unlink(entryPath);
  }
}

async function safeRemoveDirectoryRecursive(dirPath, expectedDev, ctx) {
  const { fsOps, confirmTermination, ownerIds } = ctx;

  let dirStat;
  try {
    dirStat = await fsOps.lstat(dirPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  if (dirStat.isSymbolicLink()) {
    throw new Error(`Refusing to traverse symbolic link directory during cleanup: "${dirPath}"`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Expected directory for recursive cleanup, got non-directory: "${dirPath}"`);
  }
  if (expectedDev !== null && expectedDev !== undefined && dirStat.dev !== expectedDev) {
    throw new Error(`Refusing to cross unexpected filesystem mount boundary at "${dirPath}"`);
  }

  let entryNames;
  try {
    entryNames = await fsOps.readdir(dirPath);
  } catch (err) {
    if (!isPermissionError(err)) {
      throw err;
    }
    await confirmTermination();
    await ensureMinimalDirectoryCleanupAccess(dirPath, dirStat, fsOps, ownerIds);
    entryNames = await fsOps.readdir(dirPath);
  }

  for (const name of entryNames) {
    const childPath = path.join(dirPath, name);
    let childStat;
    try {
      childStat = await fsOps.lstat(childPath);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }

    if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
      await safeRemoveDirectoryRecursive(childPath, expectedDev, ctx);
      continue;
    }

    // Never dereference symlinks or chmod regular files / hard links (nlink > 1);
    // unlink the entry directly, escalating only parent directory access if needed.
    await unlinkEntryWithEscalation(dirPath, childPath, dirStat, ctx);
  }

  try {
    await fsOps.rmdir(dirPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    if (!isPermissionError(err)) throw err;
    await confirmTermination();
    await ensureMinimalDirectoryCleanupAccess(dirPath, dirStat, fsOps, ownerIds);
    await fsOps.rmdir(dirPath);
  }
}

/**
 * Safely removes a direct per-job workspace beneath jobsRoot.
 *
 * Precondition assumptions: sandbox processes for the job have already been killed
 * and the corresponding cgroup is empty/removed before directory permission adjustments
 * are attempted. Path checks cannot eliminate all kernel TOCTOU races if an untrusted
 * live process remains active inside the directory.
 */
async function cleanupJobWorkspace(jobId, options = {}) {
  validateJobId(jobId);

  const fsOps = options.fsOps || {
    lstat: fs.lstat,
    readdir: fs.readdir,
    unlink: fs.unlink,
    rmdir: fs.rmdir,
    chmod: fs.chmod,
    chown: fs.chown,
  };

  const jobsRoot = path.resolve(options.jobsRoot || DEFAULT_JOBS_DIR);
  let rootStat;
  try {
    rootStat = await fsOps.lstat(jobsRoot);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Unsafe jobsRoot "${jobsRoot}": must be a real non-symlink directory`);
  }

  const jobDir = path.join(jobsRoot, jobId);
  if (path.dirname(jobDir) !== jobsRoot || path.basename(jobDir) !== jobId) {
    throw new Error(`Resolved workspace "${jobDir}" is not a direct child of jobsRoot "${jobsRoot}"`);
  }

  let jobStat;
  try {
    jobStat = await fsOps.lstat(jobDir);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  if (jobStat.isSymbolicLink()) {
    throw new Error(`Refusing workspace cleanup: "${jobDir}" is an unexpected symbolic link`);
  }
  if (!jobStat.isDirectory()) {
    throw new Error(`Refusing workspace cleanup: "${jobDir}" is not a directory`);
  }
  if (rootStat.dev !== undefined && jobStat.dev !== rootStat.dev) {
    throw new Error(`Refusing workspace cleanup: "${jobDir}" crosses an unexpected mount boundary`);
  }

  let terminationConfirmed = false;
  const confirmTermination = async () => {
    if (terminationConfirmed) return;
    if (options.confirmJobTerminated === false) {
      throw new Error(
        `Refusing cleanup permission escalation for "${jobId}": sandbox job termination and cgroup cleanup are not confirmed`
      );
    }
    if (typeof options.verifyJobCgroupsClean === 'function') {
      const clean = await options.verifyJobCgroupsClean(jobId);
      if (!clean) {
        throw new Error(
          `Refusing cleanup permission escalation for "${jobId}": sandbox cgroup is not empty or still exists`
        );
      }
    }
    terminationConfirmed = true;
  };

  await safeRemoveDirectoryRecursive(jobDir, rootStat.dev, {
    fsOps,
    confirmTermination,
    ownerIds: {
      uid: options.runnerUid,
      gid: options.runnerGid,
    },
  });
}

module.exports = {
  DEFAULT_JOBS_DIR,
  PERMISSIONS,
  validateJobId,
  createJobWorkspace,
  cleanupJobWorkspace,
};
