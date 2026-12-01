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
