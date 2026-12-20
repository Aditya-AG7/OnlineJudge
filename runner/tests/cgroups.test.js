const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  CgroupError,
  resetLatchedBaseCgroups,
  getCgroupProfile,
  detectCgroupV2Mount,
  readSelfCgroupRelPath,
  resolveBaseCgroupDir,
  prepareJobsCgroupParent,
  createJobCgroup,
  cleanupJobCgroup,
  readPids,
  verifyJobCgroupsRemoved,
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

test('readCgroupTelemetry parses memory.peak, memory.current, memory.events, pids.events, pids.current, and cpu.stat accurately', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-telemetry-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'memory.peak'), '134217728\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'memory.current'), '4096\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.current'), '0\n', 'utf8');
    await fs.writeFile(
      path.join(tmpDir, 'memory.events'),
      'low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\noom_group_kill 0\n',
      'utf8'
    );
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 2\n', 'utf8');
    await fs.writeFile(
      path.join(tmpDir, 'cpu.stat'),
      'usage_usec 12500\nuser_usec 10000\nsystem_usec 2500\nnr_periods 4\nnr_throttled 1\nthrottled_usec 500\n',
      'utf8'
    );

    const t = await readCgroupTelemetry(tmpDir);
    assert.equal(t.memoryPeakBytes, 134217728);
    assert.equal(t.memoryCurrentBytes, 4096);
    assert.equal(t.pidsCurrent, 0);
    assert.equal(t.oomKilled, true);
    assert.equal(t.pidsLimitHit, true);
    assert.equal(t.memoryEvents.oom_kill, 1);
    assert.equal(t.pidsEvents.max, 2);
    assert.equal(t.cpuStat.usageUsec, 12500);
    assert.equal(t.cpuStat.nrThrottled, 1);
    assert.equal(t.telemetryFailed, false);
    assert.deepEqual(t.telemetryErrors, []);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('readCgroupTelemetry does not fabricate zeroes when required telemetry files are missing or malformed', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-telemetry-missing-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max notanumber\n', 'utf8');
    const t = await readCgroupTelemetry(tmpDir);
    assert.equal(t.telemetryFailed, true);
    assert.equal(t.oomKilled, null);
    assert.equal(t.pidsLimitHit, null);
    assert.equal(t.memoryPeakBytes, null);
    assert.equal(t.memoryCurrentBytes, null);
    assert.ok(t.telemetryErrors.length >= 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ec2 production cgroup latches delegated service root and prevents oj-daemon recursion after migration', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-ec2-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await createMockCgroupDir(serviceDir, {
      controllers: 'cpu memory pids',
      subtree: '',
      procs: '2001',
    });
    await createMockCgroupDir(path.join(serviceDir, 'oj-daemon'), {
      controllers: 'cpu memory pids',
    });
    await createMockCgroupDir(path.join(serviceDir, 'oj-jobs'), {
      controllers: 'cpu memory pids',
    });
    await createMockCgroupDir(path.join(serviceDir, 'oj-jobs', 'job-1'), {
      controllers: 'cpu memory pids',
    });
    await createMockCgroupDir(path.join(serviceDir, 'oj-jobs', 'job-2'), {
      controllers: 'cpu memory pids',
    });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    const opts = {
      profile: 'ec2',
      cgroupRoot: cgRoot,
      servicePath: serviceRel,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
    };

    const first = await prepareJobsCgroupParent(opts);
    assert.equal(first.baseDir, serviceDir);
    assert.equal(first.jobsParent, path.join(serviceDir, 'oj-jobs'));
    assert.equal(
      (await fs.readFile(path.join(serviceDir, 'oj-daemon', 'cgroup.procs'), 'utf8')).trim(),
      '2001'
    );

    // Simulate kernel moving daemon into oj-daemon after evacuation
    await fs.writeFile(selfCgFile, `0::${serviceRel}/oj-daemon\n`, 'utf8');

    const job1 = await createJobCgroup('job-1', opts);
    const job2 = await createJobCgroup('job-2', opts);
    assert.equal(job1.baseDir, serviceDir);
    assert.equal(job1.jobCgroupDir, path.join(serviceDir, 'oj-jobs', 'job-1'));
    assert.equal(job2.jobCgroupDir, path.join(serviceDir, 'oj-jobs', 'job-2'));
    await assert.rejects(fs.stat(path.join(serviceDir, 'oj-daemon', 'oj-daemon')));
    await assert.rejects(fs.stat(path.join(serviceDir, 'oj-daemon', 'oj-jobs')));
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ec2 production cgroup rejects root, traversal, outside-subtree, and recursive daemon paths', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-invalid-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await fs.mkdir(cgRoot, { recursive: true });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');

    // Root cgroup rejected even without explicit servicePath
    await fs.writeFile(selfCgFile, '0::/\n', 'utf8');
    await assert.rejects(
      resolveBaseCgroupDir(getCgroupProfile({ profile: 'ec2', cgroupRoot: cgRoot }), {
        mountsPath: mountsFile,
        selfCgroupPath: selfCgFile,
        disableCache: true,
      }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_EC2_NO_DELEGATED_PATH'
    );

    // Relative traversal in configured servicePath rejected
    await fs.writeFile(selfCgFile, '0::/system.slice/onlinejudge-runner.service\n', 'utf8');
    await assert.rejects(
      resolveBaseCgroupDir(
        getCgroupProfile({
          profile: 'ec2',
          cgroupRoot: cgRoot,
          servicePath: '/system.slice/../bad',
        }),
        { selfCgroupPath: selfCgFile, disableCache: true }
      ),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_INVALID_SERVICE_PATH'
    );

    // Recursive daemon path in self cgroup rejected
    await fs.writeFile(
      selfCgFile,
      '0::/system.slice/onlinejudge-runner.service/oj-daemon/oj-daemon\n',
      'utf8'
    );
    await assert.rejects(
      resolveBaseCgroupDir(
        getCgroupProfile({
          profile: 'ec2',
          cgroupRoot: cgRoot,
          servicePath: '/system.slice/onlinejudge-runner.service',
        }),
        { selfCgroupPath: selfCgFile, disableCache: true }
      ),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_NESTED_DAEMON_PATH'
    );

    // Process running outside delegated service subtree rejected
    await fs.writeFile(selfCgFile, '0::/user.slice/user-1000.slice\n', 'utf8');
    await assert.rejects(
      resolveBaseCgroupDir(
        getCgroupProfile({
          profile: 'ec2',
          cgroupRoot: cgRoot,
          servicePath: '/system.slice/onlinejudge-runner.service',
        }),
        { selfCgroupPath: selfCgFile, disableCache: true }
      ),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_OUTSIDE_SERVICE_SUBTREE'
    );

    // Missing delegation controllers file fails closed
    const missingDelegDir = path.join(cgRoot, 'system.slice', 'no-delegate.service');
    await fs.mkdir(missingDelegDir, { recursive: true });
    await fs.writeFile(selfCgFile, '0::/system.slice/no-delegate.service\n', 'utf8');
    await assert.rejects(
      prepareJobsCgroupParent({
        profile: 'ec2',
        cgroupRoot: cgRoot,
        servicePath: '/system.slice/no-delegate.service',
        mountsPath: mountsFile,
        selfCgroupPath: selfCgFile,
        disableCache: true,
      }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_FILE_UNREADABLE'
    );
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('readPids validates cgroup.procs tokens and distinguishes missing vs malformed files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-readpids-'));
  try {
    const validDir = path.join(tmpDir, 'valid');
    await fs.mkdir(validDir, { recursive: true });
    await fs.writeFile(path.join(validDir, 'cgroup.procs'), '101\n202\n', 'utf8');
    assert.deepEqual(await readPids(validDir), [101, 202]);

    await fs.writeFile(path.join(validDir, 'cgroup.procs'), '', 'utf8');
    assert.deepEqual(await readPids(validDir), []);

    for (const badContent of ['abc\n', '12abc\n', '0\n']) {
      await fs.writeFile(path.join(validDir, 'cgroup.procs'), badContent, 'utf8');
      await assert.rejects(
        readPids(validDir),
        (err) => err instanceof CgroupError && err.code === 'CGROUP_PROCS_MALFORMED'
      );
    }

    const missingDir = path.join(tmpDir, 'missing');
    assert.deepEqual(await readPids(missingDir, { allowMissing: true }), []);
    await assert.rejects(
      readPids(missingDir, { allowMissing: false }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_NOT_FOUND'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('verifyJobCgroupsRemoved distinguishes absent vs empty existing vs active job cgroups and fails closed on errors', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-verify-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');
  const opts = {
    profile: 'ec2',
    cgroupRoot: cgRoot,
    servicePath: serviceRel,
    mountsPath: mountsFile,
    selfCgroupPath: selfCgFile,
    disableCache: true,
  };

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    // Missing oj-jobs fails closed
    await assert.rejects(
      verifyJobCgroupsRemoved('job-v1', opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_JOBS_PARENT_UNREADABLE'
    );

    const jobsParent = path.join(serviceDir, 'oj-jobs');
    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });

    // No job dirs -> removed: true
    const cleanRes = await verifyJobCgroupsRemoved('job-v1', opts);
    assert.equal(cleanRes.removed, true);
    assert.deepEqual(cleanRes.existingDirs, []);
    assert.deepEqual(cleanRes.remainingPids, []);

    // Empty remaining phase dir -> removed: false
    const compileDir = path.join(jobsParent, 'job-v1-compile');
    await createMockCgroupDir(compileDir, { controllers: 'cpu memory pids', procs: '' });
    const emptyRes = await verifyJobCgroupsRemoved('job-v1', opts);
    assert.equal(emptyRes.removed, false);
    assert.deepEqual(emptyRes.existingDirs, [compileDir]);
    assert.deepEqual(emptyRes.remainingPids, []);

    // Active PID remaining in tc dir -> removed: false with remainingPids
    const tcDir = path.join(jobsParent, 'job-v1-tc-0');
    await createMockCgroupDir(tcDir, { controllers: 'cpu memory pids', procs: '4242' });
    const activeRes = await verifyJobCgroupsRemoved('job-v1', opts);
    assert.equal(activeRes.removed, false);
    assert.equal(activeRes.existingDirs.length, 2);
    assert.deepEqual(activeRes.remainingPids, [4242]);

    // Malformed cgroup.procs -> fails closed
    await fs.writeFile(path.join(tcDir, 'cgroup.procs'), 'not-a-pid\n', 'utf8');
    await assert.rejects(
      verifyJobCgroupsRemoved('job-v1', opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PROCS_MALFORMED'
    );
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('readCgroupTelemetry validates strict key-value format, required keys, duplicate keys, zero/positive values', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-kv-rules-'));
  try {
    // 1. Valid zero counters (without optional oom_group_kill) -> false, telemetryFailed=false
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 0\n', 'utf8');
    const zeroRes = await readCgroupTelemetry(tmpDir);
    assert.equal(zeroRes.oomKilled, false);
    assert.equal(zeroRes.pidsLimitHit, false);
    assert.equal(zeroRes.telemetryFailed, false);

    // 2. Valid positive counters -> true, telemetryFailed=false
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 1\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 3\n', 'utf8');
    const posRes = await readCgroupTelemetry(tmpDir);
    assert.equal(posRes.oomKilled, true);
    assert.equal(posRes.pidsLimitHit, true);
    assert.equal(posRes.telemetryFailed, false);

    // 3. Missing required memory key (`oom_kill`) must fail closed with oomKilled=null
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'low 0\nhigh 0\noom 0\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 0\n', 'utf8');
    const missingMemKey = await readCgroupTelemetry(tmpDir);
    assert.equal(missingMemKey.oomKilled, null);
    assert.equal(missingMemKey.pidsLimitHit, false);
    assert.equal(missingMemKey.telemetryFailed, true);
    assert.ok(missingMemKey.telemetryErrors.some((e) => e.includes('oom_kill')));

    // 4. Missing required pids.events key (`max`) must fail closed with pidsLimitHit=null
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'other 0\n', 'utf8');
    const missingPidsKey = await readCgroupTelemetry(tmpDir);
    assert.equal(missingPidsKey.oomKilled, false);
    assert.equal(missingPidsKey.pidsLimitHit, null);
    assert.equal(missingPidsKey.telemetryFailed, true);
    assert.ok(missingPidsKey.telemetryErrors.some((e) => e.includes('max')));

    // 5. Duplicate metric keys -> telemetryFailed=true, oomKilled=null
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 0\noom 1\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'pids.events'), 'max 0\n', 'utf8');
    const dupRes = await readCgroupTelemetry(tmpDir);
    assert.equal(dupRes.oomKilled, null);
    assert.equal(dupRes.telemetryFailed, true);
    assert.ok(dupRes.telemetryErrors.some((e) => e.includes('Duplicate metric key')));

    // 6. More than two tokens or out-of-range integer -> telemetryFailed=true, oomKilled=null
    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 0 extra\noom_kill 0\n', 'utf8');
    const extraTokenRes = await readCgroupTelemetry(tmpDir);
    assert.equal(extraTokenRes.oomKilled, null);
    assert.equal(extraTokenRes.telemetryFailed, true);

    await fs.writeFile(path.join(tmpDir, 'memory.events'), 'oom 9007199254740992\noom_kill 0\n', 'utf8');
    const unsafeIntRes = await readCgroupTelemetry(tmpDir);
    assert.equal(unsafeIntRes.oomKilled, null);
    assert.equal(unsafeIntRes.telemetryFailed, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('verifyJobCgroupsRemoved detects hashed phase cgroup identifiers for 64-char jobIds and validates IDs', async () => {
  resetLatchedBaseCgroups();
  const { buildPhaseCgroupId } = require('../src/executionEngine');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-hashed-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');
  const opts = {
    profile: 'ec2',
    cgroupRoot: cgRoot,
    servicePath: serviceRel,
    mountsPath: mountsFile,
    selfCgroupPath: selfCgFile,
    disableCache: true,
  };

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    const longJobId = 'a'.repeat(64);
    const compilePhaseId = buildPhaseCgroupId(longJobId, 'compile');
    const execPhaseId = buildPhaseCgroupId(longJobId, 'tc-0');
    assert.ok(compilePhaseId.length <= 64 && !compilePhaseId.startsWith(`${longJobId}-`));
    assert.ok(execPhaseId.length <= 64 && !execPhaseId.startsWith(`${longJobId}-`));

    // Reject invalid phase identifier before path access
    await assert.rejects(
      verifyJobCgroupsRemoved(longJobId, { ...opts, phaseCgroupIds: ['../escape'] }),
      /Invalid jobId/
    );

    // Detect leftover empty hashed compile phase dir
    const hashedDir = path.join(jobsParent, compilePhaseId);
    await createMockCgroupDir(hashedDir, { controllers: 'cpu memory pids', procs: '' });
    const detected = await verifyJobCgroupsRemoved(longJobId, {
      ...opts,
      phaseCgroupIds: [compilePhaseId, execPhaseId],
    });
    assert.equal(detected.removed, false);
    assert.deepEqual(detected.existingDirs, [hashedDir]);
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('prepareJobsCgroupParent initializes and verifies azure-small aggregate and service-parent limits', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-azsmall-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await fs.writeFile(path.join(serviceDir, 'memory.max'), '469762048\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.high'), '402653184\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.swap.max'), '0\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'pids.max'), '128\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cpu.max'), '125000 100000\n', 'utf8');

    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });
    await fs.writeFile(path.join(jobsParent, 'memory.max'), 'max\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'memory.swap.max'), 'max\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'pids.max'), 'max\n', 'utf8');

    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    const res = await prepareJobsCgroupParent({
      profile: 'ec2',
      resourceProfile: 'azure-small',
      initializeAggregate: true,
      cgroupRoot: cgRoot,
      servicePath: serviceRel,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
      disableCache: true,
    });

    assert.equal(res.resourceProfile, 'azure-small');
    assert.equal((await fs.readFile(path.join(jobsParent, 'memory.max'), 'utf8')).trim(), '335544320');
    assert.equal((await fs.readFile(path.join(jobsParent, 'memory.swap.max'), 'utf8')).trim(), '0');
    assert.equal((await fs.readFile(path.join(jobsParent, 'pids.max'), 'utf8')).trim(), '64');
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createJobCgroup verifies azure-small aggregate limits without rewriting them on repeated phase preparation', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-az-norewrite-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');
  const memMaxFile = path.join(jobsParent, 'memory.max');

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await fs.writeFile(path.join(serviceDir, 'memory.max'), '469762048\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.high'), '402653184\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.swap.max'), '0\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'pids.max'), '128\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cpu.max'), '125000 100000\n', 'utf8');

    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });
    await fs.writeFile(memMaxFile, '335544320\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'memory.swap.max'), '0\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'pids.max'), '64\n', 'utf8');

    // Confirm createJobCgroup does NOT invoke writeLimitFn during phase creation
    await createMockCgroupDir(path.join(jobsParent, 'job-az-1'), { controllers: 'cpu memory pids' });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    const created = await createJobCgroup('job-az-1', {
      profile: 'ec2',
      resourceProfile: 'azure-small',
      cgroupRoot: cgRoot,
      servicePath: serviceRel,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
      disableCache: true,
      writeLimitFn: async () => {
        throw new Error('MUST_NOT_REWRITE');
      },
    });
    assert.equal(created.resourceProfile, 'azure-small');

    // Writing during initializeAggregate=true must fail closed with CGROUP_LIMIT_WRITE_FAILED on EACCES / EPERM
    for (const errCode of ['EACCES', 'EPERM']) {
      await assert.rejects(
        prepareJobsCgroupParent({
          profile: 'ec2',
          resourceProfile: 'azure-small',
          initializeAggregate: true,
          cgroupRoot: cgRoot,
          servicePath: serviceRel,
          mountsPath: mountsFile,
          selfCgroupPath: selfCgFile,
          disableCache: true,
          writeLimitFn: async () => {
            const err = new Error(`simulated ${errCode}`);
            err.code = errCode;
            throw err;
          },
        }),
        (err) => err instanceof CgroupError && err.code === 'CGROUP_LIMIT_WRITE_FAILED'
      );
    }
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('prepareJobsCgroupParent fails closed on missing, malformed, or mismatched azure-small limits', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-az-bad-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');
  const opts = {
    profile: 'ec2',
    resourceProfile: 'azure-small',
    cgroupRoot: cgRoot,
    servicePath: serviceRel,
    mountsPath: mountsFile,
    selfCgroupPath: selfCgFile,
    disableCache: true,
  };

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await fs.writeFile(path.join(serviceDir, 'memory.max'), '469762048\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.high'), '402653184\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'memory.swap.max'), '0\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'pids.max'), '128\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cpu.max'), '125000 100000\n', 'utf8');
    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    // Missing aggregate limit file
    await assert.rejects(
      prepareJobsCgroupParent(opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_LIMIT_FILE_MISSING'
    );

    // Malformed aggregate limit value
    await fs.writeFile(path.join(jobsParent, 'memory.max'), 'invalid-bytes\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'memory.swap.max'), '0\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'pids.max'), '64\n', 'utf8');
    await assert.rejects(
      prepareJobsCgroupParent(opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_LIMIT_MALFORMED'
    );

    // Unexpected aggregate limit readback
    await fs.writeFile(path.join(jobsParent, 'memory.max'), '536870912\n', 'utf8');
    await assert.rejects(
      prepareJobsCgroupParent(opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_LIMIT_VERIFY_FAILED'
    );

    // Mismatched service-parent cpu.max
    await fs.writeFile(path.join(jobsParent, 'memory.max'), '335544320\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cpu.max'), 'max 100000\n', 'utf8');
    await assert.rejects(
      prepareJobsCgroupParent(opts),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_SERVICE_LIMITS_MISMATCH'
    );
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('prepareJobsCgroupParent does not write azure-small limits under standard profile and rejects standard under smaller systemd memory.max', async () => {
  resetLatchedBaseCgroups();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-std-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await createMockCgroupDir(serviceDir, { controllers: 'cpu memory pids', subtree: '+cpu +memory +pids' });
    await createMockCgroupDir(jobsParent, { controllers: 'cpu memory pids' });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, `0::${serviceRel}\n`, 'utf8');

    // Standard profile works without writing azure-small aggregate limits
    const stdRes = await prepareJobsCgroupParent({
      profile: 'ec2',
      resourceProfile: 'standard',
      initializeAggregate: true,
      cgroupRoot: cgRoot,
      servicePath: serviceRel,
      mountsPath: mountsFile,
      selfCgroupPath: selfCgFile,
      disableCache: true,
    });
    assert.equal(stdRes.resourceProfile, 'standard');
    await assert.rejects(fs.access(path.join(jobsParent, 'memory.max')), { code: 'ENOENT' });

    // Conflicting smaller systemd memory.max (448M) must reject standard profile
    await fs.writeFile(path.join(serviceDir, 'memory.max'), '469762048\n', 'utf8');
    await assert.rejects(
      prepareJobsCgroupParent({
        profile: 'ec2',
        resourceProfile: 'standard',
        cgroupRoot: cgRoot,
        servicePath: serviceRel,
        mountsPath: mountsFile,
        selfCgroupPath: selfCgFile,
        disableCache: true,
      }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PROFILE_CONFLICT'
    );
  } finally {
    resetLatchedBaseCgroups();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('checkParentLocalOom ignores hierarchical descendant memory.events and detects aggregate/daemon local OOM', async () => {
  const { checkParentLocalOom } = require('../src/cgroups');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-localoom-'));
  const baseDir = path.join(tmpDir, 'service');
  const jobsParent = path.join(baseDir, 'oj-jobs');
  const daemonDir = path.join(baseDir, 'oj-daemon');

  try {
    await fs.mkdir(jobsParent, { recursive: true });
    await fs.mkdir(daemonDir, { recursive: true });

    // Hierarchical parent memory.events has oom=1 from descendant, but memory.events.local has 0 -> no parent OOM
    await fs.writeFile(path.join(jobsParent, 'memory.events'), 'oom 1\noom_kill 1\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(daemonDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');

    const childOnly = await checkParentLocalOom({ baseDir, jobsParent });
    assert.equal(childOnly.aggregateOomKilled, false);
    assert.equal(childOnly.daemonOomKilled, false);

    // Aggregate-local OOM
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 1\noom_kill 1\n', 'utf8');
    const aggOom = await checkParentLocalOom({ baseDir, jobsParent });
    assert.equal(aggOom.aggregateOomKilled, true);
    assert.equal(aggOom.daemonOomKilled, false);

    // Daemon-local OOM
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(daemonDir, 'memory.events.local'), 'oom 1\noom_kill 1\n', 'utf8');
    const daemonOom = await checkParentLocalOom({ baseDir, jobsParent });
    assert.equal(daemonOom.aggregateOomKilled, false);
    assert.equal(daemonOom.daemonOomKilled, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('readLocalMemoryEvents and checkParentLocalOom enforce strict required telemetry under azure-small', async () => {
  const { readLocalMemoryEvents, checkParentLocalOom } = require('../src/cgroups');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-req-telemetry-'));
  const baseDir = path.join(tmpDir, 'service');
  const jobsParent = path.join(baseDir, 'oj-jobs');
  const daemonDir = path.join(baseDir, 'oj-daemon');

  try {
    await fs.mkdir(jobsParent, { recursive: true });
    await fs.mkdir(daemonDir, { recursive: true });

    // Optional mode returns absent/null result when absent
    assert.deepEqual(await readLocalMemoryEvents(jobsParent, { required: false }), {
      present: false,
      oomDetected: null,
      events: null,
    });

    // Missing aggregate memory.events.local -> CGROUP_PARENT_TELEMETRY_MISSING
    await fs.writeFile(path.join(baseDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(daemonDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await assert.rejects(
      checkParentLocalOom({ baseDir, jobsParent, checkBase: true, required: true }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_MISSING'
    );

    // Missing daemon memory.events.local -> CGROUP_PARENT_TELEMETRY_MISSING
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.rm(path.join(daemonDir, 'memory.events.local'));
    await assert.rejects(
      checkParentLocalOom({ baseDir, jobsParent, checkBase: true, required: true }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_MISSING'
    );

    // Missing service memory.events.local -> CGROUP_PARENT_TELEMETRY_MISSING
    await fs.writeFile(path.join(daemonDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.rm(path.join(baseDir, 'memory.events.local'));
    await assert.rejects(
      checkParentLocalOom({ baseDir, jobsParent, checkBase: true, required: true }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_MISSING'
    );

    // Unreadable EACCES -> CGROUP_PARENT_TELEMETRY_UNREADABLE
    await assert.rejects(
      readLocalMemoryEvents(jobsParent, {
        required: true,
        readFileFn: async () => {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        },
      }),
      (err) => err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_UNREADABLE'
    );

    // Malformed / empty / missing required keys / duplicate keys -> CGROUP_PARENT_TELEMETRY_MALFORMED
    for (const badContent of ['', 'oom 0\n', 'oom_kill 0\n', 'oom abc\noom_kill 0\n', 'oom 0\noom 1\noom_kill 0\n']) {
      await fs.writeFile(path.join(baseDir, 'memory.events.local'), badContent, 'utf8');
      await assert.rejects(
        checkParentLocalOom({ baseDir, jobsParent, checkBase: true, required: true }),
        (err) => err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_MALFORMED'
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('assertParentLocalOomClean detects nonzero oom with oom_kill=0 across service, aggregate, and daemon', async () => {
  const { assertParentLocalOomClean } = require('../src/cgroups');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-cg-assert-oom-'));
  const baseDir = path.join(tmpDir, 'service');
  const jobsParent = path.join(baseDir, 'oj-jobs');
  const daemonDir = path.join(baseDir, 'oj-daemon');

  try {
    await fs.mkdir(jobsParent, { recursive: true });
    await fs.mkdir(daemonDir, { recursive: true });
    await fs.writeFile(path.join(baseDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(daemonDir, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');

    const clean = await assertParentLocalOomClean({ baseDir, jobsParent, checkBase: true });
    assert.equal(clean.aggregateOomKilled, false);
    assert.equal(clean.daemonOomKilled, false);
    assert.equal(clean.serviceOomKilled, false);

    // Aggregate oom=1, oom_kill=0 must fail closed
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 1\noom_kill 0\n', 'utf8');
    await assert.rejects(
      assertParentLocalOomClean({ baseDir, jobsParent, checkBase: true }),
      (err) => err instanceof CgroupError && err.code === 'AGGREGATE_CGROUP_OOM'
    );

    // Service oom=1, oom_kill=0 must fail closed
    await fs.writeFile(path.join(jobsParent, 'memory.events.local'), 'oom 0\noom_kill 0\n', 'utf8');
    await fs.writeFile(path.join(baseDir, 'memory.events.local'), 'oom 1\noom_kill 0\n', 'utf8');
    await assert.rejects(
      assertParentLocalOomClean({ baseDir, jobsParent, checkBase: true }),
      (err) => err instanceof CgroupError && err.code === 'DAEMON_CGROUP_OOM'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('prepareJobsCgroupParent rejects CGROUP_PROFILE=local when resourceProfile is azure-small', async () => {
  resetLatchedBaseCgroups();
  await assert.rejects(
    prepareJobsCgroupParent({
      profile: 'local',
      resourceProfile: 'azure-small',
      disableCache: true,
    }),
    (err) => err instanceof CgroupError && err.code === 'CGROUP_AZURE_SMALL_REQUIRES_EC2'
  );
});
