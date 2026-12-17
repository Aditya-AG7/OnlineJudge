const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { evaluateStatusPayload, runHealthcheck } = require('../src/healthcheck');

const TEST_SECRET = 'test-runner-healthcheck-secret-0123456789abcdef';

test('Runner authenticated status healthcheck unit and HTTP tests', async (t) => {
  await t.test('evaluateStatusPayload accepts valid idle and legitimately busy runner states', () => {
    assert.deepEqual(
      evaluateStatusPayload({
        status: 'ok',
        runner_instance_id: 'inst-1',
        jobs_started: 0,
        startup_cleanup_verified: true,
        active_jobs: 0,
        cleanup_pending: false,
        cleanup_failed: false,
        accepting_jobs: true,
      }),
      { ok: true, reason: null }
    );

    // Active job + cleanup pending + accepting_jobs: false + jobs_started > 0 must remain healthy
    assert.deepEqual(
      evaluateStatusPayload({
        status: 'ok',
        runner_instance_id: 'inst-1',
        jobs_started: 7,
        startup_cleanup_verified: true,
        active_jobs: 1,
        cleanup_pending: true,
        cleanup_failed: false,
        accepting_jobs: false,
      }),
      { ok: true, reason: null }
    );
  });

  await t.test('evaluateStatusPayload rejects unverified startup, cleanup failure, unavailable status, and malformed schema', () => {
    const base = {
      status: 'ok',
      runner_instance_id: 'inst-1',
      jobs_started: 0,
      startup_cleanup_verified: true,
      active_jobs: 0,
      cleanup_pending: false,
      cleanup_failed: false,
      accepting_jobs: true,
    };

    assert.equal(evaluateStatusPayload(null).ok, false);
    assert.equal(evaluateStatusPayload([]).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, startup_cleanup_verified: false }).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, cleanup_failed: true }).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, status: 'unavailable' }).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, runner_instance_id: '' }).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, active_jobs: -1 }).ok, false);
    assert.equal(evaluateStatusPayload({ ...base, cleanup_pending: 'false' }).ok, false);
  });

  await t.test('runHealthcheck authenticates against /api/v1/status and enforces bounded timeout/errors', async () => {
    const missing = await runHealthcheck({ secret: '' });
    assert.equal(missing.ok, false);

    let verified = true;
    const app = createApp({
      getSecret: () => TEST_SECRET,
      getStartupCleanupVerified: () => verified,
      executeJob: async () => ({}),
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address();

      const okRes = await runHealthcheck({ port, secret: TEST_SECRET });
      assert.deepEqual(okRes, { ok: true, reason: null });

      verified = false;
      const unverifiedRes = await runHealthcheck({ port, secret: TEST_SECRET });
      assert.equal(unverifiedRes.ok, false);

      const wrongSecretRes = await runHealthcheck({ port, secret: 'wrong-secret' });
      assert.equal(wrongSecretRes.ok, false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Slow/hanging server triggers AbortController timeout before Docker 5s ceiling
    const slowServer = http.createServer((_req, _res) => {
      // Intentionally leave response open
    });
    await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = slowServer.address();
      const timedOut = await runHealthcheck({ port, secret: TEST_SECRET, timeoutMs: 150 });
      assert.equal(timedOut.ok, false);
      assert.match(timedOut.reason, /timed out/i);
    } finally {
      slowServer.closeAllConnections?.();
      await new Promise((resolve) => slowServer.close(resolve));
    }

    // Malformed JSON server
    const badJsonServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-json');
    });
    await new Promise((resolve) => badJsonServer.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = badJsonServer.address();
      const badJsonRes = await runHealthcheck({ port, secret: TEST_SECRET });
      assert.equal(badJsonRes.ok, false);
      assert.match(badJsonRes.reason, /invalid json/i);
    } finally {
      await new Promise((resolve) => badJsonServer.close(resolve));
    }
  });

  await t.test('runHealthcheck targets configured bind address and rejects wildcard addresses', async () => {
    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(url);
      return {
        status: 200,
        async json() {
          return {
            status: 'ok',
            runner_instance_id: 'inst-bind',
            jobs_started: 0,
            startup_cleanup_verified: true,
            active_jobs: 0,
            cleanup_pending: false,
            cleanup_failed: false,
            accepting_jobs: true,
          };
        },
      };
    };

    const ipv4Res = await runHealthcheck({
      host: '172.30.241.1',
      port: '8080',
      secret: TEST_SECRET,
      fetchImpl: mockFetch,
    });
    assert.equal(ipv4Res.ok, true);
    assert.equal(requestedUrls[0], 'http://172.30.241.1:8080/api/v1/status');

    const ipv6Res = await runHealthcheck({
      host: 'fd00::1',
      port: '8080',
      secret: TEST_SECRET,
      fetchImpl: mockFetch,
    });
    assert.equal(ipv6Res.ok, true);
    assert.equal(requestedUrls[1], 'http://[fd00::1]:8080/api/v1/status');

    for (const wildcard of ['0.0.0.0', '::']) {
      const blocked = await runHealthcheck({
        host: wildcard,
        port: '8080',
        secret: TEST_SECRET,
        fetchImpl: mockFetch,
      });
      assert.equal(blocked.ok, false);
      assert.match(blocked.reason, /wildcard/i);
    }
  });
});
