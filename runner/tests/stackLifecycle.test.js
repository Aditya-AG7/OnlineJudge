const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseEnvFile,
  loadRunnerApiSecret,
  evaluateFreshRunnerStatus,
  waitForFreshRunner,
  evaluateBackendHealthPayload,
  waitForBackendHealth,
  isHostIpAssigned,
} = require('../../deploy/scripts/oj-stack-check');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYSTEMD_DIR = path.join(REPO_ROOT, 'deploy', 'systemd');

function readUnit(relPath) {
  return fs.readFileSync(path.join(SYSTEMD_DIR, relPath), 'utf8');
}

function makeFreshRunnerPayload(overrides = {}) {
  return {
    status: 'ok',
    runner_instance_id: 'test-instance-1',
    jobs_started: 0,
    startup_cleanup_verified: true,
    active_jobs: 0,
    cleanup_pending: false,
    cleanup_failed: false,
    accepting_jobs: true,
    broker_connected: true,
    broker_ready: true,
    broker_state: 'IDLE',
    recent_request_status: 'unknown',
    resource_profile: 'azure-small',
    ...overrides,
  };
}

test('Systemd units and drop-ins enforce declarative startup/shutdown ordering without nested systemctl', () => {
  const stackTarget = readUnit('onlinejudge-stack.target');
  const preflightUnit = readUnit('onlinejudge-preflight.service');
  const brokerDropin = readUnit(path.join('onlinejudge-broker.service.d', '10-onlinejudge-stack.conf'));
  const runnerDropin = readUnit(path.join('onlinejudge-runner.service.d', '10-onlinejudge-stack.conf'));
  const backendUnit = readUnit('onlinejudge-backend.service');
  const caddyUnit = readUnit('onlinejudge-caddy.service');

  assert.match(stackTarget, /WantedBy=multi-user\.target/);
  assert.match(
    stackTarget,
    /Requires=onlinejudge-preflight\.service onlinejudge-broker\.service onlinejudge-runner\.service onlinejudge-backend\.service onlinejudge-caddy\.service/
  );
  assert.match(
    stackTarget,
    /After=onlinejudge-preflight\.service onlinejudge-broker\.service onlinejudge-runner\.service onlinejudge-backend\.service onlinejudge-caddy\.service/
  );

  // 1. Preflight after docker + network-online
  assert.match(preflightUnit, /Requires=docker\.service/);
  assert.match(preflightUnit, /After=.*network-online\.target docker\.service/);
  assert.match(preflightUnit, /PartOf=onlinejudge-stack\.target/);

  // 2. Broker after preflight (drop-in preserves original unit)
  assert.match(brokerDropin, /Requires=onlinejudge-preflight\.service/);
  assert.match(brokerDropin, /After=onlinejudge-preflight\.service/);
  assert.match(brokerDropin, /PartOf=onlinejudge-stack\.target/);

  // 3. Runner after & bound to broker
  assert.match(runnerDropin, /Requires=onlinejudge-broker\.service onlinejudge-preflight\.service/);
  assert.match(runnerDropin, /After=onlinejudge-broker\.service onlinejudge-preflight\.service/);
  assert.match(runnerDropin, /BindsTo=onlinejudge-broker\.service/);
  assert.match(runnerDropin, /PartOf=onlinejudge-stack\.target/);

  // 4. Backend after & bound to runner, after docker, Type=notify, Restart=no
  assert.match(backendUnit, /Requires=docker\.service onlinejudge-runner\.service onlinejudge-preflight\.service/);
  assert.match(backendUnit, /After=docker\.service onlinejudge-runner\.service onlinejudge-preflight\.service/);
  assert.match(backendUnit, /BindsTo=onlinejudge-runner\.service/);
  assert.match(backendUnit, /PartOf=onlinejudge-stack\.target/);
  assert.match(backendUnit, /Type=notify/);
  assert.match(backendUnit, /Restart=no/);
  assert.match(backendUnit, /TimeoutStopSec=/);
  assert.match(backendUnit, /RuntimeDirectory=onlinejudge-backend/);
  assert.match(backendUnit, /ExecStopPost=.*backend-cleanup/);

  // 5. Caddy after & bound to backend (never starts before backend is healthy), after docker, Type=notify, Restart=no
  assert.match(caddyUnit, /Requires=docker\.service onlinejudge-backend\.service/);
  assert.match(caddyUnit, /After=docker\.service onlinejudge-backend\.service/);
  assert.match(caddyUnit, /BindsTo=onlinejudge-backend\.service/);
  assert.match(caddyUnit, /PartOf=onlinejudge-stack\.target/);
  assert.match(caddyUnit, /Type=notify/);
  assert.match(caddyUnit, /Restart=no/);
  assert.match(caddyUnit, /TimeoutStopSec=/);
  assert.match(caddyUnit, /RuntimeDirectory=onlinejudge-caddy/);
  assert.match(caddyUnit, /ExecStopPost=.*caddy-cleanup/);

  // Ensure no synchronous nested systemctl start/stop calls in stack control or installer
  const ctlScript = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'scripts', 'oj-stack-ctl.sh'), 'utf8');
  const installScript = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'scripts', 'install-stack.sh'), 'utf8');
  assert.doesNotMatch(ctlScript, /systemctl\s+(start|stop|restart)/);
  assert.doesNotMatch(installScript, /systemctl\s+(start|stop|restart|enable)/);
});

test('docker-compose.prod.yml sets restart: "no" for both caddy and backend', () => {
  const composeProd = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.prod.yml'), 'utf8');
  assert.doesNotMatch(composeProd, /restart:\s*unless-stopped/);
  const matches = composeProd.match(/restart:\s*"no"/g) || [];
  assert.equal(matches.length, 2);
});

test('evaluateFreshRunnerStatus accepts only strictly fresh, clean, IDLE runner state', () => {
  assert.deepEqual(evaluateFreshRunnerStatus(makeFreshRunnerPayload()), {
    ready: true,
    fatal: false,
    reason: null,
  });

  // jobs_started > 0 -> fatal rejection
  const usedRes = evaluateFreshRunnerStatus(makeFreshRunnerPayload({ jobs_started: 1 }));
  assert.equal(usedRes.ready, false);
  assert.equal(usedRes.fatal, true);
  assert.match(usedRes.reason, /jobs_started=1/);

  // cleanup_failed === true -> fatal rejection
  const failedCleanup = evaluateFreshRunnerStatus(makeFreshRunnerPayload({ cleanup_failed: true }));
  assert.equal(failedCleanup.ready, false);
  assert.equal(failedCleanup.fatal, true);
  assert.match(failedCleanup.reason, /cleanup_failed=true/);

  // Non-IDLE broker_state or disconnected broker -> not ready
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ broker_state: 'BUSY' })).ready, false);
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ broker_connected: false })).ready, false);
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ broker_ready: false })).ready, false);
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ startup_cleanup_verified: false })).ready, false);
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ cleanup_pending: true })).ready, false);
  assert.equal(evaluateFreshRunnerStatus(makeFreshRunnerPayload({ accepting_jobs: false })).ready, false);
});

test('waitForFreshRunner retries transient startup states and succeeds when runner becomes IDLE', async () => {
  let calls = 0;
  const seenHeaders = [];
  const res = await waitForFreshRunner({
    secret: 'super-secret-token-value',
    maxAttempts: 4,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async (_url, opts) => {
      calls += 1;
      seenHeaders.push(opts.headers.Authorization);
      if (calls === 1) {
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      }
      if (calls === 2) {
        return {
          status: 200,
          text: async () => JSON.stringify(makeFreshRunnerPayload({ broker_connected: false, broker_ready: false, broker_state: null })),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify(makeFreshRunnerPayload()),
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.deepEqual(seenHeaders, [
    'Bearer super-secret-token-value',
    'Bearer super-secret-token-value',
    'Bearer super-secret-token-value',
  ]);
});

test('waitForFreshRunner times out cleanly and never leaks secret in error messages', async () => {
  const secret = 'TOP_SECRET_RUNNER_KEY_98765';
  const res = await waitForFreshRunner({
    secret,
    maxAttempts: 3,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async () => ({
      status: 503,
      text: async () => JSON.stringify({ error: 'starting' }),
    }),
  });

  assert.equal(res.ok, false);
  assert.match(res.reason, /timed out after 3 attempts/);
  assert.equal(res.reason.includes(secret), false);
});

test('waitForFreshRunner fails fast on jobs_started > 0 or HTTP 401 without leaking secret', async () => {
  const secret = 'SECRET_VALUE_MUST_NOT_LEAK';
  let attempts = 0;

  const usedRes = await waitForFreshRunner({
    secret,
    maxAttempts: 5,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      return {
        status: 200,
        text: async () => JSON.stringify(makeFreshRunnerPayload({ jobs_started: 2 })),
      };
    },
  });
  assert.equal(usedRes.ok, false);
  assert.equal(attempts, 1);
  assert.match(usedRes.reason, /jobs_started=2/);
  assert.equal(usedRes.reason.includes(secret), false);

  const authRes = await waitForFreshRunner({
    secret,
    maxAttempts: 5,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async () => ({
      status: 401,
      text: async () => JSON.stringify({ error: 'Unauthorized' }),
    }),
  });
  assert.equal(authRes.ok, false);
  assert.match(authRes.reason, /HTTP 401/);
  assert.equal(authRes.reason.includes(secret), false);
});

test('waitForBackendHealth requires status=ok and database=connected', async () => {
  assert.equal(evaluateBackendHealthPayload({ status: 'ok', database: 'connected' }).ok, true);
  assert.equal(evaluateBackendHealthPayload({ status: 'unavailable', database: 'disconnected' }).ok, false);

  let calls = 0;
  const okRes = await waitForBackendHealth({
    maxAttempts: 3,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 503, text: async () => JSON.stringify({ status: 'unavailable', database: 'disconnected' }) };
      }
      return { status: 200, text: async () => JSON.stringify({ status: 'ok', database: 'connected' }) };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.attempts, 2);

  const failRes = await waitForBackendHealth({
    maxAttempts: 2,
    retryIntervalMs: 1,
    sleepFn: async () => {},
    fetchImpl: async () => ({
      status: 503,
      text: async () => JSON.stringify({ status: 'unavailable', database: 'disconnected' }),
    }),
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.reason, /HTTP 503/);
});

test('loadRunnerApiSecret parses env file securely and isHostIpAssigned checks interfaces', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oj-stack-env-'));
  try {
    const envPath = path.join(tmpDir, 'runner.prod.env');
    fs.writeFileSync(
      envPath,
      '# comment\nRUNNER_HOST=172.30.241.1\nRUNNER_API_SECRET="my-quoted-secret"\n',
      'utf8'
    );
    const parsed = parseEnvFile(envPath);
    assert.equal(parsed.get('RUNNER_HOST'), '172.30.241.1');
    assert.equal(loadRunnerApiSecret(envPath), 'my-quoted-secret');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(
    isHostIpAssigned('172.30.241.1', () => ({
      'br-test': [{ address: '172.30.241.1', family: 'IPv4' }],
    })),
    true
  );
  assert.equal(
    isHostIpAssigned('172.30.241.1', () => ({
      lo: [{ address: '127.0.0.1', family: 'IPv4' }],
    })),
    false
  );
});

test('Phase 12.3 deploy-release.sh, guard drop-in, install-stack.sh, and CI workflow enforce gated 3-op lifecycle', () => {
  const deployScript = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'scripts', 'deploy-release.sh'), 'utf8');
  assert.match(deployScript, /--source-revision/);
  assert.match(deployScript, /--backend-image/);
  assert.match(deployScript, /--runner-image/);
  assert.match(deployScript, /--staged-dir/);
  assert.match(deployScript, /--evidence-file/);
  assert.match(deployScript, /--approve-public/);
  assert.match(deployScript, /--validate-only/);
  assert.match(deployScript, /verify-private/);
  assert.match(deployScript, /activate-public/);
  assert.match(deployScript, /rollback/);
  assert.match(deployScript, /ghcr\.io\/aditya-ag7\/onlinejudge-backend/);
  assert.match(deployScript, /ghcr\.io\/aditya-ag7\/onlinejudge-runner/);
  assert.match(deployScript, /docker-compose\.verify\.yml/);
  assert.match(deployScript, /public-activation\.blocked/);
  assert.match(deployScript, /onlinejudge-release-deploy\.lock/);
  assert.doesNotMatch(deployScript, /docker\s+system\s+prune/);
  assert.doesNotMatch(deployScript, /case "\$OPERATION" in[\s\S]*\bdeploy\|/);

  const guardDropin = readUnit(path.join('onlinejudge-caddy.service.d', '10-public-activation-guard.conf'));
  assert.match(guardDropin, /ExecStartPre=/);
  assert.match(guardDropin, /\/opt\/onlinejudge\/deployments\/public-activation\.blocked/);

  const installStack = fs.readFileSync(path.join(REPO_ROOT, 'deploy', 'scripts', 'install-stack.sh'), 'utf8');
  assert.match(installStack, /deploy-release\.sh/);
  assert.match(installStack, /docker-compose\.verify\.yml/);
  assert.match(installStack, /10-public-activation-guard\.conf/);
  assert.match(installStack, /--skip-deploy-script/);

  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'build-production.yml'), 'utf8');
  assert.match(workflow, /SOURCE_REVISION=\$\{\{ github\.sha \}\}/);
  assert.match(workflow, /BACKEND_IMAGE=\$\{BACKEND_DIGEST_REF\}/);
  assert.match(workflow, /RUNNER_IMAGE=\$\{RUNNER_DIGEST_REF\}/);
});
