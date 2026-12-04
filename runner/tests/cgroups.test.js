const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  CgroupError,
  getCgroupProfile,
  detectCgroupV2Mount,
  readSelfCgroupRelPath,
  createJobCgroup,
  cleanupJobCgroup,
  readCgroupTelemetry,
} = require('../src/cgroups');

async function createMockCgroupDir(dirPath, { controllers = 'cpu memory pids', subtree = '', procs = '' } = {}) {
  await fs.mkdir(dirPath, { recursive: true });
  await fs.writeFile(path.join(dirPath, 'cgroup.controllers'), `${controllers}\n`, 'utf8');
  await fs.writeFile(path.join(dirPath, 'cgroup.subtree_control'), subtree ? `${subtree}\n` : '', 'utf8');
  await fs.writeFile(path.join(dirPath, 'cgroup.procs'), procs ? `${procs}\n` : '', 'utf8');
}

test('getCgroupProfile keeps local Docker config separate from EC2 systemd config', () => {
  const localProfile = getCgroupProfile({ profile: 'local' });
  const ec2Profile = getCgroupProfile({
    profile: 'ec2',
    servicePath: '/system.slice/onlinejudge-runner.service',
  });

  assert.equal(localProfile.name, 'local');
  assert.equal(localProfile.requireDelegatedSubtree, false);
  assert.equal(localProfile.servicePath, null);

  assert.equal(ec2Profile.name, 'ec2');
  assert.equal(ec2Profile.requireDelegatedSubtree, true);
  assert.equal(ec2Profile.servicePath, '/system.slice/onlinejudge-runner.service');
});

test('detectCgroupV2Mount fails explicitly when cgroup2 is mounted read-only', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-ro-'));
  const mountsFile = path.join(tmpDir, 'mounts');
  try {
    await fs.writeFile(
      mountsFile,
      'cgroup /sys/fs/cgroup cgroup2 ro,nosuid,nodev,noexec,relatime 0 0\n',
      'utf8'
    );
    await assert.rejects(
      detectCgroupV2Mount('/sys/fs/cgroup', mountsFile),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_READ_ONLY'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createJobCgroup evacuates internal processes, enables controllers, and cleans up job cgroup', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-mock-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await createMockCgroupDir(cgRoot, {
      controllers: 'cpuset cpu io memory hugetlb pids rdma',
      subtree: '',
      procs: '1\n42',
    });

    // Pre-create daemon and jobs subtree files that the kernel normally populates upon mkdir
    const daemonDir = path.join(cgRoot, 'oj-daemon');
    await createMockCgroupDir(daemonDir, { controllers: 'cpu memory pids' });

    const jobsParent = path.join(cgRoot, 'oj-jobs');
    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });

    const jobDir = path.join(jobsParent, 'job-123');
    await createMockCgroupDir(jobDir, { controllers: 'cpu memory pids' });

    await fs.writeFile(
      mountsFile,
      `cgroup ${cgRoot} cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\n`,
      'utf8'
    );
    await fs.writeFile(selfCgFile, '0::/\n', 'utf8');

    assert.equal(await readSelfCgroupRelPath(selfCgFile), '/');

    const created = await createJobCgroup('job-123', {
      profile: 'local',
      cgroupRoot: cgRoot,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
    });

    assert.equal(created.jobCgroupDir, jobDir);
    assert.equal(
      (await fs.readFile(path.join(daemonDir, 'cgroup.procs'), 'utf8')).trim(),
      '42'
    );
    assert.match(
      await fs.readFile(path.join(cgRoot, 'cgroup.subtree_control'), 'utf8'),
      /\+cpu \+memory \+pids/
    );
    assert.match(
      await fs.readFile(path.join(jobsParent, 'cgroup.subtree_control'), 'utf8'),
      /\+cpu \+memory \+pids/
    );
    assert.match(
      await fs.readFile(path.join(jobDir, 'cgroup.subtree_control'), 'utf8'),
      /\+cpu \+memory \+pids/
    );

    // Simulate nsjail child cgroup left behind during forced termination
    const nsjailChild = path.join(jobDir, 'NSJAIL.999');
    await createMockCgroupDir(nsjailChild, { controllers: 'cpu memory pids', procs: '' });
    await fs.rm(path.join(nsjailChild, 'cgroup.controllers'));
    await fs.rm(path.join(nsjailChild, 'cgroup.subtree_control'));
    await fs.rm(path.join(nsjailChild, 'cgroup.procs'));
    await fs.rm(path.join(jobDir, 'cgroup.controllers'));
    await fs.rm(path.join(jobDir, 'cgroup.subtree_control'));
    await fs.rm(path.join(jobDir, 'cgroup.procs'));

    await cleanupJobCgroup(jobDir);
    await assert.rejects(fs.stat(jobDir), { code: 'ENOENT' });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createJobCgroup fails explicitly when required controller is missing', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-miss-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await createMockCgroupDir(cgRoot, { controllers: 'cpu memory' });
    await fs.writeFile(mountsFile, `cgroup ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, '0::/\n', 'utf8');

    await assert.rejects(
      createJobCgroup('job-missing-pids', {
        profile: 'local',
        cgroupRoot: cgRoot,
        mountsPath: mountsFile,
        selfCgroupPath: selfCgFile,
      }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_MISSING_CONTROLLERS'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('readCgroupTelemetry parses memory.peak, memory.events, and pids.events accurately', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-telemetry-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'memory.peak'), '134217728\n', 'utf8');
    await fs.writeFile(
      path.join(tmpDir, 'memory.events'),
      'low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\noom_group_kill 0\n',
      'utf8'
    );
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 2\n', 'utf8');

    const t = await readCgroupTelemetry(tmpDir);
    assert.equal(t.memoryPeakBytes, 134217728);
    assert.equal(t.oomKilled, true);
    assert.equal(t.pidsLimitHit, true);
    assert.equal(t.memoryEvents.oom_kill, 1);
    assert.equal(t.pidsEvents.max, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
