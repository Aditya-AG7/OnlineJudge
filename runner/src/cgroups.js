const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const { validateJobId } = require('./workspace');
const {
  RESOURCE_PROFILES,
  getProfileDefinition,
  resolveResourceProfile,
} = require('./resourceLimits');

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

async function readPids(cgroupDir, { allowMissing = true } = {}) {
  const procsPath = path.join(cgroupDir, 'cgroup.procs');
  let raw;
  try {
    raw = await fs.readFile(procsPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (allowMissing) {
        return [];
      }
      throw new CgroupError(
        'CGROUP_NOT_FOUND',
        `Cgroup directory or procs file does not exist: ${procsPath}`,
        err
      );
    }
    throw new CgroupError(
      'CGROUP_PROCS_UNREADABLE',
      `Unable to read ${procsPath}: ${err.message}`,
      err
    );
  }

  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const pids = [];
  for (const token of tokens) {
    if (!/^[1-9]\d*$/.test(token)) {
      throw new CgroupError(
        'CGROUP_PROCS_MALFORMED',
        `Malformed PID entry "${token}" in ${procsPath}`
      );
    }
    const parsed = Number.parseInt(token, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new CgroupError(
        'CGROUP_PROCS_MALFORMED',
        `Out-of-range PID entry "${token}" in ${procsPath}`
      );
    }
    pids.push(parsed);
  }
  return pids;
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

async function writeCgroupLimit(filePath, valueStr, writeFn = null) {
  let fh;
  try {
    if (typeof writeFn === 'function') {
      await writeFn(filePath, valueStr);
      return;
    }
    fh = await fs.open(filePath, fsConstants.O_WRONLY);
    // Truncate regular mock files before writing while tolerating cgroupfs pseudo-files that ignore ftruncate
    await fh.truncate(0).catch(() => {});
    await fh.writeFile(`${valueStr}\n`, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new CgroupError(
        'CGROUP_LIMIT_FILE_MISSING',
        `Missing required cgroup limit file ${filePath}`,
        err
      );
    }
    throw new CgroupError(
      'CGROUP_LIMIT_WRITE_FAILED',
      `Unable to write cgroup limit ${filePath}: ${err.message}`,
      err
    );
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

async function readCgroupSingleValue(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new CgroupError(
        'CGROUP_LIMIT_FILE_MISSING',
        `Missing required cgroup limit file ${filePath}`,
        err
      );
    }
    throw new CgroupError(
      'CGROUP_LIMIT_UNREADABLE',
      `Unable to read cgroup limit file ${filePath}: ${err.message}`,
      err
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CgroupError(
      'CGROUP_LIMIT_MALFORMED',
      `Empty cgroup limit file ${filePath}`
    );
  }
  return trimmed;
}

async function verifySingleIntOrMaxLimit(filePath, expectedStr, errorCode, label) {
  const actual = await readCgroupSingleValue(filePath);
  if (actual !== 'max' && !/^\d+$/.test(actual)) {
    throw new CgroupError(
      'CGROUP_LIMIT_MALFORMED',
      `Malformed ${label} value "${actual}" in ${filePath}`
    );
  }
  if (actual !== expectedStr) {
    throw new CgroupError(
      errorCode,
      `Unexpected ${label} in ${filePath}: expected "${expectedStr}", got "${actual}"`
    );
  }
  return actual;
}

async function verifyServiceParentLimits(baseDir, serviceLimits) {
  await verifySingleIntOrMaxLimit(
    path.join(baseDir, 'memory.max'),
    String(serviceLimits.memoryMaxBytes),
    'CGROUP_SERVICE_LIMITS_MISMATCH',
    'service memory.max'
  );
  await verifySingleIntOrMaxLimit(
    path.join(baseDir, 'memory.high'),
    String(serviceLimits.memoryHighBytes),
    'CGROUP_SERVICE_LIMITS_MISMATCH',
    'service memory.high'
  );
  await verifySingleIntOrMaxLimit(
    path.join(baseDir, 'memory.swap.max'),
    String(serviceLimits.memorySwapMaxBytes),
    'CGROUP_SERVICE_LIMITS_MISMATCH',
    'service memory.swap.max'
  );
  await verifySingleIntOrMaxLimit(
    path.join(baseDir, 'pids.max'),
    String(serviceLimits.pidsMax),
    'CGROUP_SERVICE_LIMITS_MISMATCH',
    'service pids.max'
  );

  const cpuPath = path.join(baseDir, 'cpu.max');
  const cpuRaw = await readCgroupSingleValue(cpuPath);
  const cpuParts = cpuRaw.split(/\s+/);
  if (
    cpuParts.length !== 2 ||
    (cpuParts[0] !== 'max' && !/^\d+$/.test(cpuParts[0])) ||
    !/^\d+$/.test(cpuParts[1])
  ) {
    throw new CgroupError(
      'CGROUP_LIMIT_MALFORMED',
      `Malformed service cpu.max "${cpuRaw}" in ${cpuPath}`
    );
  }
  const normalizedCpu = cpuParts.join(' ');
  if (normalizedCpu !== serviceLimits.cpuMax) {
    throw new CgroupError(
      'CGROUP_SERVICE_LIMITS_MISMATCH',
      `Unexpected service cpu.max in ${cpuPath}: expected "${serviceLimits.cpuMax}", got "${normalizedCpu}"`
    );
  }
}

async function verifyStandardProfileCompatibility(baseDir) {
  const memMaxPath = path.join(baseDir, 'memory.max');
  let raw;
  try {
    raw = (await fs.readFile(memMaxPath, 'utf8')).trim();
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw new CgroupError(
      'CGROUP_LIMIT_UNREADABLE',
      `Unable to inspect service memory.max ${memMaxPath}: ${err.message}`,
      err
    );
  }
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed < 536870912) {
      throw new CgroupError(
        'CGROUP_PROFILE_CONFLICT',
        `Conflicting configuration: RUNNER_RESOURCE_PROFILE=standard (512 MiB ceiling) cannot run under smaller systemd service memory.max (${parsed} bytes)`
      );
    }
  }
}

async function verifyAggregateCgroupLimits(jobsParent, aggregateLimits) {
  await verifySingleIntOrMaxLimit(
    path.join(jobsParent, 'memory.max'),
    String(aggregateLimits.memoryMaxBytes),
    'CGROUP_LIMIT_VERIFY_FAILED',
    'aggregate memory.max'
  );
  await verifySingleIntOrMaxLimit(
    path.join(jobsParent, 'memory.swap.max'),
    String(aggregateLimits.memorySwapMaxBytes),
    'CGROUP_LIMIT_VERIFY_FAILED',
    'aggregate memory.swap.max'
  );
  await verifySingleIntOrMaxLimit(
    path.join(jobsParent, 'pids.max'),
    String(aggregateLimits.pidsMax),
    'CGROUP_LIMIT_VERIFY_FAILED',
    'aggregate pids.max'
  );
}

async function initializeAggregateCgroupLimits(jobsParent, aggregateLimits, options = {}) {
  const writeFn = options.writeLimitFn || null;
  await writeCgroupLimit(
    path.join(jobsParent, 'memory.max'),
    String(aggregateLimits.memoryMaxBytes),
    writeFn
  );
  await writeCgroupLimit(
    path.join(jobsParent, 'memory.swap.max'),
    String(aggregateLimits.memorySwapMaxBytes),
    writeFn
  );
  await writeCgroupLimit(
    path.join(jobsParent, 'pids.max'),
    String(aggregateLimits.pidsMax),
    writeFn
  );
  await verifyAggregateCgroupLimits(jobsParent, aggregateLimits);
}

async function prepareJobsCgroupParent(options = {}) {
  const profile = getCgroupProfile(options);
  const resourceProfileName = resolveResourceProfile(options.resourceProfile);
  const profileDef = getProfileDefinition(resourceProfileName);

  if (resourceProfileName === RESOURCE_PROFILES.AZURE_SMALL && !profile.requireDelegatedSubtree) {
    throw new CgroupError(
      'CGROUP_AZURE_SMALL_REQUIRES_EC2',
      'azure-small resource profile requires host-native CGROUP_PROFILE=ec2 delegated service hierarchy'
    );
  }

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

  if (profileDef.serviceCgroup) {
    await verifyServiceParentLimits(baseDir, profileDef.serviceCgroup);
  } else if (resourceProfileName === RESOURCE_PROFILES.STANDARD && (profile.requireDelegatedSubtree || options.verifyServiceLimits === true)) {
    await verifyStandardProfileCompatibility(baseDir);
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

  if (profileDef.aggregateCgroup && options.deferAggregateLimits !== true) {
    if (options.initializeAggregate === true) {
      await initializeAggregateCgroupLimits(jobsParent, profileDef.aggregateCgroup, options);
    } else {
      await verifyAggregateCgroupLimits(jobsParent, profileDef.aggregateCgroup);
    }
  }

  return {
    profile,
    resourceProfile: resourceProfileName,
    cgroupRoot: profile.cgroupRoot,
    baseDir,
    jobsParent,
  };
}

async function createJobCgroup(jobId, options = {}) {
  validateJobId(jobId);
  const { profile, resourceProfile, cgroupRoot, baseDir, jobsParent } =
    await prepareJobsCgroupParent({
      ...options,
      deferAggregateLimits: false,
      initializeAggregate: false,
    });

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
    resourceProfile,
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

/**
 * Verifies that all compile and execution phase cgroups for jobId (including any
 * hashed >64-char registered phase identifiers) have been removed and contain
 * zero lingering processes. Fails closed on invalid IDs, permission errors,
 * unreadable jobs parent or cgroup files, malformed cgroup.procs, or existing
 * (even empty) job cgroup directories.
 */
async function verifyJobCgroupsRemoved(jobId, options = {}) {
  validateJobId(jobId);
  const profile = getCgroupProfile(options);
  await detectCgroupV2Mount(profile.cgroupRoot, options.mountsPath);
  const baseDir = await resolveBaseCgroupDir(profile, options);
  const jobsParent = path.resolve(path.join(baseDir, profile.jobsSubdir));

  const registeredPhaseIds = new Set();
  if (options.phaseCgroupIds !== undefined && options.phaseCgroupIds !== null) {
    if (typeof options.phaseCgroupIds[Symbol.iterator] !== 'function') {
      throw new CgroupError(
        'CGROUP_INVALID_PHASE_ID',
        'phaseCgroupIds must be an iterable collection of valid cgroup identifiers'
      );
    }
    for (const phaseId of options.phaseCgroupIds) {
      validateJobId(phaseId);
      const candidateDir = path.resolve(jobsParent, phaseId);
      if (path.dirname(candidateDir) !== jobsParent || path.basename(candidateDir) !== phaseId) {
        throw new CgroupError(
          'CGROUP_INVALID_PHASE_ID',
          `Phase cgroup identifier "${phaseId}" escapes jobsParent`
        );
      }
      registeredPhaseIds.add(phaseId);
    }
  }

  let entries;
  try {
    entries = await fs.readdir(jobsParent, { withFileTypes: true });
  } catch (err) {
    throw new CgroupError(
      'CGROUP_JOBS_PARENT_UNREADABLE',
      `Unable to inspect jobs cgroup parent ${jobsParent}: ${err.message}`,
      err
    );
  }

  const phasePrefix = `${jobId}-`;
  const existingDirs = [];
  const remainingPids = [];

  for (const entry of entries) {
    if (
      entry.name !== jobId &&
      !entry.name.startsWith(phasePrefix) &&
      !registeredPhaseIds.has(entry.name)
    ) {
      continue;
    }

    const dirPath = path.join(jobsParent, entry.name);
    if (!entry.isDirectory()) {
      throw new CgroupError(
        'CGROUP_UNEXPECTED_ENTRY',
        `Unexpected non-directory cgroup entry ${dirPath}`
      );
    }

    existingDirs.push(dirPath);
    const pids = await readPids(dirPath, { allowMissing: false });
    for (const pid of pids) {
      remainingPids.push(pid);
    }
  }

  for (const phaseId of registeredPhaseIds) {
    const phaseDir = path.join(jobsParent, phaseId);
    if (existingDirs.includes(phaseDir)) continue;
    try {
      await fs.lstat(phaseDir);
      existingDirs.push(phaseDir);
      const pids = await readPids(phaseDir, { allowMissing: false });
      for (const pid of pids) {
        remainingPids.push(pid);
      }
    } catch (err) {
      if (err instanceof CgroupError) {
        throw err;
      }
      if (err.code !== 'ENOENT') {
        throw new CgroupError(
          'CGROUP_PHASE_UNREADABLE',
          `Unable to verify removal of registered phase cgroup ${phaseDir}: ${err.message}`,
          err
        );
      }
    }
  }

  return {
    removed: existingDirs.length === 0 && remainingPids.length === 0,
    jobsParent,
    existingDirs,
    remainingPids,
  };
}

function parseKeyValueMetrics(raw, sourceLabel = 'cgroup metric file') {
  const result = {};
  let parsedLines = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length !== 2 || !parts[0] || !/^\d+$/.test(parts[1])) {
      throw new CgroupError(
        'CGROUP_TELEMETRY_MALFORMED',
        `Malformed metric line "${trimmed}" in ${sourceLabel}`
      );
    }
    const [key, rawVal] = parts;
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      throw new CgroupError(
        'CGROUP_TELEMETRY_MALFORMED',
        `Duplicate metric key "${key}" in ${sourceLabel}`
      );
    }
    const val = Number.parseInt(rawVal, 10);
    if (!Number.isSafeInteger(val)) {
      throw new CgroupError(
        'CGROUP_TELEMETRY_MALFORMED',
        `Numeric metric value out of safe integer range in ${sourceLabel}`
      );
    }
    result[key] = val;
    parsedLines += 1;
  }
  if (parsedLines === 0) {
    throw new CgroupError('CGROUP_TELEMETRY_EMPTY', `Empty telemetry file: ${sourceLabel}`);
  }
  return result;
}

async function readOptionalIntMetric(filePath, telemetryErrors) {
  try {
    const raw = (await fs.readFile(filePath, 'utf8')).trim();
    if (!/^\d+$/.test(raw)) {
      telemetryErrors.push(`Malformed integer in ${filePath}: "${raw}"`);
      return { value: null, error: true };
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed)) {
      telemetryErrors.push(`Out-of-range integer in ${filePath}`);
      return { value: null, error: true };
    }
    return { value: parsed, error: false };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      telemetryErrors.push(`Unable to read ${filePath}: ${err.message}`);
      return { value: null, error: true };
    }
    return { value: null, error: false };
  }
}

/**
 * Reads hierarchical cgroups v2 counters from the phase cgroup directory BEFORE
 * cleanupJobCgroup removes it.
 *
 * Required event counters (missing/malformed -> oomKilled/pidsLimitHit remain null, telemetryFailed=true):
 * - memory.events: `oom`, `oom_kill` (`oom_group_kill`, `low`, `high`, `max` optional for kernel compatibility)
 * - pids.events: `max`
 *
 * Optional telemetry metrics (ENOENT yields null without failure; malformed/unreadable sets telemetryFailed=true):
 * - memory.peak, memory.current, pids.current, cpu.stat
 */
async function readCgroupTelemetry(jobCgroupDir) {
  const telemetryErrors = [];

  if (!jobCgroupDir) {
    return {
      memoryPeakBytes: null,
      memoryCurrentBytes: null,
      memoryEvents: null,
      pidsEvents: null,
      pidsCurrent: null,
      cpuStat: null,
      oomKilled: null,
      pidsLimitHit: null,
      telemetryFailed: true,
      telemetryErrors: ['Missing jobCgroupDir'],
    };
  }

  const memPeakRes = await readOptionalIntMetric(
    path.join(jobCgroupDir, 'memory.peak'),
    telemetryErrors
  );
  const memCurrRes = await readOptionalIntMetric(
    path.join(jobCgroupDir, 'memory.current'),
    telemetryErrors
  );
  const pidsCurrRes = await readOptionalIntMetric(
    path.join(jobCgroupDir, 'pids.current'),
    telemetryErrors
  );

  let memoryEvents = null;
  let oomKilled = null;
  let memEventsFailed = false;
  try {
    const memEventsPath = path.join(jobCgroupDir, 'memory.events');
    const memEventsRaw = await fs.readFile(memEventsPath, 'utf8');
    const parsedMem = parseKeyValueMetrics(memEventsRaw, memEventsPath);
    const missingMemKeys = ['oom', 'oom_kill'].filter(
      (k) => !Object.prototype.hasOwnProperty.call(parsedMem, k)
    );
    if (missingMemKeys.length > 0) {
      throw new CgroupError(
        'CGROUP_TELEMETRY_MISSING_KEY',
        `Missing required memory.events key(s): ${missingMemKeys.join(', ')}`
      );
    }
    memoryEvents = { ...parsedMem };
    oomKilled =
      memoryEvents.oom_kill > 0 ||
      (memoryEvents.oom_group_kill ?? 0) > 0 ||
      memoryEvents.oom > 0;
  } catch (err) {
    memEventsFailed = true;
    memoryEvents = null;
    oomKilled = null;
    telemetryErrors.push(`memory.events unavailable: ${err.message}`);
  }

  let pidsEvents = null;
  let pidsLimitHit = null;
  let pidsEventsFailed = false;
  try {
    const pidsEventsPath = path.join(jobCgroupDir, 'pids.events');
    const pidsEventsRaw = await fs.readFile(pidsEventsPath, 'utf8');
    const parsedPids = parseKeyValueMetrics(pidsEventsRaw, pidsEventsPath);
    if (!Object.prototype.hasOwnProperty.call(parsedPids, 'max')) {
      throw new CgroupError(
        'CGROUP_TELEMETRY_MISSING_KEY',
        'Missing required pids.events key: max'
      );
    }
    pidsEvents = { ...parsedPids };
    pidsLimitHit = pidsEvents.max > 0;
  } catch (err) {
    pidsEventsFailed = true;
    pidsEvents = null;
    pidsLimitHit = null;
    telemetryErrors.push(`pids.events unavailable: ${err.message}`);
  }

  let cpuStat = null;
  try {
    const cpuStatPath = path.join(jobCgroupDir, 'cpu.stat');
    const cpuRaw = await fs.readFile(cpuStatPath, 'utf8');
    const parsedCpu = parseKeyValueMetrics(cpuRaw, cpuStatPath);
    cpuStat = {
      usageUsec: parsedCpu.usage_usec ?? null,
      userUsec: parsedCpu.user_usec ?? null,
      systemUsec: parsedCpu.system_usec ?? null,
      nrPeriods: parsedCpu.nr_periods ?? null,
      nrThrottled: parsedCpu.nr_throttled ?? null,
      throttledUsec: parsedCpu.throttled_usec ?? null,
    };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      telemetryErrors.push(`cpu.stat unavailable: ${err.message}`);
    }
  }

  const telemetryFailed =
    memEventsFailed ||
    pidsEventsFailed ||
    memPeakRes.error ||
    memCurrRes.error ||
    pidsCurrRes.error ||
    telemetryErrors.length > 0;

  return {
    memoryPeakBytes: memPeakRes.value,
    memoryCurrentBytes: memCurrRes.value,
    memoryEvents,
    pidsEvents,
    pidsCurrent: pidsCurrRes.value,
    cpuStat,
    oomKilled,
    pidsLimitHit,
    telemetryFailed,
    telemetryErrors,
  };
}

async function readLocalMemoryEvents(cgroupDir, { required = false, readFileFn = fs.readFile } = {}) {
  if (!cgroupDir) {
    if (required) {
      throw new CgroupError(
        'CGROUP_PARENT_TELEMETRY_MISSING',
        'Missing cgroup directory path for required memory.events.local telemetry'
      );
    }
    return { present: false, oomDetected: null, events: null };
  }
  const localEventsPath = path.join(cgroupDir, 'memory.events.local');
  let raw;
  try {
    raw = await readFileFn(localEventsPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (required) {
        throw new CgroupError(
          'CGROUP_PARENT_TELEMETRY_MISSING',
          `Missing required parent telemetry file ${localEventsPath}`,
          err
        );
      }
      return { present: false, oomDetected: null, events: null };
    }
    throw new CgroupError(
      required ? 'CGROUP_PARENT_TELEMETRY_UNREADABLE' : 'CGROUP_TELEMETRY_UNREADABLE',
      `Unable to read ${localEventsPath}: ${err.message}`,
      err
    );
  }

  let parsed;
  try {
    parsed = parseKeyValueMetrics(raw, localEventsPath);
    const missing = ['oom', 'oom_kill'].filter(
      (k) => !Object.prototype.hasOwnProperty.call(parsed, k)
    );
    if (missing.length > 0) {
      throw new CgroupError(
        required ? 'CGROUP_PARENT_TELEMETRY_MALFORMED' : 'CGROUP_TELEMETRY_MISSING_KEY',
        `Missing required memory.events.local key(s) in ${localEventsPath}: ${missing.join(', ')}`
      );
    }
  } catch (err) {
    if (required) {
      if (err instanceof CgroupError && err.code === 'CGROUP_PARENT_TELEMETRY_MALFORMED') {
        throw err;
      }
      throw new CgroupError(
        'CGROUP_PARENT_TELEMETRY_MALFORMED',
        `Invalid required parent telemetry in ${localEventsPath}: ${err.message}`,
        err
      );
    }
    throw err;
  }

  const oomDetected =
    parsed.oom > 0 ||
    parsed.oom_kill > 0 ||
    (parsed.oom_group_kill ?? 0) > 0;
  return { present: true, oomDetected, events: { ...parsed } };
}

async function checkParentLocalOom({
  baseDir,
  jobsParent,
  daemonSubdir = 'oj-daemon',
  checkBase = false,
  required = false,
} = {}) {
  const aggregateLocal = await readLocalMemoryEvents(jobsParent, { required });
  const daemonDir = baseDir ? path.join(baseDir, daemonSubdir) : null;
  const daemonLocal = await readLocalMemoryEvents(daemonDir, { required });
  const inspectBase = Boolean(checkBase || required);
  const serviceLocal = inspectBase
    ? await readLocalMemoryEvents(baseDir, { required })
    : { present: false, oomDetected: null, events: null };

  const daemonOrServiceConfirmedTrue =
    daemonLocal.oomDetected === true || serviceLocal.oomDetected === true;
  const daemonOrServiceAnyFalse =
    daemonLocal.oomDetected === false || serviceLocal.oomDetected === false;

  return {
    aggregateOomKilled: aggregateLocal.oomDetected,
    daemonOomKilled: daemonOrServiceConfirmedTrue
      ? true
      : daemonOrServiceAnyFalse
        ? false
        : null,
    serviceOomKilled: serviceLocal.oomDetected,
    aggregateLocalEvents: aggregateLocal.events,
    daemonLocalEvents: daemonLocal.events,
    serviceLocalEvents: serviceLocal.events,
  };
}

async function assertParentLocalOomClean(options = {}) {
  const status = await checkParentLocalOom({
    ...options,
    checkBase: true,
    required: true,
  });
  if (status.serviceOomKilled === true) {
    throw new CgroupError(
      'DAEMON_CGROUP_OOM',
      'Service parent cgroup memory.events.local reports non-zero OOM counter'
    );
  }
  if (status.daemonOomKilled === true) {
    throw new CgroupError(
      'DAEMON_CGROUP_OOM',
      'Runner daemon cgroup memory.events.local reports non-zero OOM counter'
    );
  }
  if (status.aggregateOomKilled === true) {
    throw new CgroupError(
      'AGGREGATE_CGROUP_OOM',
      'Aggregate jobs cgroup memory.events.local reports non-zero OOM counter'
    );
  }
  return status;
}

module.exports = {
  REQUIRED_CONTROLLERS,
  CgroupError,
  resetLatchedBaseCgroups,
  getCgroupProfile,
  detectCgroupV2Mount,
  readSelfCgroupRelPath,
  validateProductionServiceSubtree,
  verifyControllers,
  readPids,
  resolveBaseCgroupDir,
  verifyServiceParentLimits,
  verifyAggregateCgroupLimits,
  initializeAggregateCgroupLimits,
  prepareJobsCgroupParent,
  createJobCgroup,
  killCgroupProcesses,
  cleanupJobCgroup,
  verifyJobCgroupsRemoved,
  readCgroupTelemetry,
  readLocalMemoryEvents,
  checkParentLocalOom,
  assertParentLocalOomClean,
};
