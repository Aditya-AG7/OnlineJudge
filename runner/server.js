const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('./src/app');
const { createBrokerExecutionEngine } = require('./src/brokerExecutionEngine');
const { getCgroupProfile, validateProductionServiceSubtree } = require('./src/cgroups');
const { parseMaxConcurrentJobs } = require('./src/concurrency');
const { RESOURCE_PROFILES, resolveResourceProfile } = require('./src/resourceLimits');
const {
  verifyRunnerStartupEnvironment,
  verifyRunnerShutdownClean,
} = require('./src/startupCleanup');
const { persistCleanupFailureState } = require('./src/cleanupState');

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '::0']);
const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;
const MAX_SHUTDOWN_GRACE_MS = 120_000;

function resolveRunnerBindConfig(env = process.env) {
  const isProduction = (env.NODE_ENV || 'development') === 'production';
  const rawHost = env.RUNNER_HOST ?? env.HOST;
  let host;

  if (rawHost === undefined || rawHost === null) {
    host = isProduction ? '127.0.0.1' : '0.0.0.0';
  } else {
    host = String(rawHost).trim();
  }

  if (!host) {
    throw new Error('Invalid configuration: RUNNER_HOST must not be empty');
  }

  if (isProduction && WILDCARD_HOSTS.has(host)) {
    throw new Error(
      `Invalid configuration: production RUNNER_HOST "${host}" must not bind indiscriminately to all interfaces`
    );
  }

  if (host !== 'localhost' && net.isIP(host) === 0) {
    throw new Error(
      `Invalid configuration: RUNNER_HOST "${host}" must be a valid IPv4/IPv6 address or "localhost"`
    );
  }

  const rawPort = env.PORT === undefined || env.PORT === '' ? '8080' : String(env.PORT).trim();
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== rawPort) {
    throw new Error(`Invalid configuration: PORT "${rawPort}" must be an integer between 1 and 65535`);
  }

  return { host, port, isProduction };
}

function resolveShutdownGraceMs(env = process.env) {
  const raw = env.RUNNER_SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SHUTDOWN_GRACE_MS;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > MAX_SHUTDOWN_GRACE_MS) {
    throw new Error(
      `Invalid configuration: RUNNER_SHUTDOWN_GRACE_MS must be an integer between 1000 and ${MAX_SHUTDOWN_GRACE_MS}`
    );
  }
  return parsed;
}

function createRunnerShutdownHandler({
  app: targetApp,
  server,
  drainTimeoutMs = DEFAULT_SHUTDOWN_GRACE_MS,
  verifyShutdownCleanFn = verifyRunnerShutdownClean,
  startupState = null,
  exitFn = process.exit,
} = {}) {
  let shutdownPromise = null;

  return function shutdown(signal = 'SIGTERM') {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      console.log(`Received ${signal}; stopping new runner job admission and draining active work...`);

      let forcedExit = false;
      const forceTimer = setTimeout(() => {
        forcedExit = true;
        if (server && typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        console.error('CRITICAL: Runner graceful shutdown timed out; forcing exit with error status');
        exitFn(1);
      }, drainTimeoutMs + 5_000);
      if (typeof forceTimer.unref === 'function') {
        forceTimer.unref();
      }

      try {
        const drainResult = typeof targetApp.beginShutdown === 'function'
          ? await targetApp.beginShutdown({ drainTimeoutMs })
          : { ok: true, cleanupFailed: false, cleanupPending: false, timedOut: false, reason: null };

        if (server && typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }

        await new Promise((resolve) => {
          if (!server || !server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        });

        if (forcedExit) {
          return;
        }

        const cleanCheck = (startupState && (!startupState.verified || startupState.useBroker))
          ? { verified: true, skipped: true }
          : await verifyShutdownCleanFn();

        clearTimeout(forceTimer);

        if (forcedExit) {
          return;
        }

        if (!drainResult.ok || !cleanCheck.verified) {
          const failureReason = drainResult.reason || cleanCheck.reason || 'unknown shutdown cleanup failure';
          if (typeof targetApp.latchCleanupFailure === 'function') {
            await targetApp.latchCleanupFailure(failureReason, 'shutdown');
          }
          console.error(
            `CRITICAL: Runner shutdown completed with unresolved cleanup or drain errors: ${failureReason}`
          );
          exitFn(1);
          return;
        }

        console.log('Runner graceful shutdown and cleanup verification complete.');
        exitFn(0);
      } catch (err) {
        clearTimeout(forceTimer);
        if (forcedExit) {
          return;
        }
        const errMsg = err ? err.message || String(err) : 'Unknown error';
        if (typeof targetApp.latchCleanupFailure === 'function') {
          await targetApp.latchCleanupFailure(errMsg, 'shutdown');
        }
        console.error(
          `CRITICAL: Error during runner graceful shutdown: ${errMsg}`
        );
        exitFn(1);
      }
    })();

    return shutdownPromise;
  };
}

const startupState = {
  verified: false,
  cleanupFailed: false,
  reason: 'Startup cleanup verification pending',
  resourceProfile: null,
  useBroker: false,
  brokerEngine: null,
};

const app = createApp({
  getStartupCleanupVerified: () => startupState.verified,
  getCleanupFailed: () => startupState.cleanupFailed,
  getBrokerEngine: () => startupState.brokerEngine,
  getResourceProfile: () =>
    startupState.resourceProfile !== null
      ? startupState.resourceProfile
      : resolveResourceProfile(),
  onCleanupFailure: async ({ reason, source, runnerInstanceId, jobId }) => {
    startupState.cleanupFailed = true;
    if (!startupState.useBroker) {
      await persistCleanupFailureState({ reason, source, runnerInstanceId, jobId });
    }
  },
});

function startRunnerServer({ env = process.env } = {}) {
  const bindConfig = resolveRunnerBindConfig(env);
  const drainTimeoutMs = resolveShutdownGraceMs(env);
  const resourceProfile = resolveResourceProfile(env.RUNNER_RESOURCE_PROFILE);
  parseMaxConcurrentJobs(env.RUNNER_MAX_CONCURRENT_JOBS, { resourceProfile });
  startupState.resourceProfile = resourceProfile;
  const useBroker = bindConfig.isProduction || env.RUNNER_USE_BROKER === '1';
  startupState.useBroker = useBroker;

  if (useBroker) {
    const brokerEngine = createBrokerExecutionEngine({
      socketPath: env.RUNNER_BROKER_SOCKET,
    });
    startupState.brokerEngine = brokerEngine;
    brokerEngine.getBrokerStatus()
      .then((bStatus) => {
        startupState.verified = Boolean(bStatus.brokerConnected && !bStatus.cleanupFailed && bStatus.brokerReady);
        startupState.cleanupFailed = Boolean(bStatus.cleanupFailed);
        startupState.reason = startupState.verified ? null : (bStatus.error || 'Native broker not yet ready');
        if (!startupState.verified) {
          console.error(`CRITICAL: Runner broker startup check failed closed: ${startupState.reason}`);
        } else {
          console.log(`Runner connected to native broker (state=${bStatus.brokerState})`);
        }
      })
      .catch((err) => {
        startupState.verified = false;
        startupState.reason = err?.message || 'Native broker startup probe failed';
        console.error(`CRITICAL: Runner broker startup probe error: ${startupState.reason}`);
      });
  } else {
    startupState.brokerEngine = null;
    verifyRunnerStartupEnvironment({ persistOnFailure: true, resourceProfile })
      .then((res) => {
        startupState.verified = Boolean(res.verified);
        startupState.cleanupFailed = Boolean(res.cleanupFailed || res.persistentCleanupFailed);
        startupState.reason = res.reason || null;
        if (!startupState.verified) {
          console.error(`CRITICAL: Runner startup verification failed closed: ${startupState.reason}`);
        } else {
          console.log(
            `Runner startup verified clean (cleanedCgroups=${res.cleanedCgroups}, cleanedWorkspaces=${res.cleanedWorkspaces})`
          );
        }
      })
      .catch((err) => {
        startupState.verified = false;
        startupState.cleanupFailed = true;
        startupState.reason = err?.message || 'Startup verification error';
        console.error(`CRITICAL: Runner startup verification error: ${startupState.reason}`);
      });
  }

  const server = app.listen(bindConfig.port, bindConfig.host, () => {
    console.log(`Runner service listening on port ${bindConfig.port} (host=${bindConfig.host})`);
  });

  const shutdown = createRunnerShutdownHandler({
    app,
    server,
    drainTimeoutMs,
    startupState,
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { app, server, bindConfig, shutdown, startupState };
}

async function verifyBindHostInterface(
  host,
  {
    interfacesFn = os.networkInterfaces,
    createServerFn = net.createServer,
    timeoutMs = 3000,
  } = {}
) {
  const assignedAddresses = [];
  try {
    const ifaces = interfacesFn() || {};
    for (const entries of Object.values(ifaces)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry && typeof entry.address === 'string') {
          assignedAddresses.push(entry.address);
        }
      }
    }
  } catch {
    // Interface enumeration is diagnostic only.
  }

  const effectiveTimeoutMs =
    Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 3000;
  const requireExactIpMatch = net.isIP(host) !== 0 && !WILDCARD_HOSTS.has(host);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let closing = false;
    let server = null;
    let timer = null;

    const cleanupTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      reject(err);
    };

    const attemptLateClose = () => {
      if (!server || typeof server.close !== 'function') return;
      try {
        server.close(() => {});
      } catch {
        // Ignore cleanup exceptions after timeout or error settlement
      }
    };

    const closeServerWithCallback = (onClosed) => {
      if (!server || closing) return;
      closing = true;
      try {
        server.close((closeErr) => {
          onClosed(closeErr || null);
        });
      } catch (syncCloseErr) {
        onClosed(syncCloseErr);
      }
    };

    const buildCombinedFailureError = (primaryErr, closeErr) => {
      const closeCodePart = closeErr?.code ? ` (${closeErr.code})` : '';
      const closeDetail = closeErr?.message || String(closeErr);
      const combined = new AggregateError(
        [primaryErr, closeErr],
        `${primaryErr.message} Socket cleanup also failed${closeCodePart} (${closeDetail}).`
      );
      if (primaryErr?.code) combined.code = primaryErr.code;
      combined.cleanupErrorCode = closeErr?.code || null;
      combined.cause = closeErr;
      return combined;
    };

    timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = new Error(
        `Configured RUNNER_HOST "${host}" timed out during TCP bind verification after ${effectiveTimeoutMs}ms. Verify the persistent runner bridge address is assigned.`
      );
      timeoutErr.code = 'ETIMEDOUT';
      finishReject(timeoutErr);
      attemptLateClose();
    }, effectiveTimeoutMs);

    try {
      server = createServerFn((socket) => {
        try {
          if (socket && typeof socket.destroy === 'function') {
            socket.destroy();
          }
        } catch {
          // Ignore errors destroying unexpected connections
        }
      });
    } catch (createErr) {
      const codeSuffix = createErr?.code ? ` (${createErr.code})` : '';
      const detail = createErr?.message || String(createErr);
      const err = new Error(
        `Configured RUNNER_HOST "${host}" failed TCP bind verification${codeSuffix}: unable to create probe socket (${detail}).`
      );
      if (createErr?.code) err.code = createErr.code;
      finishReject(err);
      return;
    }

    if (!server || typeof server.on !== 'function' || typeof server.listen !== 'function') {
      finishReject(
        new Error(
          `Configured RUNNER_HOST "${host}" failed TCP bind verification: invalid probe server instance.`
        )
      );
      return;
    }

    // Keep error handler attached throughout probe lifetime to prevent unhandled error events after timeout/settlement.
    server.on('error', (listenErr) => {
      if (timedOut || settled) {
        return;
      }
      const codePart = listenErr?.code ? ` (${listenErr.code})` : '';
      const detail = listenErr?.message || String(listenErr || 'Unknown socket error');
      const err = new Error(
        `Configured RUNNER_HOST "${host}" failed TCP bind verification${codePart}. Verify the persistent runner bridge address is assigned (${detail}).`
      );
      if (listenErr?.code) err.code = listenErr.code;
      attemptLateClose();
      finishReject(err);
    });

    server.once('listening', () => {
      if (timedOut || settled) {
        attemptLateClose();
        return;
      }

      let bound;
      try {
        bound = typeof server.address === 'function' ? server.address() : null;
      } catch (addrErr) {
        const primaryErr = new Error(
          `Configured RUNNER_HOST "${host}" failed to inspect bound socket address: ${addrErr?.message || addrErr}.`,
          { cause: addrErr }
        );
        if (addrErr?.code) primaryErr.code = addrErr.code;

        closeServerWithCallback((closeErr) => {
          if (timedOut || settled) {
            return;
          }
          if (closeErr) {
            attemptLateClose();
            finishReject(buildCombinedFailureError(primaryErr, closeErr));
            return;
          }
          finishReject(primaryErr);
        });
        return;
      }

      const validBoundObject =
        bound &&
        typeof bound === 'object' &&
        typeof bound.address === 'string' &&
        bound.address.length > 0;
      const addressMatches =
        validBoundObject && (requireExactIpMatch ? bound.address === host : true);

      if (!addressMatches) {
        const observed =
          bound && typeof bound === 'object' ? bound.address ?? 'unknown' : String(bound);
        const mismatchErr = new Error(
          `Configured RUNNER_HOST "${host}" TCP bind verification bound unexpected address "${observed}".`
        );
        mismatchErr.code = 'EUNEXPECTEDADDR';
        closeServerWithCallback((closeErr) => {
          if (timedOut || settled) {
            return;
          }
          if (closeErr) {
            attemptLateClose();
            finishReject(buildCombinedFailureError(mismatchErr, closeErr));
            return;
          }
          finishReject(mismatchErr);
        });
        return;
      }

      closeServerWithCallback((closeErr) => {
        if (timedOut || settled) {
          return;
        }
        if (closeErr) {
          attemptLateClose();
          const closeCodePart = closeErr?.code ? ` (${closeErr.code})` : '';
          const closeDetail = closeErr?.message || String(closeErr);
          const wrappedCloseErr = new Error(
            `Configured RUNNER_HOST "${host}" TCP bind succeeded, but closing verification socket failed${closeCodePart} (${closeDetail}).`,
            { cause: closeErr }
          );
          if (closeErr?.code) wrappedCloseErr.code = closeErr.code;
          finishReject(wrappedCloseErr);
          return;
        }
        finishResolve({
          ok: true,
          assignedAddresses,
          boundAddress: bound.address,
          boundPort: bound.port ?? null,
        });
      });
    });

    try {
      server.listen({
        host,
        port: 0,
        exclusive: true,
      });
    } catch (syncListenErr) {
      const codePart = syncListenErr?.code ? ` (${syncListenErr.code})` : '';
      const detail = syncListenErr?.message || String(syncListenErr);
      const err = new Error(
        `Configured RUNNER_HOST "${host}" failed TCP bind verification${codePart}. Verify the persistent runner bridge address is assigned (${detail}).`
      );
      if (syncListenErr?.code) err.code = syncListenErr.code;
      attemptLateClose();
      finishReject(err);
    }
  });
}

async function runRunnerStartupPreflight({
  env = process.env,
  interfacesFn = os.networkInterfaces,
  createServerFn = net.createServer,
  bindTimeoutMs = 3000,
  fsModule = fs,
  cgroupRoot = env.EC2_CGROUP_V2_ROOT || '/sys/fs/cgroup',
} = {}) {
  const bindConfig = resolveRunnerBindConfig(env);
  resolveShutdownGraceMs(env);
  const resourceProfile = resolveResourceProfile(env.RUNNER_RESOURCE_PROFILE);
  parseMaxConcurrentJobs(env.RUNNER_MAX_CONCURRENT_JOBS, { resourceProfile });
  await verifyBindHostInterface(bindConfig.host, {
    interfacesFn,
    createServerFn,
    timeoutMs: bindTimeoutMs,
  });

  const useBroker =
    bindConfig.isProduction ||
    Boolean(env.RUNNER_BROKER_SOCKET) ||
    env.RUNNER_USE_BROKER === '1';

  if (useBroker) {
    const brokerSock = (env.RUNNER_BROKER_SOCKET || '/run/onlinejudge-broker/broker.sock').trim();
    if (!brokerSock.startsWith('/')) {
      throw new Error(`Invalid RUNNER_BROKER_SOCKET path: ${brokerSock}`);
    }
    return { ok: true, bindConfig, resourceProfile, useBroker: true, brokerSocket: brokerSock };
  }

  if (bindConfig.isProduction) {
    const baseDir = path.resolve(env.ONLINEJUDGE_BASE_DIR || '/opt/onlinejudge/current');
    const jobsDir = path.resolve(env.JOBS_DIR || '/opt/onlinejudge/jobs');
    const stateDir = path.resolve(env.RUNNER_STATE_DIR || '/opt/onlinejudge/state');
    const nsjailBin = path.resolve(env.NSJAIL_BIN || path.join(baseDir, 'bin', 'nsjail'));

    for (const reqDir of [baseDir, jobsDir, stateDir]) {
      const st = fsModule.statSync(reqDir);
      if (!st.isDirectory()) {
        throw new Error(`Required directory does not exist: ${reqDir}`);
      }
    }
    const jobsLst = fsModule.lstatSync(jobsDir);
    const stateLst = fsModule.lstatSync(stateDir);
    if (jobsLst.isSymbolicLink() || stateLst.isSymbolicLink()) {
      throw new Error('JOBS_DIR and RUNNER_STATE_DIR must be real non-symlink directories');
    }
    fsModule.accessSync(nsjailBin, fsModule.constants.X_OK);

    const cgroupProfileName = env.CGROUP_PROFILE || 'ec2';
    const serviceSubtree = env.EC2_CGROUP_SERVICE_PATH;
    if (resourceProfile === RESOURCE_PROFILES.AZURE_SMALL) {
      if (cgroupProfileName !== 'ec2') {
        throw new Error(
          `Invalid configuration: azure-small resource profile requires CGROUP_PROFILE=ec2 (got "${cgroupProfileName}")`
        );
      }
      const cgProfile = getCgroupProfile({
        profile: 'ec2',
        cgroupRoot,
        servicePath: serviceSubtree,
      });
      validateProductionServiceSubtree(serviceSubtree, cgProfile);
    } else if (cgroupProfileName === 'ec2' && serviceSubtree) {
      const cgProfile = getCgroupProfile({
        profile: 'ec2',
        cgroupRoot,
        servicePath: serviceSubtree,
      });
      const validatedRel = validateProductionServiceSubtree(serviceSubtree, cgProfile);
      const cleanRel = validatedRel.replace(/^\/+/, '');
      const serviceMemMaxPath = path.join(path.resolve(cgroupRoot), cleanRel, 'memory.max');
      try {
        const rawMax = fsModule.readFileSync(serviceMemMaxPath, 'utf8').trim();
        if (/^\d+$/.test(rawMax)) {
          const parsedMax = Number.parseInt(rawMax, 10);
          if (Number.isSafeInteger(parsedMax) && parsedMax < 536870912) {
            throw new Error(
              `Conflicting configuration: RUNNER_RESOURCE_PROFILE=standard (512 MiB ceiling) cannot run under smaller systemd service memory.max (${parsedMax} bytes)`
            );
          }
        }
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          throw err;
        }
      }
    }
  } else if (resourceProfile === RESOURCE_PROFILES.AZURE_SMALL) {
    throw new Error(
      'Invalid configuration: azure-small resource profile requires production host-native CGROUP_PROFILE=ec2 delegated service hierarchy'
    );
  }

  return { ok: true, bindConfig, resourceProfile };
}

async function runPreflightCli({
  preflightFn = runRunnerStartupPreflight,
  log = console.log,
  error = console.error,
} = {}) {
  try {
    const result = await preflightFn();
    log(
      `Runner preflight verified (host=${result.bindConfig.host}, port=${result.bindConfig.port})`
    );
    return 0;
  } catch (err) {
    error(`Runner preflight failed: ${err?.message || 'Unknown error'}`);
    return 1;
  }
}

if (require.main === module) {
  if (process.argv.includes('--preflight')) {
    runPreflightCli()
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err) => {
        console.error(`Runner preflight failed: ${err?.message || 'Unknown error'}`);
        process.exitCode = 1;
      });
  } else {
    startRunnerServer();
  }
}

app.resolveRunnerBindConfig = resolveRunnerBindConfig;
app.resolveShutdownGraceMs = resolveShutdownGraceMs;
app.verifyBindHostInterface = verifyBindHostInterface;
app.runRunnerStartupPreflight = runRunnerStartupPreflight;
app.runPreflightCli = runPreflightCli;
app.createRunnerShutdownHandler = createRunnerShutdownHandler;
app.startRunnerServer = startRunnerServer;

module.exports = app;
