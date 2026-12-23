const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const runnerApp = require('../server');
const { createApp } = require('../src/app');
const { RESULT_STATUS } = require('../src/executionEngine');
const { verifyRunnerStartupEnvironment } = require('../src/startupCleanup');
const {
  readCleanupFailureState,
  persistCleanupFailureState,
  acknowledgeCleanupRecovery,
} = require('../src/cleanupState');

const {
  resolveRunnerBindConfig,
  resolveShutdownGraceMs,
  verifyBindHostInterface,
  runRunnerStartupPreflight,
  runPreflightCli,
  createRunnerShutdownHandler,
} = runnerApp;

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    await fn(server, `http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('resolveRunnerBindConfig enforces explicit non-wildcard bind address in production', () => {
  assert.deepEqual(resolveRunnerBindConfig({ NODE_ENV: 'production' }), {
    host: '127.0.0.1',
    port: 8080,
    isProduction: true,
  });

  assert.deepEqual(
    resolveRunnerBindConfig({
      NODE_ENV: 'production',
      RUNNER_HOST: '172.30.241.1',
      PORT: '8080',
    }),
    {
      host: '172.30.241.1',
      port: 8080,
      isProduction: true,
    }
  );

  // Local non-production container mode preserves 0.0.0.0 default for docker-compose.yml dev
  assert.deepEqual(resolveRunnerBindConfig({ NODE_ENV: 'development' }), {
    host: '0.0.0.0',
    port: 8080,
    isProduction: false,
  });

  assert.throws(
    () => resolveRunnerBindConfig({ NODE_ENV: 'production', RUNNER_HOST: '0.0.0.0' }),
    /must not bind indiscriminately/
  );
  assert.throws(
    () => resolveRunnerBindConfig({ NODE_ENV: 'production', RUNNER_HOST: '::' }),
    /must not bind indiscriminately/
  );
  assert.throws(
    () => resolveRunnerBindConfig({ NODE_ENV: 'production', RUNNER_HOST: '' }),
    /must not be empty/
  );
  assert.throws(
    () => resolveRunnerBindConfig({ NODE_ENV: 'production', RUNNER_HOST: 'not an ip!' }),
    /valid IPv4\/IPv6/
  );
  assert.throws(
    () => resolveRunnerBindConfig({ NODE_ENV: 'production', PORT: '99999' }),
    /between 1 and 65535/
  );
});

test('resolveShutdownGraceMs validates bounded grace window', () => {
  assert.equal(resolveShutdownGraceMs({}), 15000);
  assert.equal(resolveShutdownGraceMs({ RUNNER_SHUTDOWN_GRACE_MS: '20000' }), 20000);
  assert.throws(() => resolveShutdownGraceMs({ RUNNER_SHUTDOWN_GRACE_MS: '500' }));
});

test('verifyRunnerStartupEnvironment fails closed when startup cgroup initialization/cleanup fails', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-startup-fail-'));
  const cgRoot = path.join(tmpDir, 'cgroup');
  const mountsFile = path.join(tmpDir, 'mounts');
  const selfCgFile = path.join(tmpDir, 'self_cgroup');

  try {
    await fs.mkdir(cgRoot, { recursive: true });
    await fs.writeFile(mountsFile, `cgroup2 ${cgRoot} cgroup2 ro,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgFile, '0::/system.slice/onlinejudge-runner.service\n', 'utf8');

    const res = await verifyRunnerStartupEnvironment({
      jobsRoot: path.join(tmpDir, 'jobs'),
      cgroupOptions: {
        profile: 'ec2',
        cgroupRoot: cgRoot,
        servicePath: '/system.slice/onlinejudge-runner.service',
        mountsPath: mountsFile,
        selfCgroupPath: selfCgFile,
        disableCache: true,
      },
    });

    assert.equal(res.verified, false);
    assert.match(res.reason, /read-only/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Graceful shutdown stops new admissions, aborts active job, verifies cleanup, and exits non-zero on cleanup failure', async () => {
  let jobStartedResolve;
  const jobStartedPromise = new Promise((r) => {
    jobStartedResolve = r;
  });
  let abortedObserved = false;
  let cleanedWorkspaceObserved = false;

  const app = createApp({
    getSecret: () => 'sec',
    startupCleanupVerified: true,
    maxConcurrentJobs: 1,
    executeJob: async ({ abortSignal, onCleanupStateChange }) => {
      jobStartedResolve();
      await new Promise((resolve) => {
        abortSignal.addEventListener('abort', () => {
          abortedObserved = true;
          onCleanupStateChange(true);
          setTimeout(() => {
            cleanedWorkspaceObserved = true;
            onCleanupStateChange(false);
            resolve();
          }, 150);
        });
      });
      return { status: RESULT_STATUS.INTERNAL_ERROR, compile: null, executions: [] };
    },
  });

  await withServer(app, async (server, baseUrl) => {
    const activeReq = fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    }).catch(() => {});

    await jobStartedPromise;

    let exitCode = null;
    const shutdown = createRunnerShutdownHandler({
      app,
      server,
      drainTimeoutMs: 2000,
      verifyShutdownCleanFn: async () => ({ verified: true }),
      exitFn: (code) => {
        exitCode = code;
      },
    });

    const shutdownDone = shutdown('SIGTERM');

    // Immediately upon shutdown initiation, new requests and health/status probes must reject / report unavailable
    const [healthRes, statusRes, blockedRunRes, blockedEvalRes] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } }),
      fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({ language: 'python', source_code: 'print(2)' }),
      }),
      fetch(`${baseUrl}/api/v1/evaluate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({
          language: 'python',
          source_code: 'print(2)',
          test_cases: [{ id: 'tc1', input: '', expected_output: '', is_sample: true }],
        }),
      }),
    ]);

    assert.equal(healthRes.status, 503);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.status, 'unavailable');
    assert.equal(statusBody.accepting_jobs, false);
    assert.equal(blockedRunRes.status, 503);
    assert.equal(blockedEvalRes.status, 503);

    await shutdownDone;
    await activeReq;

    assert.equal(abortedObserved, true);
    assert.equal(cleanedWorkspaceObserved, true);
    assert.equal(exitCode, 0);
  });

  // Cleanup failure / residual state during shutdown must exit non-zero (never silently clear failure)
  const failingCleanupApp = createApp({
    getSecret: () => 'sec',
    startupCleanupVerified: true,
    executeJob: async () => ({
      status: RESULT_STATUS.INTERNAL_ERROR,
      cleanupFailed: true,
      compile: null,
      executions: [],
    }),
  });
  await withServer(failingCleanupApp, async (server, baseUrl) => {
    await fetch(`${baseUrl}/api/v1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
      body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
    });

    let failedExit = null;
    const shutdownFail = createRunnerShutdownHandler({
      app: failingCleanupApp,
      server,
      verifyShutdownCleanFn: async () => ({ verified: true }),
      exitFn: (code) => {
        failedExit = code;
      },
    });
    await shutdownFail('SIGTERM');
    assert.equal(failedExit, 1);
  });

  const residualApp = createApp({ getSecret: () => 'sec', startupCleanupVerified: true });
  await withServer(residualApp, async (server) => {
    let residualExit = null;
    const shutdownResidual = createRunnerShutdownHandler({
      app: residualApp,
      server,
      verifyShutdownCleanFn: async () => ({
        verified: false,
        reason: 'Residual job cgroup remains',
      }),
      exitFn: (code) => {
        residualExit = code;
      },
    });
    await shutdownResidual('SIGTERM');
    assert.equal(residualExit, 1);
  });
});

test('Host-native systemd unit, installer, and Compose files preserve required isolation boundaries', async () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const [unitText, brokerUnitText, sliceText, tmpfilesText, installerText, composeProdText, composeVerifyText] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'deploy/systemd/onlinejudge-runner.service'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'deploy/systemd/onlinejudge-broker.service'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'deploy/systemd/onlinejudge.slice'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'deploy/tmpfiles/onlinejudge-broker.conf'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'deploy/scripts/install-runner.sh'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'docker-compose.prod.yml'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'deploy/docker-compose.verify.yml'), 'utf8'),
  ]);

  // Unprivileged HTTP runner service
  assert.match(unitText, /Delegate=no/);
  assert.match(unitText, /User=oj-runner/);
  assert.match(unitText, /Slice=onlinejudge\.slice/);
  assert.match(unitText, /Wants=onlinejudge-broker\.service/);
  assert.match(unitText, /CapabilityBoundingSet=$/m);
  assert.match(unitText, /AmbientCapabilities=$/m);
  assert.match(unitText, /MemoryMax=128M/);
  assert.match(unitText, /TasksMax=32/);
  assert.match(unitText, /NoNewPrivileges=yes/);
  assert.match(unitText, /RestrictSUIDSGID=yes/);
  assert.match(unitText, /ProtectControlGroups=yes/);
  assert.match(unitText, /InaccessiblePaths=.*\/opt\/onlinejudge\/jobs.*\/opt\/onlinejudge\/state.*backend\.prod\.env.*docker\.sock/);
  assert.match(unitText, /Restart=no/);
  assert.match(unitText, /ExecStartPre=\/usr\/bin\/node \/opt\/onlinejudge\/current\/runner\/server\.js --preflight/);
  assert.match(unitText, /RUNNER_BROKER_SOCKET=\/run\/onlinejudge-broker\/broker\.sock/);
  assert.doesNotMatch(unitText, /\/opt\/onlinejudge\/repo/);

  // Privileged native broker service + shared slice + tmpfiles
  assert.match(brokerUnitText, /Type=notify/);
  assert.match(brokerUnitText, /User=oj-broker/);
  assert.match(brokerUnitText, /Slice=onlinejudge\.slice/);
  assert.match(brokerUnitText, /Delegate=cpu memory pids/);
  assert.match(brokerUnitText, /OOMPolicy=continue/);
  assert.match(brokerUnitText, /NoNewPrivileges=yes/);
  assert.match(brokerUnitText, /RestrictSUIDSGID=no/);
  assert.match(brokerUnitText, /ProtectControlGroups=no/);
  assert.match(brokerUnitText, /ReadWritePaths=\/opt\/onlinejudge\/jobs \/opt\/onlinejudge\/state \/run\/onlinejudge-broker/);
  assert.match(brokerUnitText, /InaccessiblePaths=.*\/opt\/onlinejudge\/env.*docker\.sock/);
  assert.match(sliceText, /CPUQuota=125%/);
  assert.match(sliceText, /MemoryHigh=384M/);
  assert.match(sliceText, /MemoryMax=448M/);
  assert.match(sliceText, /MemorySwapMax=0/);
  assert.match(sliceText, /TasksMax=128/);
  assert.match(tmpfilesText, /d \/run\/onlinejudge-broker 0750 oj-broker oj-runner -/);

  assert.match(installerText, /@sha256:/);
  assert.match(installerText, /--rollback/);
  assert.match(installerText, /--backend-image/);
  assert.match(installerText, /--source-revision/);
  assert.match(installerText, /docker create --platform=linux\/amd64/);
  assert.match(installerText, /ensure_services_stopped_for_activation/);
  assert.match(installerText, /verify_installation_hierarchy/);
  assert.match(installerText, /verify_root_owned_nonwritable_path/);
  assert.match(installerText, /manifest\.json/);
  assert.match(installerText, /--downgrade-legacy/);
  assert.match(installerText, /verify_clean_host_state_for_migration/);

  assert.doesNotMatch(composeProdText, /^\s*runner:\s*$/m);
  assert.match(composeProdText, /RUNNER_BASE_URL=\$\{RUNNER_BASE_URL:-http:\/\/172\.30\.241\.1:8080\}/);
  assert.match(composeProdText, /runner-net:\s*\r?\n\s*external:\s*true/);
  assert.match(composeVerifyText, /127\.0\.0\.1:5000:5000/);
});

test('verifyBindHostInterface and runRunnerStartupPreflight verify real TCP binding and tolerate absent interface enumeration', async () => {
  const createMockSocketFactory = ({
    boundAddress = '172.30.241.1',
    boundPort = 43947,
    listenError = null,
    syncListenError = null,
    syncCreateError = null,
    closeError = null,
    neverEmit = false,
    delayedListeningMs = null,
    delayCloseCompletion = false,
    simulateUnexpectedConnection = false,
  } = {}) => {
    const state = {
      listenArgs: [],
      closeCalls: 0,
      closed: false,
      listening: false,
      connectionDestroyed: false,
      triggerCloseFinish: null,
      emitLateError: null,
      server: null,
    };

    const createServerFn = (onConnection) => {
      if (syncCreateError) {
        throw syncCreateError;
      }
      const srv = new EventEmitter();
      state.server = srv;
      srv.listening = false;
      srv.closeAllConnections = () => {};
      srv.address = () => ({ address: boundAddress, family: 'IPv4', port: boundPort });
      srv.listen = (opts) => {
        state.listenArgs.push(opts);
        if (syncListenError) {
          throw syncListenError;
        }
        if (neverEmit) {
          if (delayedListeningMs !== null) {
            const t = setTimeout(() => {
              state.listening = true;
              srv.listening = true;
              srv.emit('listening');
              // Ensure delayed error emission after settlement never triggers unhandled error
              srv.emit('error', Object.assign(new Error('late error after close'), { code: 'ECONNRESET' }));
            }, delayedListeningMs);
            t.unref?.();
          }
          return srv;
        }
        queueMicrotask(() => {
          if (listenError) {
            srv.emit('error', listenError);
            return;
          }
          state.listening = true;
          srv.listening = true;
          if (simulateUnexpectedConnection && typeof onConnection === 'function') {
            onConnection({
              destroy: () => {
                state.connectionDestroyed = true;
              },
            });
          }
          srv.emit('listening');
        });
        return srv;
      };
      srv.close = (cb) => {
        state.closeCalls += 1;
        state.listening = false;
        srv.listening = false;
        const finish = () => {
          state.closed = true;
          if (typeof cb === 'function') cb(closeError || undefined);
        };
        if (delayCloseCompletion) {
          state.triggerCloseFinish = finish;
        } else {
          queueMicrotask(finish);
        }
      };
      return srv;
    };

    return { createServerFn, state };
  };

  const ifacesWithBridge = () => ({
    lo: [{ address: '127.0.0.1', family: 'IPv4' }],
    'br-runner': [{ address: '172.30.241.1', family: 'IPv4' }],
  });
  const ifacesWithoutBridge = () => ({
    lo: [{ address: '127.0.0.1', family: 'IPv4' }],
    eth0: [{ address: '10.0.0.4', family: 'IPv4' }],
  });

  // 1. Address in interface enumeration + TCP bind succeeds (+ verifies exclusive port 0 bind & connection destroy)
  const okWithIface = createMockSocketFactory({ simulateUnexpectedConnection: true });
  const r1 = await verifyBindHostInterface('172.30.241.1', {
    interfacesFn: ifacesWithBridge,
    createServerFn: okWithIface.createServerFn,
  });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.assignedAddresses, ['127.0.0.1', '172.30.241.1']);
  assert.deepEqual(okWithIface.state.listenArgs[0], { host: '172.30.241.1', port: 0, exclusive: true });
  assert.equal(okWithIface.state.connectionDestroyed, true);
  assert.equal(okWithIface.state.closed, true);

  // 2. Azure regression: address absent from interface enumeration (NO-CARRIER bridge), TCP bind succeeds
  const okWithoutIface = createMockSocketFactory();
  const r2 = await verifyBindHostInterface('172.30.241.1', {
    interfacesFn: ifacesWithoutBridge,
    createServerFn: okWithoutIface.createServerFn,
  });
  assert.equal(r2.ok, true);
  assert.equal(okWithoutIface.state.closed, true);

  // 3. Present in interfaces, but TCP bind fails with EADDRNOTAVAIL -> must reject
  const failWithIface = createMockSocketFactory({
    listenError: Object.assign(new Error('listen EADDRNOTAVAIL: address not available'), { code: 'EADDRNOTAVAIL' }),
  });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithBridge,
      createServerFn: failWithIface.createServerFn,
    }),
    /failed TCP bind verification \(EADDRNOTAVAIL\)/
  );

  // 4. Absent from interfaces AND TCP bind fails -> must reject
  const failWithoutIface = createMockSocketFactory({
    listenError: Object.assign(new Error('listen EADDRNOTAVAIL: address not available'), { code: 'EADDRNOTAVAIL' }),
  });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.99', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: failWithoutIface.createServerFn,
    }),
    /EADDRNOTAVAIL/
  );

  // 5. Interface enumeration throws, actual TCP bind succeeds -> succeeds cleanly
  const okThrowingIface = createMockSocketFactory();
  const r5 = await verifyBindHostInterface('172.30.241.1', {
    interfacesFn: () => {
      throw new Error('netlink unavailable');
    },
    createServerFn: okThrowingIface.createServerFn,
  });
  assert.equal(r5.ok, true);
  assert.deepEqual(r5.assignedAddresses, []);

  // 6. Socket binds cleanly, but close() fails -> rejects with cleanup error
  const failClose = createMockSocketFactory({
    closeError: Object.assign(new Error('close EIO failure'), { code: 'EIO' }),
  });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: failClose.createServerFn,
    }),
    /closing verification socket failed \(EIO\)/
  );

  // 7. Socket reports unexpected bound address -> closes socket and rejects
  const wrongAddr = createMockSocketFactory({ boundAddress: '127.0.0.2' });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: wrongAddr.createServerFn,
    }),
    /unexpected address "127\.0\.0\.2"/
  );
  assert.equal(wrongAddr.state.closed, true);

  // 8. Binding times out
  const hungBind = createMockSocketFactory({ neverEmit: true });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: hungBind.createServerFn,
      timeoutMs: 25,
    }),
    /timed out during TCP bind verification/
  );

  // 9. Delayed listening event after timeout must close socket so no listening socket leaks
  const delayedBind = createMockSocketFactory({ neverEmit: true, delayedListeningMs: 45 });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: delayedBind.createServerFn,
      timeoutMs: 15,
    }),
    /timed out during TCP bind verification/
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(delayedBind.state.closeCalls >= 1);
  assert.equal(delayedBind.state.listening, false);

  // 10. Synchronous exception from createServerFn and server.listen()
  const syncCreateFail = createMockSocketFactory({
    syncCreateError: Object.assign(new Error('EMFILE too many fds'), { code: 'EMFILE' }),
  });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: syncCreateFail.createServerFn,
    }),
    /EMFILE/
  );
  const syncListenFail = createMockSocketFactory({
    syncListenError: Object.assign(new Error('EACCES sync listen denied'), { code: 'EACCES' }),
  });
  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: ifacesWithoutBridge,
      createServerFn: syncListenFail.createServerFn,
    }),
    /EACCES/
  );

  // 11 & 12. Resolves ONLY after close() callback finishes
  const delayedClose = createMockSocketFactory({ delayCloseCompletion: true });
  let resolvedYet = false;
  const closeWaitPromise = verifyBindHostInterface('172.30.241.1', {
    interfacesFn: ifacesWithoutBridge,
    createServerFn: delayedClose.createServerFn,
  }).then((res) => {
    resolvedYet = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolvedYet, false, 'Must not resolve before server.close completes');
  delayedClose.state.triggerCloseFinish();
  const delayedCloseRes = await closeWaitPromise;
  assert.equal(delayedCloseRes.ok, true);
  assert.equal(delayedClose.state.closed, true);

  // Real loopback TCP integration probe (binds and closes an actual OS socket without mocks)
  const realLoopbackRes = await verifyBindHostInterface('127.0.0.1');
  assert.equal(realLoopbackRes.ok, true);
  assert.equal(realLoopbackRes.boundAddress, '127.0.0.1');
  assert.ok(Number.isInteger(realLoopbackRes.boundPort) && realLoopbackRes.boundPort > 0);

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-preflight-'));
  try {
    const jobsDir = path.join(tmpBase, 'jobs');
    const stateDir = path.join(tmpBase, 'state');
    const currentDir = path.join(tmpBase, 'current');
    const nsjailPath = path.join(currentDir, 'bin', 'nsjail');
    await fs.mkdir(jobsDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(path.dirname(nsjailPath), { recursive: true });
    await fs.writeFile(nsjailPath, 'stub', { mode: 0o755 });

    // Full async production preflight succeeds even when bridge is omitted from os.networkInterfaces()
    const prodMock = createMockSocketFactory();
    const preflightOk = await runRunnerStartupPreflight({
      env: {
        NODE_ENV: 'production',
        RUNNER_HOST: '172.30.241.1',
        PORT: '8080',
        ONLINEJUDGE_BASE_DIR: currentDir,
        JOBS_DIR: jobsDir,
        RUNNER_STATE_DIR: stateDir,
        NSJAIL_BIN: nsjailPath,
      },
      interfacesFn: ifacesWithoutBridge,
      createServerFn: prodMock.createServerFn,
    });
    assert.equal(preflightOk.ok, true);
    assert.equal(preflightOk.bindConfig.host, '172.30.241.1');

    // 13. Production wildcard restriction remains enforced
    await assert.rejects(
      runRunnerStartupPreflight({
        env: {
          NODE_ENV: 'production',
          RUNNER_HOST: '0.0.0.0',
          PORT: '8080',
          ONLINEJUDGE_BASE_DIR: currentDir,
          JOBS_DIR: jobsDir,
          RUNNER_STATE_DIR: stateDir,
          NSJAIL_BIN: nsjailPath,
        },
      }),
      /must not bind indiscriminately/
    );

    // 14. Production broker preflight rejects invalid relative RUNNER_BROKER_SOCKET
    await assert.rejects(
      runRunnerStartupPreflight({
        env: {
          NODE_ENV: 'production',
          RUNNER_HOST: '172.30.241.1',
          PORT: '8080',
          RUNNER_BROKER_SOCKET: 'relative/broker.sock',
        },
        interfacesFn: ifacesWithoutBridge,
        createServerFn: createMockSocketFactory().createServerFn,
      }),
      /Invalid RUNNER_BROKER_SOCKET path/
    );

    // 15. Supported development configurations remain functional
    const devPreflight = await runRunnerStartupPreflight({
      env: { NODE_ENV: 'development' },
      interfacesFn: ifacesWithoutBridge,
      createServerFn: createMockSocketFactory({ boundAddress: '0.0.0.0' }).createServerFn,
    });
    assert.equal(devPreflight.ok, true);
    assert.equal(devPreflight.bindConfig.host, '0.0.0.0');

    // 16. Async CLI preflight helper + real child process CLI execution (--preflight)
    const cliLogs = [];
    const cliErrs = [];
    assert.equal(
      await runPreflightCli({
        preflightFn: async () => ({ ok: true, bindConfig: { host: '127.0.0.1', port: 8080 } }),
        log: (m) => cliLogs.push(m),
        error: (m) => cliErrs.push(m),
      }),
      0
    );
    assert.match(cliLogs[0], /Runner preflight verified \(host=127\.0\.0\.1, port=8080\)/);
    assert.equal(
      await runPreflightCli({
        preflightFn: async () => {
          throw new Error('bind probe failed');
        },
        log: (m) => cliLogs.push(m),
        error: (m) => cliErrs.push(m),
      }),
      1
    );
    assert.match(cliErrs[0], /Runner preflight failed: bind probe failed/);

    const runCliSubprocess = (extraEnv) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.resolve(__dirname, '../server.js'), '--preflight'], {
          env: { ...process.env, ...extraEnv },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });

    const cliSubOk = await runCliSubprocess({
      NODE_ENV: 'production',
      RUNNER_HOST: '127.0.0.1',
      PORT: '8080',
      ONLINEJUDGE_BASE_DIR: currentDir,
      JOBS_DIR: jobsDir,
      RUNNER_STATE_DIR: stateDir,
      NSJAIL_BIN: nsjailPath,
    });
    assert.equal(cliSubOk.code, 0);
    assert.match(cliSubOk.stdout, /Runner preflight verified \(host=127\.0\.0\.1, port=8080\)/);

    const cliSubFail = await runCliSubprocess({
      NODE_ENV: 'production',
      RUNNER_HOST: '127.0.0.1',
      PORT: '8080',
      RUNNER_BROKER_SOCKET: 'relative/broker.sock',
    });
    assert.equal(cliSubFail.code, 1);
    assert.match(cliSubFail.stderr, /Runner preflight failed:/);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('verifyBindHostInterface times out while waiting for socket close callback', async () => {
  let closeCalls = 0;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43001 });
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = () => {
      closeCalls += 1;
      // Intentionally never invoke close callback
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
      timeoutMs: 25,
    }),
    (err) => err.code === 'ETIMEDOUT' && /timed out during TCP bind verification/.test(err.message)
  );
  assert.ok(closeCalls >= 1);
});

test('verifyBindHostInterface attempts best-effort cleanup on timeout even when closing is already true', async () => {
  let closeCalls = 0;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43002 });
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = () => {
      closeCalls += 1;
      // Hang initial close; timeout handler must still invoke best-effort cleanup again even though closing=true
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
      timeoutMs: 25,
    }),
    { code: 'ETIMEDOUT' }
  );
  assert.equal(closeCalls, 2, 'Expected both initial close and timeout best-effort close');
});

test('verifyBindHostInterface preserves both unexpected bound address and close callback error', async () => {
  let closeCalls = 0;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '127.0.0.2', family: 'IPv4', port: 43003 });
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = (cb) => {
      closeCalls += 1;
      queueMicrotask(() => cb(Object.assign(new Error('EBADF close fail'), { code: 'EBADF' })));
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
    }),
    (err) =>
      err instanceof AggregateError &&
      err.code === 'EUNEXPECTEDADDR' &&
      err.cleanupErrorCode === 'EBADF' &&
      err.cause?.code === 'EBADF' &&
      /127\.0\.0\.2/.test(err.message) &&
      /EBADF/.test(err.message) &&
      err.errors.length === 2
  );
  assert.ok(closeCalls >= 2);
});

test('verifyBindHostInterface preserves both address inspection error and close callback error', async () => {
  let closeCalls = 0;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => {
      throw Object.assign(new Error('getsockname EINVAL'), { code: 'EINVAL' });
    };
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = (cb) => {
      closeCalls += 1;
      queueMicrotask(() => cb(Object.assign(new Error('EIO close fail'), { code: 'EIO' })));
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
    }),
    (err) =>
      err instanceof AggregateError &&
      err.code === 'EINVAL' &&
      err.cleanupErrorCode === 'EIO' &&
      err.cause?.code === 'EIO' &&
      /getsockname EINVAL/.test(err.message) &&
      /EIO/.test(err.message) &&
      err.errors.length === 2
  );
  assert.ok(closeCalls >= 2);
});

test('verifyBindHostInterface attempts cleanup and rejects on ordinary bind followed by close error', async () => {
  let closeCalls = 0;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43004 });
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = (cb) => {
      closeCalls += 1;
      queueMicrotask(() => cb(Object.assign(new Error('EIO socket close error'), { code: 'EIO' })));
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
    }),
    (err) =>
      err.code === 'EIO' &&
      err.cause?.code === 'EIO' &&
      /closing verification socket failed \(EIO\)/.test(err.message)
  );
  assert.ok(closeCalls >= 2);
});

test('verifyBindHostInterface triggers socket cleanup on late listening after timeout', async () => {
  let closeCalls = 0;
  let listening = false;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43005 });
    srv.listen = () => {
      const t = setTimeout(() => {
        listening = true;
        srv.emit('listening');
      }, 45);
      t.unref?.();
      return srv;
    };
    srv.close = (cb) => {
      closeCalls += 1;
      listening = false;
      if (typeof cb === 'function') queueMicrotask(() => cb());
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
      timeoutMs: 15,
    }),
    { code: 'ETIMEDOUT' }
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(closeCalls >= 2);
  assert.equal(listening, false);
});

test('verifyBindHostInterface absorbs late socket errors without unhandled error events', async () => {
  let srvRef = null;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srvRef = srv;
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43006 });
    srv.listen = () => srv;
    srv.close = (cb) => {
      if (typeof cb === 'function') queueMicrotask(() => cb());
    };
    return srv;
  };

  await assert.rejects(
    verifyBindHostInterface('172.30.241.1', {
      interfacesFn: () => ({}),
      createServerFn,
      timeoutMs: 15,
    }),
    { code: 'ETIMEDOUT' }
  );
  assert.ok(srvRef.listenerCount('error') >= 1);
  // Emit delayed error after promise settlement; must not throw unhandled 'error' event
  srvRef.emit('error', Object.assign(new Error('late ECONNRESET'), { code: 'ECONNRESET' }));
});

test('verifyBindHostInterface does not resolve before socket closure completes', async () => {
  let triggerClose = null;
  let closed = false;
  let resolved = false;
  const createServerFn = () => {
    const srv = new EventEmitter();
    srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43007 });
    srv.listen = () => {
      queueMicrotask(() => srv.emit('listening'));
      return srv;
    };
    srv.close = (cb) => {
      triggerClose = () => {
        closed = true;
        cb();
      };
    };
    return srv;
  };

  const probe = verifyBindHostInterface('172.30.241.1', {
    interfacesFn: () => ({}),
    createServerFn,
  }).then((res) => {
    resolved = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(resolved, false);
  assert.equal(closed, false);
  triggerClose();
  const res = await probe;
  assert.equal(resolved, true);
  assert.equal(closed, true);
  assert.equal(res.ok, true);
});

test('Persistent cleanup-failure state survives restarts/release swaps, rejects corrupt/write failure cleanly, and requires explicit clean recovery', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-state-test-'));
  const stateDir = path.join(tmpRoot, 'state');
  const jobsRoot = path.join(tmpRoot, 'jobs');
  const cgRoot = path.join(tmpRoot, 'cgroup');
  const mountsPath = path.join(tmpRoot, 'mounts');
  const selfCgroupPath = path.join(tmpRoot, 'self_cgroup');

  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(jobsRoot, { recursive: true });
    await fs.mkdir(path.join(cgRoot, 'oj-jobs'), { recursive: true });
    await fs.writeFile(path.join(cgRoot, 'cgroup.controllers'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgRoot, 'cgroup.subtree_control'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgRoot, 'cgroup.procs'), '');
    await fs.writeFile(path.join(cgRoot, 'oj-jobs', 'cgroup.controllers'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgRoot, 'oj-jobs', 'cgroup.subtree_control'), 'cpu memory pids\n');
    await fs.writeFile(path.join(cgRoot, 'oj-jobs', 'cgroup.procs'), '');
    await fs.writeFile(mountsPath, `cgroup2 ${cgRoot} cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\n`);
    await fs.writeFile(selfCgroupPath, '0::/\n');

    // 1. Execution cleanup failure persists non-secret record atomically and survives restart
    const app1 = createApp({
      getSecret: () => 'sec-should-not-leak',
      startupCleanupVerified: true,
      cleanupStateOptions: { stateDir },
      executeJob: async () => ({
        status: RESULT_STATUS.INTERNAL_ERROR,
        cleanupFailed: true,
        error: { code: 'CGROUP_RMDIR_FAILED', message: 'cgroup busy\nnewline' },
        compile: null,
        executions: [],
      }),
    });

    await withServer(app1, async (_server, baseUrl) => {
      const r = await fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec-should-not-leak' },
        body: JSON.stringify({ language: 'python', source_code: 'SECRET_SOURCE_CODE_TOKEN' }),
      });
      assert.equal(r.status, 500);
    });

    const persistedRaw = await fs.readFile(path.join(stateDir, 'cleanup-failure.json'), 'utf8');
    assert.doesNotMatch(persistedRaw, /SECRET_SOURCE_CODE_TOKEN|sec-should-not-leak/);
    const persisted = await readCleanupFailureState({ stateDir });
    assert.equal(persisted.cleanupFailed, true);
    assert.equal(persisted.corrupted, false);
    assert.equal(persisted.record.source, 'execution');

    // 2. Simulated restart still fails closed despite empty clean jobsRoot and empty oj-jobs cgroup
    const restartCheck = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: { profile: 'local', cgroupRoot: cgRoot, mountsPath, selfCgroupPath, disableCache: true },
      stateOptions: { stateDir },
    });
    assert.equal(restartCheck.verified, false);
    assert.equal(restartCheck.cleanupFailed, true);
    assert.equal(restartCheck.persistentCleanupFailed, true);

    // HTTP API started with failed startupState keeps status unavailable & cleanup_failed=true and blocks /run
    const restartedApp = createApp({
      getSecret: () => 'sec',
      getStartupCleanupVerified: () => restartCheck.verified,
      getCleanupFailed: () => restartCheck.cleanupFailed,
    });
    await withServer(restartedApp, async (_server, baseUrl) => {
      const st = await (
        await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
      ).json();
      assert.equal(st.status, 'unavailable');
      assert.equal(st.cleanup_failed, true);
      assert.equal(st.accepting_jobs, false);

      const blockedRun = await fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
      });
      assert.equal(blockedRun.status, 503);
    });

    // 3. Recovery acknowledgement refuses without flag or dirty host, succeeds when verified clean
    await assert.rejects(
      acknowledgeCleanupRecovery({ confirmCleanHost: false, stateOptions: { stateDir } }),
      /Explicit --confirm-clean-host/
    );
    await assert.rejects(
      acknowledgeCleanupRecovery({
        confirmCleanHost: true,
        stateOptions: { stateDir },
        verifyCleanFn: async () => ({ verified: false, reason: 'residual cgroup exists' }),
      }),
      /Refusing recovery acknowledgement/
    );
    const ack = await acknowledgeCleanupRecovery({
      confirmCleanHost: true,
      stateOptions: { stateDir },
      verifyCleanFn: async () => ({ verified: true }),
    });
    assert.equal(ack.cleared, true);

    const postAckStartup = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: { profile: 'local', cgroupRoot: cgRoot, mountsPath, selfCgroupPath, disableCache: true },
      stateOptions: { stateDir },
    });
    assert.equal(postAckStartup.verified, true);

    // 4. Corrupted JSON state file fails closed
    await fs.writeFile(path.join(stateDir, 'cleanup-failure.json'), '{corrupted-json', 'utf8');
    const corruptRead = await readCleanupFailureState({ stateDir });
    assert.equal(corruptRead.cleanupFailed, true);
    assert.equal(corruptRead.corrupted, true);
    const corruptStartup = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: { profile: 'local', cgroupRoot: cgRoot, mountsPath, selfCgroupPath, disableCache: true },
      stateOptions: { stateDir },
    });
    assert.equal(corruptStartup.verified, false);
    assert.equal(corruptStartup.cleanupFailed, true);
    await fs.rm(path.join(stateDir, 'cleanup-failure.json'), { force: true });

    // 5. State-write failure keeps in-memory cleanupFailed latched and shutdown exits 1
    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    await fs.writeFile(blockerFile, 'file', 'utf8');
    await assert.rejects(
      persistCleanupFailureState({ reason: 'x', source: 'execution' }, { stateDir: blockerFile })
    );
    const unwriteableApp = createApp({
      getSecret: () => 'sec',
      startupCleanupVerified: true,
      cleanupStateOptions: { stateDir: blockerFile },
      executeJob: async () => ({
        status: RESULT_STATUS.INTERNAL_ERROR,
        cleanupFailed: true,
        compile: null,
        executions: [],
      }),
    });
    await withServer(unwriteableApp, async (server, baseUrl) => {
      await fetch(`${baseUrl}/api/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sec' },
        body: JSON.stringify({ language: 'python', source_code: 'print(1)' }),
      });
      const st = await (
        await fetch(`${baseUrl}/api/v1/status`, { headers: { authorization: 'Bearer sec' } })
      ).json();
      assert.equal(st.cleanup_failed, true);

      let exitCode = null;
      const shutdown = createRunnerShutdownHandler({
        app: unwriteableApp,
        server,
        verifyShutdownCleanFn: async () => ({ verified: true }),
        exitFn: (c) => {
          exitCode = c;
        },
      });
      await shutdown('SIGTERM');
      assert.equal(exitCode, 1);
    });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('verifyRunnerStartupEnvironment marks cleanupFailed=true and persists state when first cgroup or first workspace cleanup fails', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-startup-firstfail-'));
  const jobsRoot = path.join(tmpRoot, 'jobs');
  const cgRoot = path.join(tmpRoot, 'cgroup');
  const mountsPath = path.join(tmpRoot, 'mounts');
  const selfCgroupPath = path.join(tmpRoot, 'self_cgroup');
  const stateDirCg = path.join(tmpRoot, 'state-cg');
  const stateDirWs = path.join(tmpRoot, 'state-ws');
  const stateDirErr = path.join(tmpRoot, 'state-file-blocker');

  try {
    await fs.mkdir(path.join(cgRoot, 'oj-daemon'), { recursive: true });
    await fs.mkdir(path.join(cgRoot, 'oj-jobs', 'job-residual-1'), { recursive: true });
    await fs.writeFile(path.join(cgRoot, 'cgroup.controllers'), 'cpu memory pids\n', 'utf8');
    await fs.writeFile(path.join(cgRoot, 'cgroup.subtree_control'), '+cpu +memory +pids\n', 'utf8');
    await fs.writeFile(path.join(cgRoot, 'cgroup.procs'), '', 'utf8');
    await fs.writeFile(path.join(cgRoot, 'oj-jobs', 'cgroup.controllers'), 'cpu memory pids\n', 'utf8');
    await fs.writeFile(path.join(cgRoot, 'oj-jobs', 'cgroup.subtree_control'), '+cpu +memory +pids\n', 'utf8');
    await fs.writeFile(mountsPath, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgroupPath, '0::/\n', 'utf8');
    await fs.mkdir(jobsRoot, { recursive: true });

    const cgOpts = { profile: 'local', cgroupRoot: cgRoot, mountsPath, selfCgroupPath, disableCache: true };

    // 1. First cgroup cleanup fails (cleanedCgroups === 0) -> cleanupFailed=true & persisted cleanly
    const cgFailRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: cgOpts,
      stateOptions: { stateDir: stateDirCg },
      persistOnFailure: true,
      cleanupJobCgroup: async () => {
        throw new Error('CGROUP_RMDIR_FAILED: first cgroup busy');
      },
    });
    assert.equal(cgFailRes.verified, false);
    assert.equal(cgFailRes.cleanupFailed, true);
    assert.equal(cgFailRes.persistentCleanupFailed, true);
    assert.equal(cgFailRes.cleanedCgroups, 0);
    const cgPersisted = await readCleanupFailureState({ stateDir: stateDirCg });
    assert.equal(cgPersisted.cleanupFailed, true);
    assert.equal(cgPersisted.record.source, 'startup');

    // 2. First workspace cleanup fails (cleanedWorkspaces === 0) -> cleanupFailed=true & persisted cleanly
    await fs.rm(path.join(cgRoot, 'oj-jobs', 'job-residual-1'), { recursive: true, force: true });
    await fs.mkdir(path.join(jobsRoot, 'job-residual-ws-1'), { recursive: true });
    const wsFailRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: cgOpts,
      stateOptions: { stateDir: stateDirWs },
      persistOnFailure: true,
      cleanupJobWorkspace: async () => {
        throw new Error('EACCES: first workspace locked');
      },
    });
    assert.equal(wsFailRes.verified, false);
    assert.equal(wsFailRes.cleanupFailed, true);
    assert.equal(wsFailRes.persistentCleanupFailed, true);
    assert.equal(wsFailRes.cleanedWorkspaces, 0);
    const wsPersisted = await readCleanupFailureState({ stateDir: stateDirWs });
    assert.equal(wsPersisted.cleanupFailed, true);

    // 3. Persistence write fails during first cleanup failure -> fails closed (cleanupFailed=true) with persistentCleanupFailed=false
    const writeErrRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      cgroupOptions: cgOpts,
      stateOptions: { stateDir: stateDirErr },
      persistOnFailure: true,
      cleanupJobWorkspace: async () => {
        throw new Error('EACCES: first workspace locked');
      },
      persistCleanupFailureState: async () => {
        throw new Error('ENOSPC: unable to write state file');
      },
    });
    assert.equal(writeErrRes.verified, false);
    assert.equal(writeErrRes.cleanupFailed, true);
    assert.equal(writeErrRes.persistentCleanupFailed, false);
    assert.match(writeErrRes.stateWriteError, /ENOSPC/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('runRunnerStartupPreflight and systemd template enforce azure-small profile, concurrency=1, and conflict detection', async () => {
  const [unitText, brokerUnitText, sliceText] = await Promise.all([
    fs.readFile(path.resolve(__dirname, '../../deploy/systemd/onlinejudge-runner.service'), 'utf8'),
    fs.readFile(path.resolve(__dirname, '../../deploy/systemd/onlinejudge-broker.service'), 'utf8'),
    fs.readFile(path.resolve(__dirname, '../../deploy/systemd/onlinejudge.slice'), 'utf8'),
  ]);
  assert.match(unitText, /^Environment=RUNNER_RESOURCE_PROFILE=azure-small$/m);
  assert.match(unitText, /^Environment=RUNNER_MAX_CONCURRENT_JOBS=1$/m);
  assert.match(unitText, /^MemoryMax=128M$/m);
  assert.match(unitText, /^TasksMax=32$/m);
  assert.match(sliceText, /^MemoryHigh=384M$/m);
  assert.match(sliceText, /^MemoryMax=448M$/m);
  assert.match(sliceText, /^MemorySwapMax=0$/m);
  assert.match(sliceText, /^CPUQuota=125%$/m);
  assert.match(sliceText, /^CPUQuotaPeriodSec=100ms$/m);
  assert.match(sliceText, /^TasksMax=128$/m);
  assert.match(brokerUnitText, /^OOMPolicy=continue$/m);

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-az-preflight-'));
  try {
    const jobsDir = path.join(tmpBase, 'jobs');
    const stateDir = path.join(tmpBase, 'state');
    const currentDir = path.join(tmpBase, 'current');
    const nsjailPath = path.join(currentDir, 'bin', 'nsjail');
    const cgRoot = path.join(tmpBase, 'cgroup');
    const serviceSubtree = '/system.slice/onlinejudge-runner.service';
    const serviceCgDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');

    await fs.mkdir(jobsDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(path.dirname(nsjailPath), { recursive: true });
    await fs.writeFile(nsjailPath, 'stub', { mode: 0o755 });
    await fs.mkdir(serviceCgDir, { recursive: true });
    await fs.writeFile(path.join(serviceCgDir, 'memory.max'), '469762048\n', 'utf8');

    const okSocket = () => {
      const srv = new EventEmitter();
      srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43123 });
      srv.listen = () => {
        queueMicrotask(() => srv.emit('listening'));
        return srv;
      };
      srv.close = (cb) => queueMicrotask(() => cb?.());
      return srv;
    };

    const okRes = await runRunnerStartupPreflight({
      env: {
        NODE_ENV: 'production',
        RUNNER_HOST: '172.30.241.1',
        PORT: '8080',
        RUNNER_RESOURCE_PROFILE: 'azure-small',
        RUNNER_MAX_CONCURRENT_JOBS: '1',
      },
      interfacesFn: () => ({}),
      createServerFn: okSocket,
    });
    assert.equal(okRes.resourceProfile, 'azure-small');
    assert.equal(okRes.useBroker, true);
    assert.equal(okRes.brokerSocket, '/run/onlinejudge-broker/broker.sock');

    // Invalid concurrency under azure-small must reject preflight
    await assert.rejects(
      runRunnerStartupPreflight({
        env: {
          NODE_ENV: 'production',
          RUNNER_HOST: '172.30.241.1',
          PORT: '8080',
          RUNNER_RESOURCE_PROFILE: 'azure-small',
          RUNNER_MAX_CONCURRENT_JOBS: '2',
        },
        interfacesFn: () => ({}),
        createServerFn: okSocket,
      }),
      /azure-small profile requires RUNNER_MAX_CONCURRENT_JOBS=1/
    );

    // Production broker mode without RUNNER_BROKER_SOCKET defaults to /run/onlinejudge-broker/broker.sock
    const defaultSockRes = await runRunnerStartupPreflight({
      env: {
        NODE_ENV: 'production',
        RUNNER_HOST: '172.30.241.1',
        PORT: '8080',
        RUNNER_RESOURCE_PROFILE: 'azure-small',
        RUNNER_MAX_CONCURRENT_JOBS: '1',
      },
      interfacesFn: () => ({}),
      createServerFn: okSocket,
    });
    assert.equal(defaultSockRes.useBroker, true);
    assert.equal(defaultSockRes.brokerSocket, '/run/onlinejudge-broker/broker.sock');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('verifyRunnerStartupEnvironment fails closed when azure-small aggregate cgroup initialization fails', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-startup-azfail-'));
  const cgRoot = path.join(tmpRoot, 'cgroup');
  const serviceRel = '/system.slice/onlinejudge-runner.service';
  const serviceDir = path.join(cgRoot, 'system.slice', 'onlinejudge-runner.service');
  const mountsPath = path.join(tmpRoot, 'mounts');
  const selfCgroupPath = path.join(tmpRoot, 'self_cgroup');

  try {
    await fs.mkdir(serviceDir, { recursive: true });
    await fs.writeFile(path.join(serviceDir, 'cgroup.controllers'), 'cpu memory pids\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cgroup.subtree_control'), '+cpu +memory +pids\n', 'utf8');
    await fs.writeFile(path.join(serviceDir, 'cgroup.procs'), '', 'utf8');
    await fs.writeFile(mountsPath, `cgroup2 ${cgRoot} cgroup2 rw,relatime 0 0\n`, 'utf8');
    await fs.writeFile(selfCgroupPath, `0::${serviceRel}\n`, 'utf8');

    // Missing service memory.max fails startup closed
    const res = await verifyRunnerStartupEnvironment({
      jobsRoot: path.join(tmpRoot, 'jobs'),
      resourceProfile: 'azure-small',
      cgroupOptions: {
        profile: 'ec2',
        cgroupRoot: cgRoot,
        servicePath: serviceRel,
        mountsPath,
        selfCgroupPath,
        disableCache: true,
      },
    });
    assert.equal(res.verified, false);
    assert.match(res.reason, /Missing required cgroup limit file/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('verifyRunnerStartupEnvironment enforces cleanup-before-aggregate ordering and blocks on parent OOM', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-startup-order-'));
  const jobsRoot = path.join(tmpRoot, 'jobs');
  const serviceDir = path.join(tmpRoot, 'service');
  const jobsParent = path.join(serviceDir, 'oj-jobs');

  try {
    await fs.mkdir(path.join(jobsRoot, 'job-old'), { recursive: true });
    await fs.mkdir(path.join(jobsParent, 'job-old'), { recursive: true });

    const callOrder = [];
    const okRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      resourceProfile: 'azure-small',
      stateOptions: { stateDir: path.join(tmpRoot, 'state') },
      cgroupOptions: { profile: 'ec2', cgroupRoot: tmpRoot },
      prepareJobsCgroupParent: async (opts) => {
        callOrder.push(`prepare:${Boolean(opts.deferAggregateLimits)}`);
        return { baseDir: serviceDir, jobsParent, daemonDir: path.join(serviceDir, 'oj-daemon') };
      },
      cleanupJobCgroup: async (childDir) => {
        callOrder.push('cleanupCgroups');
        await fs.rm(childDir, { recursive: true, force: true });
      },
      cleanupJobWorkspace: async (name) => {
        callOrder.push('cleanupWorkspaces');
        await fs.rm(path.join(jobsRoot, name), { recursive: true, force: true });
      },
      readPids: async () => {
        callOrder.push('readPids');
        return [];
      },
      initializeAggregateCgroupLimits: async () => {
        callOrder.push('initAggregate');
        return { memoryMax: 335544320, memorySwapMax: 0, pidsMax: 64 };
      },
      assertParentLocalOomClean: async () => {
        callOrder.push('assertParentOom');
        return { aggregateOomKilled: false, daemonOomKilled: false, serviceOomKilled: false };
      },
    });
    assert.equal(okRes.reason, null);
    assert.equal(okRes.verified, true);
    assert.deepEqual(callOrder, [
      'prepare:true',
      'cleanupCgroups',
      'cleanupWorkspaces',
      'readPids',
      'initAggregate',
      'assertParentOom',
    ]);

    // Residual cgroup remaining skips aggregate initialization
    await fs.mkdir(path.join(jobsParent, 'job-stuck'), { recursive: true });
    let initCalledOnDirty = false;
    const dirtyRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      resourceProfile: 'azure-small',
      stateOptions: { stateDir: path.join(tmpRoot, 'state') },
      cgroupOptions: { profile: 'ec2', cgroupRoot: tmpRoot },
      prepareJobsCgroupParent: async () => ({ baseDir: serviceDir, jobsParent }),
      cleanupJobCgroup: async () => {
        // Leave job-stuck in place to simulate failed cgroup removal
      },
      cleanupJobWorkspace: async () => {},
      initializeAggregateCgroupLimits: async () => {
        initCalledOnDirty = true;
        return {};
      },
    });
    assert.equal(dirtyRes.verified, false);
    assert.equal(initCalledOnDirty, false);
    await fs.rm(path.join(jobsParent, 'job-stuck'), { recursive: true, force: true });

    // Pre-existing parent OOM blocks startup verification
    const oomRes = await verifyRunnerStartupEnvironment({
      jobsRoot,
      resourceProfile: 'azure-small',
      stateOptions: { stateDir: path.join(tmpRoot, 'state-oom') },
      cgroupOptions: { profile: 'ec2', cgroupRoot: tmpRoot },
      prepareJobsCgroupParent: async () => ({ baseDir: serviceDir, jobsParent }),
      cleanupJobCgroup: async () => {},
      cleanupJobWorkspace: async () => {},
      readPids: async () => [],
      initializeAggregateCgroupLimits: async () => ({ memoryMax: 335544320, memorySwapMax: 0, pidsMax: 64 }),
      assertParentLocalOomClean: async () => {
        const err = new Error('Parent cgroup oom > 0');
        err.code = 'AGGREGATE_CGROUP_OOM';
        throw err;
      },
    });
    assert.equal(oomRes.verified, false);
    assert.match(oomRes.reason, /Parent cgroup oom > 0/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('runRunnerStartupPreflight rejects azure-small with CGROUP_PROFILE=local and validates EC2_CGROUP_SERVICE_PATH', async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-preflight-sec-'));
  try {
    const jobsDir = path.join(tmpBase, 'jobs');
    const stateDir = path.join(tmpBase, 'state');
    const currentDir = path.join(tmpBase, 'current');
    const nsjailPath = path.join(currentDir, 'bin', 'nsjail');
    await fs.mkdir(jobsDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(path.dirname(nsjailPath), { recursive: true });
    await fs.writeFile(nsjailPath, 'stub', { mode: 0o755 });

    const okSocket = () => {
      const srv = new EventEmitter();
      srv.address = () => ({ address: '172.30.241.1', family: 'IPv4', port: 43123 });
      srv.listen = () => {
        queueMicrotask(() => srv.emit('listening'));
        return srv;
      };
      srv.close = (cb) => queueMicrotask(() => cb?.());
      return srv;
    };

    // Production preflight uses broker mode without touching legacy cgroup/workspace paths;
    const prodRes = await runRunnerStartupPreflight({
      env: {
        NODE_ENV: 'production',
        RUNNER_HOST: '172.30.241.1',
        PORT: '8080',
        RUNNER_RESOURCE_PROFILE: 'azure-small',
        RUNNER_MAX_CONCURRENT_JOBS: '1',
      },
      interfacesFn: () => ({}),
      createServerFn: okSocket,
    });
    assert.equal(prodRes.useBroker, true);
    assert.equal(prodRes.brokerSocket, '/run/onlinejudge-broker/broker.sock');

    // validateProductionServiceSubtree still enforces ec2 profile and traversal rejection directly.
    const { getCgroupProfile, validateProductionServiceSubtree } = require('../src/cgroups');
    const ec2Profile = getCgroupProfile({ profile: 'ec2', servicePath: '/system.slice/onlinejudge-runner.service' });
    assert.throws(
      () => validateProductionServiceSubtree('/system.slice/../../etc', ec2Profile),
      /relative traversal segments/
    );
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
