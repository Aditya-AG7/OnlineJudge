const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createJobWorkspace,
  cleanupJobWorkspace,
  PERMISSIONS,
} = require('../src/workspace');

async function getMode(targetPath) {
  const stat = await fs.stat(targetPath);
  return stat.mode & 0o777;
}

test('createJobWorkspace enforces exact directory and file permissions and cleans up', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-jobs-test-'));
  const jobId = 'job-perm-check-1';

  try {
    const ws = await createJobWorkspace(
      jobId,
      { 'main.c': 'int main(void) { return 0; }\n' },
      { jobsRoot: tmpRoot }
    );

    if (process.platform !== 'win32') {
      assert.equal(await getMode(ws.jobDir), PERMISSIONS.JOB_DIR);
      assert.equal(await getMode(ws.srcDir), PERMISSIONS.SRC_DIR);
      assert.equal(await getMode(ws.buildDir), PERMISSIONS.BUILD_DIR);
      assert.equal(await getMode(ws.metaDir), PERMISSIONS.META_DIR);
      assert.equal(
        await getMode(path.join(ws.srcDir, 'main.c')),
        PERMISSIONS.SRC_FILE
      );
    }

    const sourceContent = await fs.readFile(path.join(ws.srcDir, 'main.c'), 'utf8');
    assert.equal(sourceContent, 'int main(void) { return 0; }\n');

    await cleanupJobWorkspace(jobId, { jobsRoot: tmpRoot });
    await assert.rejects(fs.stat(ws.jobDir), { code: 'ENOENT' });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('createJobWorkspace rejects invalid jobId and path traversal filenames', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-jobs-invalid-'));

  try {
    await assert.rejects(
      createJobWorkspace('../escape', {}, { jobsRoot: tmpRoot }),
      /Invalid jobId/
    );
    await assert.rejects(
      createJobWorkspace('valid-job', { '../evil.c': 'x' }, { jobsRoot: tmpRoot }),
      /Path traversal/
    );
    await assert.rejects(
      createJobWorkspace('valid-job-2', { '/etc/passwd': 'x' }, { jobsRoot: tmpRoot }),
      /must be relative/
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('cleanupJobWorkspace safely unlinks symlinks and hard links without touching external targets or granting 0777', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-ws-links-'));
  const jobsRoot = path.join(tmpBase, 'jobs');
  const outsideFile = path.join(tmpBase, 'outside-secret.txt');
  const hardLinkedExternal = path.join(tmpBase, 'outside-hardlink.txt');

  try {
    await fs.writeFile(outsideFile, 'EXTERNAL_ORIGINAL', { encoding: 'utf8', mode: 0o640 });
    const outsideModeBefore = await getMode(outsideFile);
    await fs.writeFile(hardLinkedExternal, 'HARDLINK_ORIGINAL', { encoding: 'utf8', mode: 0o640 });
    const hardLinkModeBefore = await getMode(hardLinkedExternal);

    const ws = await createJobWorkspace('job-links-1', { 'main.c': 'int main(){return 0;}\n' }, { jobsRoot });
    const evilSymlink = path.join(ws.buildDir, 'escape-link');
    const nestedHardlink = path.join(ws.buildDir, 'hard-copy.txt');

    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, evilSymlink);
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows / sandbox may forbid file symlinks; symlink handling is also covered via fsOps mock
    }
    let hardlinkCreated = false;
    try {
      await fs.link(hardLinkedExternal, nestedHardlink);
      hardlinkCreated = true;
    } catch {
      // Unprivileged Windows / sandbox may forbid hard links; hard-link handling is also covered via fsOps mock
    }

    await cleanupJobWorkspace('job-links-1', { jobsRoot });

    await assert.rejects(fs.stat(ws.jobDir), { code: 'ENOENT' });
    assert.equal(await fs.readFile(outsideFile, 'utf8'), 'EXTERNAL_ORIGINAL');
    assert.equal(await getMode(outsideFile), outsideModeBefore);
    assert.equal(await fs.readFile(hardLinkedExternal, 'utf8'), 'HARDLINK_ORIGINAL');
    assert.equal(await getMode(hardLinkedExternal), hardLinkModeBefore);
    if (symlinkCreated) {
      await assert.rejects(fs.lstat(evilSymlink), { code: 'ENOENT' });
    }
    if (hardlinkCreated) {
      await assert.rejects(fs.lstat(nestedHardlink), { code: 'ENOENT' });
    }
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('cleanupJobWorkspace uses minimal non-world-writable permissions only after termination confirmation and rejects unsafe roots/mounts', async () => {
  const chmodCalls = [];
  const chownCalls = [];
  const unlinkedPaths = [];

  const myUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const jobsRoot = path.resolve('/mock/jobs');
  const jobDir = path.join(jobsRoot, 'job-perm-1');
  const buildDir = path.join(jobDir, 'build');
  const nestedRoDir = path.join(buildDir, 'ro-pkg');
  const hardLinkedFile = path.join(nestedRoDir, 'Artifact.class');
  const extSymlink = path.join(nestedRoDir, 'ext-sym');

  let roDirMode = 0o555;
  let roDirOwner = 65534;
  let childrenPresent = true;

  const makeStat = ({ isDir = false, isSymlink = false, mode = 0o755, dev = 42, uid = myUid, nlink = 1 }) => ({
    isDirectory: () => isDir && !isSymlink,
    isSymbolicLink: () => isSymlink,
    mode,
    dev,
    uid,
    nlink,
  });

  const mockFsOps = {
    async lstat(p) {
      if (p === jobsRoot) return makeStat({ isDir: true, mode: 0o711 });
      if (p === jobDir) return makeStat({ isDir: true, mode: 0o700 });
      if (p === buildDir) return makeStat({ isDir: true, mode: 0o733 });
      if (p === nestedRoDir) return makeStat({ isDir: true, mode: roDirMode, uid: roDirOwner });
      if (p === hardLinkedFile && childrenPresent) return makeStat({ isDir: false, mode: 0o444, nlink: 2, uid: 65534 });
      if (p === extSymlink && childrenPresent) return makeStat({ isSymlink: true, mode: 0o777, uid: 65534 });
      const err = new Error(`ENOENT ${p}`);
      err.code = 'ENOENT';
      throw err;
    },
    async readdir(p) {
      if (p === jobDir) return ['build'];
      if (p === buildDir) return ['ro-pkg'];
      if (p === nestedRoDir) {
        if ((roDirMode & 0o700) !== 0o700 || roDirOwner !== myUid) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return childrenPresent ? ['Artifact.class', 'ext-sym'] : [];
      }
      return [];
    },
    async chmod(p, mode) {
      chmodCalls.push({ p, mode });
      if (p === nestedRoDir) roDirMode = mode;
    },
    async chown(p, uid, gid) {
      chownCalls.push({ p, uid, gid });
      if (p === nestedRoDir) roDirOwner = uid;
    },
    async unlink(p) {
      unlinkedPaths.push(p);
      if (p === extSymlink) childrenPresent = false;
    },
    async rmdir() {
      // ok
    },
  };

  // 1. Refuse escalation when job termination / cgroup cleanup is NOT confirmed
  await assert.rejects(
    cleanupJobWorkspace('job-perm-1', {
      jobsRoot,
      fsOps: mockFsOps,
      confirmJobTerminated: false,
    }),
    /not confirmed/
  );
  await assert.rejects(
    cleanupJobWorkspace('job-perm-1', {
      jobsRoot,
      fsOps: mockFsOps,
      verifyJobCgroupsClean: async () => false,
    }),
    /cgroup is not empty/
  );
  assert.equal(chmodCalls.length, 0);
  assert.equal(chownCalls.length, 0);

  // 2. When terminated + cgroup clean is confirmed: chown sandbox dir to runner UID, chmod minimal (never 0o777, never chmod regular file or symlink)
  await cleanupJobWorkspace('job-perm-1', {
    jobsRoot,
    fsOps: mockFsOps,
    runnerUid: myUid,
    runnerGid: myUid,
    confirmJobTerminated: true,
    verifyJobCgroupsClean: async () => true,
  });

  assert.equal(chownCalls.length, 1);
  assert.equal(chownCalls[0].p, nestedRoDir);
  assert.equal(chmodCalls.length, 1);
  assert.equal(chmodCalls[0].p, nestedRoDir);
  assert.equal(chmodCalls[0].mode & 0o002, 0, 'Must never set world-writable bit');
  assert.notEqual(chmodCalls[0].mode, 0o777);
  assert.deepEqual(unlinkedPaths, [hardLinkedFile, extSymlink]);

  // 3. Reject unexpected symlink job root and unexpected mount boundary
  await assert.rejects(
    cleanupJobWorkspace('job-symlink-root', {
      jobsRoot,
      fsOps: {
        ...mockFsOps,
        async lstat(p) {
          if (p === jobsRoot) return makeStat({ isDir: true, dev: 42 });
          return makeStat({ isSymlink: true, dev: 42 });
        },
      },
    }),
    /unexpected symbolic link/
  );

  await assert.rejects(
    cleanupJobWorkspace('job-mount-escape', {
      jobsRoot,
      fsOps: {
        ...mockFsOps,
        async lstat(p) {
          if (p === jobsRoot) return makeStat({ isDir: true, dev: 42 });
          return makeStat({ isDir: true, dev: 99 });
        },
      },
    }),
    /mount boundary/
  );

  await assert.rejects(
    cleanupJobWorkspace('../bad', { jobsRoot, fsOps: mockFsOps }),
    /Invalid jobId/
  );
});
