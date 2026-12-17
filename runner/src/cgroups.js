const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const { validateJobId } = require('./workspace');

const REQUIRED_CONTROLLERS = Object.freeze(['cpu', 'memory', 'pids']);

// Latched once per runtime configuration so post-evacuation calls never re-derive baseDir from oj-daemon.
const latchedBaseCgroups = new Map();

function resetLatchedBaseCgroups() {
  latchedBaseCgroups.clear();
}

class CgroupError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'CgroupError';
    this.code = code;
    if (cause) {
      this.cause = cause;
    }
  }
}

function getCgroupProfile(options = {}) {
  const env =
    options.profile ||
    process.env.CGROUP_PROFILE ||
    (process.env.NODE_ENV === 'production' ? 'ec2' : 'local');

  if (env === 'ec2') {
    return {
      name: 'ec2',
      cgroupRoot: path.resolve(
        options.cgroupRoot || process.env.EC2_CGROUP_V2_ROOT || '/sys/fs/cgroup'
      ),
      servicePath:
        options.servicePath || process.env.EC2_CGROUP_SERVICE_PATH || null,
      jobsSubdir: options.jobsSubdir || process.env.CGROUP_JOBS_SUBDIR || 'oj-jobs',
      daemonSubdir:
        options.daemonSubdir || process.env.CGROUP_DAEMON_SUBDIR || 'oj-daemon',
      requireDelegatedSubtree: true,
    };
  }

  return {
    name: 'local',
    cgroupRoot: path.resolve(
      options.cgroupRoot || process.env.CGROUP_V2_ROOT || '/sys/fs/cgroup'
    ),
    servicePath: null,
    jobsSubdir: options.jobsSubdir || process.env.CGROUP_JOBS_SUBDIR || 'oj-jobs',
    daemonSubdir:
      options.daemonSubdir || process.env.CGROUP_DAEMON_SUBDIR || 'oj-daemon',
    requireDelegatedSubtree: false,
  };
}

async function detectCgroupV2Mount(cgroupRoot, mountsPath = '/proc/mounts') {
  let raw;
  try {
    raw = await fs.readFile(mountsPath, 'utf8');
  } catch (err) {
    throw new CgroupError(
      'CGROUP_MOUNTS_UNREADABLE',
      `Unable to read mounts from ${mountsPath}: ${err.message}`,
      err
    );
  }

  const resolvedRoot = path.resolve(cgroupRoot);
  const cgroup2Mounts = [];

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const [, mountPoint, fsType, mountOpts] = parts;
    if (fsType === 'cgroup2') {
      cgroup2Mounts.push({
        mountPoint: path.resolve(mountPoint),
        options: mountOpts.split(','),
      });
    }
  }

  if (cgroup2Mounts.length === 0) {
    throw new CgroupError(
      'CGROUP_V2_NOT_MOUNTED',
      `No cgroup2 filesystem mount found in ${mountsPath}`
    );
  }

  // Prefer exact match, otherwise longest prefix match
  cgroup2Mounts.sort((a, b) => b.mountPoint.length - a.mountPoint.length);
  const matched =
    cgroup2Mounts.find(
      (m) =>
        resolvedRoot === m.mountPoint ||
        resolvedRoot.startsWith(m.mountPoint === '/' ? '/' : `${m.mountPoint}/`)
    ) || null;

  if (!matched) {
    throw new CgroupError(
      'CGROUP_V2_NOT_FOUND_AT_ROOT',
      `No cgroup2 mount covers configured root ${resolvedRoot}`
    );
  }

  const isReadOnly =
    matched.options.includes('ro') && !matched.options.includes('rw');
  if (isReadOnly) {
    throw new CgroupError(
      'CGROUP_READ_ONLY',
      `cgroups v2 filesystem at ${matched.mountPoint} is mounted read-only (ro); writable cgroupv2 access is required for cpu, memory, and pids controllers`
    );
  }

  return matched;
}

async function readSelfCgroupRelPath(selfCgroupPath = '/proc/self/cgroup') {
  let raw;
  try {
    raw = await fs.readFile(selfCgroupPath, 'utf8');
  } catch (err) {
    throw new CgroupError(
      'CGROUP_SELF_UNREADABLE',
      `Unable to read ${selfCgroupPath}: ${err.message}`,
      err
    );
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('0::')) {
      return trimmed.slice(3) || '/';
    }
  }

  throw new CgroupError(
    'CGROUP_V2_ENTRY_MISSING',
    `No unified cgroups v2 entry (0::...) found in ${selfCgroupPath}`
  );
}

async function readControllers(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    throw new CgroupError(
      'CGROUP_FILE_UNREADABLE',
      `Unable to read ${filePath}: ${err.message}`,
      err
    );
  }
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

async function verifyControllers(cgroupDir, required = REQUIRED_CONTROLLERS) {
  const available = await readControllers(path.join(cgroupDir, 'cgroup.controllers'));
  const missing = required.filter((c) => !available.includes(c));
  if (missing.length > 0) {
    throw new CgroupError(
      'CGROUP_MISSING_CONTROLLERS',
      `Required cgroups v2 controllers [${missing.join(', ')}] missing in ${cgroupDir} (available: [${available.join(', ')}])`
    );
  }
  return available;
}

async function readPids(cgroupDir) {
  try {
    const raw = await fs.readFile(path.join(cgroupDir, 'cgroup.procs'), 'utf8');
    return raw
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new CgroupError(
      'CGROUP_PROCS_UNREADABLE',
      `Unable to read ${path.join(cgroupDir, 'cgroup.procs')}: ${err.message}`,
      err
    );
  }
}

async function evacuateInternalProcesses(parentDir, daemonSubdir) {
  const pids = await readPids(parentDir);
  if (pids.length === 0) {
    return;
  }

  const daemonDir = path.join(parentDir, daemonSubdir);
  try {
    await fs.mkdir(daemonDir, { recursive: true });
  } catch (err) {
    throw new CgroupError(
      'CGROUP_MKDIR_FAILED',
      `Unable to create process-evacuation cgroup ${daemonDir}: ${err.message}`,
      err
    );
  }

  const daemonProcs = path.join(daemonDir, 'cgroup.procs');
  for (const pid of pids) {
    try {
      await fs.writeFile(daemonProcs, `${pid}\n`, 'utf8');
    } catch (err) {
      if (err.code === 'ESRCH') continue;
      throw new CgroupError(
        'CGROUP_EVACUATE_FAILED',
        `Unable to move PID ${pid} from ${parentDir} to ${daemonDir}: ${err.message}`,
        err
      );
    }
  }
}

async function enableSubtreeControllers(cgroupDir, required = REQUIRED_CONTROLLERS) {
  const subtreeControlPath = path.join(cgroupDir, 'cgroup.subtree_control');
  const current = await readControllers(subtreeControlPath);
  const toEnable = required.filter((c) => !current.includes(c));
  if (toEnable.length === 0) {
    return;
  }

  const payload = toEnable.map((c) => `+${c}`).join(' ');
  try {
    await fs.writeFile(subtreeControlPath, `${payload}\n`, 'utf8');
  } catch (err) {
    throw new CgroupError(
      'CGROUP_SUBTREE_CONTROL_FAILED',
      `Unable to enable controllers (${payload}) in ${subtreeControlPath}: ${err.message}`,
      err
    );
  }
}

function normalizePosixCgroupRelPath(rawPath, errorCode = 'CGROUP_INVALID_SERVICE_PATH') {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new CgroupError(errorCode, 'Cgroup relative path must be a non-empty string');
  }
  const slashNormalized = rawPath.trim().replace(/\\/g, '/');
  const rawSegments = slashNormalized.split('/').filter(Boolean);
  if (rawSegments.some((seg) => seg === '.' || seg === '..')) {
    throw new CgroupError(errorCode, `Cgroup path must not contain relative traversal segments: "${rawPath}"`);
  }
  const normalized = path.posix.normalize(
    slashNormalized.startsWith('/') ? slashNormalized : `/${slashNormalized}`
  );
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function validateProductionServiceSubtree(selfRelRaw, profile) {
  const normalizedSelf = normalizePosixCgroupRelPath(selfRelRaw, 'CGROUP_OUTSIDE_SERVICE_SUBTREE');
  const daemonSeg = profile.daemonSubdir;
  const jobsSeg = profile.jobsSubdir;

  if (profile.servicePath) {
    const normalizedService = normalizePosixCgroupRelPath(
      profile.servicePath,
      'CGROUP_INVALID_SERVICE_PATH'
    );
    if (normalizedService === '/') {
      throw new CgroupError(
        'CGROUP_EC2_NO_DELEGATED_PATH',
        'Production cgroup profile requires a delegated systemd service cgroup path (not root "/")'
      );
    }
    const serviceSegments = normalizedService.split('/').filter(Boolean);
    if (serviceSegments.includes(daemonSeg) || serviceSegments.includes(jobsSeg)) {
      throw new CgroupError(
        'CGROUP_NESTED_DAEMON_PATH',
        `Configured service cgroup path "${normalizedService}" must not contain "${daemonSeg}" or "${jobsSeg}"`
      );
    }

    if (normalizedSelf === '/') {
      throw new CgroupError(
        'CGROUP_EC2_NO_DELEGATED_PATH',
        'Process is in root cgroup "/"; expected delegated systemd service cgroup'
      );
    }

    const expectedDaemonRel = path.posix.join(normalizedService, daemonSeg);
    const selfSegments = normalizedSelf.split('/').filter(Boolean);
    if (
      normalizedSelf.startsWith(`${expectedDaemonRel}/`) ||
      selfSegments.filter((s) => s === daemonSeg).length > 1
    ) {
      throw new CgroupError(
        'CGROUP_NESTED_DAEMON_PATH',
        `Process cgroup "${normalizedSelf}" indicates recursive daemon cgroup nesting under "${normalizedService}"`
      );
    }

    if (normalizedSelf !== normalizedService && normalizedSelf !== expectedDaemonRel) {
      throw new CgroupError(
        'CGROUP_OUTSIDE_SERVICE_SUBTREE',
        `Process cgroup "${normalizedSelf}" is outside expected delegated service subtree "${normalizedService}"`
      );
    }

    return normalizedService;
  }

  if (normalizedSelf === '/') {
    throw new CgroupError(
      'CGROUP_EC2_NO_DELEGATED_PATH',
      'EC2 cgroup profile requires a delegated systemd service cgroup path (not root "/")'
    );
  }
  const selfSegments = normalizedSelf.split('/').filter(Boolean);
  if (selfSegments.includes(daemonSeg) || selfSegments.includes(jobsSeg)) {
    throw new CgroupError(
      'CGROUP_NESTED_DAEMON_PATH',
      `Initial process cgroup "${normalizedSelf}" already contains "${daemonSeg}" or "${jobsSeg}"`
    );
  }
  return normalizedSelf;
}

function buildLatchedCacheKey(profile, options) {
  return JSON.stringify([
    profile.name,
    profile.cgroupRoot,
    profile.servicePath || '',
    profile.jobsSubdir,
    profile.daemonSubdir,
    options.mountsPath || '/proc/mounts',
    options.selfCgroupPath || '/proc/self/cgroup',
  ]);
}

async function resolveBaseCgroupDir(profile, options = {}) {
  const canUseCache = !options.disableCache && !options.selfRelPath;
  const cacheKey = canUseCache ? buildLatchedCacheKey(profile, options) : null;
  const selfRelPath =
    options.selfRelPath || (await readSelfCgroupRelPath(options.selfCgroupPath));

  if (canUseCache && latchedBaseCgroups.has(cacheKey)) {
    const latched = latchedBaseCgroups.get(cacheKey);
    if (profile.requireDelegatedSubtree) {
      const normalizedSelf = normalizePosixCgroupRelPath(
        selfRelPath,
        'CGROUP_OUTSIDE_SERVICE_SUBTREE'
      );
      const expectedDaemonRel = path.posix.join(latched.serviceRelPath, profile.daemonSubdir);
      const selfSegments = normalizedSelf.split('/').filter(Boolean);
      if (
        normalizedSelf.startsWith(`${expectedDaemonRel}/`) ||
        selfSegments.filter((s) => s === profile.daemonSubdir).length > 1
      ) {
        throw new CgroupError(
          'CGROUP_NESTED_DAEMON_PATH',
          `Process cgroup "${normalizedSelf}" drifted into nested daemon cgroup`
        );
      }
      if (normalizedSelf !== latched.serviceRelPath && normalizedSelf !== expectedDaemonRel) {
        throw new CgroupError(
          'CGROUP_OUTSIDE_SERVICE_SUBTREE',
          `Process cgroup "${normalizedSelf}" is outside latched service subtree "${latched.serviceRelPath}"`
        );
      }
    }
    return latched.baseDir;
  }

  let resolvedBaseDir;
  let resolvedServiceRelPath = '/';

  if (profile.requireDelegatedSubtree) {
    resolvedServiceRelPath = validateProductionServiceSubtree(selfRelPath, profile);
    const cleanRel = resolvedServiceRelPath.replace(/^\/+/, '');
    resolvedBaseDir = path.join(profile.cgroupRoot, cleanRel);
  } else if (!selfRelPath || selfRelPath === '/') {
    resolvedBaseDir = profile.cgroupRoot;
  } else {
    const normalizedLocalSelf = normalizePosixCgroupRelPath(
      selfRelPath,
      'CGROUP_INVALID_SERVICE_PATH'
    );
    const daemonSuffix = `/${profile.daemonSubdir}`;
    const trimmedLocalSelf = normalizedLocalSelf.endsWith(daemonSuffix)
      ? normalizedLocalSelf.slice(0, -daemonSuffix.length) || '/'
      : normalizedLocalSelf;
    if (trimmedLocalSelf === '/') {
      resolvedBaseDir = profile.cgroupRoot;
    } else {
      const candidate = path.join(profile.cgroupRoot, trimmedLocalSelf.replace(/^\/+/, ''));
      try {
        await fs.access(path.join(candidate, 'cgroup.controllers'));
        resolvedBaseDir = candidate;
        resolvedServiceRelPath = trimmedLocalSelf;
      } catch {
        resolvedBaseDir = profile.cgroupRoot;
      }
    }
  }

  if (canUseCache) {
    latchedBaseCgroups.set(cacheKey, {
      baseDir: resolvedBaseDir,
      serviceRelPath: resolvedServiceRelPath,
    });
  }

  return resolvedBaseDir;
}

async function prepareJobsCgroupParent(options = {}) {
  const profile = getCgroupProfile(options);
  await detectCgroupV2Mount(profile.cgroupRoot, options.mountsPath);

  const baseDir = await resolveBaseCgroupDir(profile, options);
  await verifyControllers(baseDir);

  const subtreeCurrent = await readControllers(
    path.join(baseDir, 'cgroup.subtree_control')
  );
  const needsEnableOnBase = REQUIRED_CONTROLLERS.some(
    (c) => !subtreeCurrent.includes(c)
  );
  const basePids = await readPids(baseDir);
  if (needsEnableOnBase || basePids.length > 0) {
    await evacuateInternalProcesses(baseDir, profile.daemonSubdir);
  }
  if (needsEnableOnBase) {
    await enableSubtreeControllers(baseDir);
  }

  const jobsParent = path.join(baseDir, profile.jobsSubdir);
  try {
    await fs.mkdir(jobsParent, { recursive: true });
  } catch (err) {
    throw new CgroupError(
      'CGROUP_MKDIR_FAILED',
      `Unable to create jobs cgroup parent ${jobsParent}: ${err.message}`,
      err
    );
  }

  await verifyControllers(jobsParent);
  const jobsProcs = await readPids(jobsParent);
  if (jobsProcs.length > 0) {
    throw new CgroupError(
      'CGROUP_PARENT_NOT_PROCESS_FREE',
      `Jobs cgroup parent ${jobsParent} is not process-free (PIDs: ${jobsProcs.join(', ')})`
    );
  }
  await enableSubtreeControllers(jobsParent);

  return { profile, cgroupRoot: profile.cgroupRoot, baseDir, jobsParent };
}

async function createJobCgroup(jobId, options = {}) {
  validateJobId(jobId);
  const { profile, cgroupRoot, baseDir, jobsParent } =
    await prepareJobsCgroupParent(options);

  const jobCgroupDir = path.join(jobsParent, jobId);
  try {
    await fs.mkdir(jobCgroupDir, { recursive: true });
  } catch (err) {
    throw new CgroupError(
      'CGROUP_JOB_CREATE_FAILED',
      `Unable to create per-job cgroup ${jobCgroupDir}: ${err.message}`,
      err
    );
  }

  await verifyControllers(jobCgroupDir);
  await enableSubtreeControllers(jobCgroupDir);

  return {
    jobId,
    profile,
    cgroupRoot,
    baseDir,
    jobsParent,
    jobCgroupDir,
  };
}

async function listChildCgroups(parentDir) {
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => path.join(parentDir, e.name));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function killCgroupProcesses(jobCgroupDir, signalFn = process.kill) {
  const dirs = [...(await listChildCgroups(jobCgroupDir)), jobCgroupDir];
  for (const dir of dirs) {
    const killFile = path.join(dir, 'cgroup.kill');
    let fh;
    try {
      fh = await fs.open(killFile, fsConstants.O_WRONLY);
      await fh.writeFile('1\n', 'utf8');
    } catch {
      // cgroup.kill may not exist on older kernels or mock cgroupfs; fall back to PID signaling
    } finally {
      if (fh) await fh.close().catch(() => {});
    }

    const pids = await readPids(dir);
    for (const pid of pids) {
      try {
        signalFn(pid, 'SIGKILL');
      } catch (err) {
        if (err.code !== 'ESRCH') {
          throw err;
        }
      }
    }
  }
}

async function cleanupJobCgroup(jobCgroupDir, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1000;
  const signalFn = options.signalFn || process.kill;

  try {
    await fs.access(jobCgroupDir);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  await killCgroupProcesses(jobCgroupDir, signalFn);

  const deadline = process.hrtime.bigint() + BigInt(timeoutMs) * 1_000_000n;
  while (true) {
    const childDirs = await listChildCgroups(jobCgroupDir);
    let activeCount = (await readPids(jobCgroupDir)).length;
    for (const child of childDirs) {
      activeCount += (await readPids(child)).length;
    }
    if (activeCount === 0) break;
    if (process.hrtime.bigint() >= deadline) {
      throw new CgroupError(
        'CGROUP_CLEANUP_TIMEOUT',
        `Timed out waiting for processes in ${jobCgroupDir} to terminate`
      );
    }
    await killCgroupProcesses(jobCgroupDir, signalFn);
    await new Promise((r) => setTimeout(r, 25));
  }

  for (const child of await listChildCgroups(jobCgroupDir)) {
    try {
      await fs.rmdir(child);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new CgroupError(
          'CGROUP_RMDIR_FAILED',
          `Unable to remove child cgroup ${child}: ${err.message}`,
          err
        );
      }
    }
  }

  try {
    await fs.rmdir(jobCgroupDir);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new CgroupError(
        'CGROUP_RMDIR_FAILED',
        `Unable to remove job cgroup ${jobCgroupDir}: ${err.message}`,
        err
      );
    }
  }
}

function parseKeyValueMetrics(raw) {
  const result = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      const val = Number.parseInt(parts[1], 10);
      if (Number.isFinite(val)) {
        result[parts[0]] = val;
      }
    }
  }
  return result;
}

async function readIntMetric(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function readCgroupTelemetry(jobCgroupDir) {
  const telemetry = {
    memoryPeakBytes: null,
    memoryEvents: { low: 0, high: 0, max: 0, oom: 0, oom_kill: 0, oom_group_kill: 0 },
    pidsEvents: { max: 0 },
    oomKilled: false,
    pidsLimitHit: false,
  };

  if (!jobCgroupDir) {
    return telemetry;
  }

  telemetry.memoryPeakBytes = await readIntMetric(path.join(jobCgroupDir, 'memory.peak')).catch(() => null);

  try {
    const memEventsRaw = await fs.readFile(path.join(jobCgroupDir, 'memory.events'), 'utf8');
    const parsedMem = parseKeyValueMetrics(memEventsRaw);
    telemetry.memoryEvents = { ...telemetry.memoryEvents, ...parsedMem };
  } catch {
    // ignore if unavailable
  }

  try {
    const pidsEventsRaw = await fs.readFile(path.join(jobCgroupDir, 'pids.events'), 'utf8');
    const parsedPids = parseKeyValueMetrics(pidsEventsRaw);
    telemetry.pidsEvents = { ...telemetry.pidsEvents, ...parsedPids };
  } catch {
    // ignore if unavailable
  }

  telemetry.oomKilled =
    telemetry.memoryEvents.oom_kill > 0 ||
    telemetry.memoryEvents.oom_group_kill > 0 ||
    telemetry.memoryEvents.oom > 0;
  telemetry.pidsLimitHit = telemetry.pidsEvents.max > 0;

  return telemetry;
}

module.exports = {
  REQUIRED_CONTROLLERS,
  CgroupError,
  resetLatchedBaseCgroups,
  getCgroupProfile,
  detectCgroupV2Mount,
  readSelfCgroupRelPath,
  verifyControllers,
  resolveBaseCgroupDir,
  prepareJobsCgroupParent,
  createJobCgroup,
  killCgroupProcesses,
  cleanupJobCgroup,
  readCgroupTelemetry,
};
