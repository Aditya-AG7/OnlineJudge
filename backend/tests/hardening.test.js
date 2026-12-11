const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const { loadAndValidateConfig } = require('../config/env');
const { createRateLimiters } = require('../middleware/rateLimiters');
const { createApp, createShutdownHandler, startServer } = require('../server');
const { createFormatController } = require('../controllers/formatController');
const { register, login } = require('../controllers/authController');
const User = require('../models/User');
const Problem = require('../models/Problem');
const TestCase = require('../models/TestCase');

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address();
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headers,
    set(name, value) {
      headers[String(name).toLowerCase()] = value;
      return res;
    },
    status(code) {
      this.statusCode = code;
      return {
        json: (payload) => {
          res.body = payload;
          return res;
        },
      };
    },
  };
  return res;
}

test('Phase 10.1 Backend Hardening Suite', async (t) => {
  const origJwtSecret = process.env.JWT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.JWT_SECRET = TEST_SECRET;
  t.after(() => {
    if (origJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = origJwtSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
  });

  await t.test('GET /health returns 200 when connected and 503 when disconnected', async () => {
    let connected = true;
    const config = loadAndValidateConfig(
      { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
      { requireMongoUri: false, requireRunnerConfig: false }
    );
    const app = createApp({ config, isDBConnected: () => connected });

    await withServer(app, async (baseUrl) => {
      const okRes = await fetch(`${baseUrl}/health`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { status: 'ok', database: 'connected' });

      connected = false;
      const downRes = await fetch(`${baseUrl}/health`);
      assert.equal(downRes.status, 503);
      assert.deepEqual(await downRes.json(), { status: 'unavailable', database: 'disconnected' });
    });
  });

  await t.test('Startup configuration validation rejects invalid secrets, origins, body limits, and numeric settings', async () => {
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'production', JWT_SECRET: TEST_SECRET, FRONTEND_URL: 'https://oj.vercel.app' }),
      /MONGO_URI/
    );
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', MONGO_URI: 'mongodb+srv://u:p@cluster/db' }),
      /JWT_SECRET/
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: 'short-secret',
        FRONTEND_URL: 'https://oj.vercel.app',
      }),
      /at least 32 characters/
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
      }),
      /FRONTEND_URL/
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: '*',
      }),
      /wildcard/
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'http://oj.vercel.app',
      }),
      /https:\/\//
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://user:pass@oj.vercel.app',
      }),
      /credentials/
    );
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://oj.vercel.app/path?x=1#frag',
      }),
      /path, query, or fragment/
    );

    // Invalid body limits and rate limit numbers fail startup
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, JSON_BODY_LIMIT_AUTH: '50mb' }, { requireMongoUri: false, requireRunnerConfig: false }),
      /JSON_BODY_LIMIT_AUTH/
    );
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, JSON_BODY_LIMIT_DEFAULT: '100b' }, { requireMongoUri: false, requireRunnerConfig: false }),
      /JSON_BODY_LIMIT_DEFAULT/
    );
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, RATE_LIMIT_GENERAL_MAX: '0' }, { requireMongoUri: false, requireRunnerConfig: false }),
      /RATE_LIMIT_GENERAL_MAX/
    );
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, FORMAT_MAX_CONCURRENT_JOBS: '1.5' }, { requireMongoUri: false, requireRunnerConfig: false }),
      /FORMAT_MAX_CONCURRENT_JOBS/
    );
    assert.throws(
      () => loadAndValidateConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, FORMAT_ENABLE_NATIVE: 'yes' }, { requireMongoUri: false, requireRunnerConfig: false }),
      /FORMAT_ENABLE_NATIVE/
    );

    // Missing or invalid TRUSTED_PROXY_IPS fails startup in production
    assert.throws(
      () => loadAndValidateConfig({
        NODE_ENV: 'production',
        MONGO_URI: 'mongodb+srv://u:p@cluster/db',
        JWT_SECRET: TEST_SECRET,
        FRONTEND_URL: 'https://oj.vercel.app',
        RUNNER_API_SECRET: TEST_SECRET,
      }),
      /TRUSTED_PROXY_IPS/
    );
    for (const badProxy of ['172.30.240.0/24', 'loopback', 'true', '*', '0.0.0.0', '::', 'not-an-ip', '172.30.240.10,']) {
      assert.throws(
        () => loadAndValidateConfig({
          NODE_ENV: 'production',
          MONGO_URI: 'mongodb+srv://u:p@cluster/db',
          JWT_SECRET: TEST_SECRET,
          FRONTEND_URL: 'https://oj.vercel.app',
          RUNNER_API_SECRET: TEST_SECRET,
          TRUSTED_PROXY_IPS: badProxy,
        }),
        /TRUSTED_PROXY_IPS/
      );
    }

    // Production defaults disable native and python formatters and bind configured trusted proxy IP
    const prodConfig = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://oj.vercel.app/',
      RUNNER_API_SECRET: TEST_SECRET,
      TRUSTED_PROXY_IPS: '172.30.240.10',
    });
    assert.equal(prodConfig.formatConfig.enableNative, false);
    assert.equal(prodConfig.formatConfig.enablePython, false);
    assert.equal(prodConfig.formatConfig.maxConcurrentJobs, 1);
    assert.deepEqual(prodConfig.trustProxy, ['172.30.240.10']);

    let listened = false;
    await assert.rejects(
      () => startServer({
        env: { NODE_ENV: 'production', JWT_SECRET: TEST_SECRET, RUNNER_API_SECRET: TEST_SECRET },
        connectDB: async () => {
          listened = true;
        },
      }),
      /MONGO_URI/
    );
    assert.equal(listened, false);
  });

  await t.test('Production and development CORS enforce origin allowlist and support preflight OPTIONS', async () => {
    const prodConfig = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://online-judge.vercel.app/',
      RUNNER_API_SECRET: TEST_SECRET,
      TRUSTED_PROXY_IPS: '172.30.240.10',
    });
    assert.deepEqual(prodConfig.allowedOrigins, ['https://online-judge.vercel.app']);
    assert.deepEqual(prodConfig.trustProxy, ['172.30.240.10']);

    const prodApp = createApp({ config: prodConfig, isDBConnected: () => true });
    await withServer(prodApp, async (baseUrl) => {
      const preflight = await fetch(`${baseUrl}/login`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://online-judge.vercel.app',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Authorization',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://online-judge.vercel.app');
      assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/i);

      const allowed = await fetch(`${baseUrl}/profile`, {
        headers: { Origin: 'https://online-judge.vercel.app' },
      });
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://online-judge.vercel.app');
      assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
      assert.equal(allowed.headers.get('access-control-expose-headers'), 'Retry-After');

      const denied = await fetch(`${baseUrl}/profile`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('access-control-allow-origin'), null);
    });

    const retryConfig = {
      ...prodConfig,
      rateLimits: {
        ...prodConfig.rateLimits,
        authMax: 1,
      },
    };
    const retryApp = createApp({ config: retryConfig, isDBConnected: () => true });
    await withServer(retryApp, async (baseUrl) => {
      await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          Origin: 'https://online-judge.vercel.app',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      const throttled = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          Origin: 'https://online-judge.vercel.app',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(throttled.status, 429);
      assert.equal(throttled.headers.get('access-control-allow-origin'), 'https://online-judge.vercel.app');
      assert.equal(throttled.headers.get('access-control-expose-headers'), 'Retry-After');
      assert.ok(throttled.headers.get('retry-after'));
    });

    const devConfig = loadAndValidateConfig(
      { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
      { requireMongoUri: false, requireRunnerConfig: false }
    );
    assert.equal(devConfig.trustProxy, false);
    const devApp = createApp({ config: devConfig, isDBConnected: () => true });
    await withServer(devApp, async (baseUrl) => {
      const devAllowed = await fetch(`${baseUrl}/profile`, {
        headers: { Origin: 'http://localhost:3000' },
      });
      assert.equal(devAllowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    });
  });

  await t.test('Peer-specific proxy trust honors X-Forwarded-For only from configured proxy IP and blocks untrusted spoofing', async () => {
    const trustedLoopbackConfig = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://online-judge.vercel.app',
      RUNNER_API_SECRET: TEST_SECRET,
      TRUSTED_PROXY_IPS: '127.0.0.1',
      RATE_LIMIT_AUTH_MAX: '1',
      RATE_LIMIT_GENERAL_MAX: '100',
    });
    const trustedApp = createApp({ config: trustedLoopbackConfig, isDBConnected: () => true });

    await withServer(trustedApp, async (baseUrl) => {
      const clientA1 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: '{}',
      });
      assert.notEqual(clientA1.status, 429);

      // Different forwarded IP from trusted proxy peer uses independent rate-limit bucket
      const clientB1 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.11',
        },
        body: '{}',
      });
      assert.notEqual(clientB1.status, 429);

      // Same forwarded IP 203.0.113.10 hits limit
      const clientA2 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: '{}',
      });
      assert.equal(clientA2.status, 429);
    });

    // When configured proxy is Caddy (172.30.240.10), direct requests from 127.0.0.1 are untrusted
    const caddyOnlyConfig = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://online-judge.vercel.app',
      RUNNER_API_SECRET: TEST_SECRET,
      TRUSTED_PROXY_IPS: '172.30.240.10',
      RATE_LIMIT_AUTH_MAX: '1',
      RATE_LIMIT_GENERAL_MAX: '100',
    });
    const strictApp = createApp({ config: caddyOnlyConfig, isDBConnected: () => true });

    await withServer(strictApp, async (baseUrl) => {
      const spoof1 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.1',
        },
        body: '{}',
      });
      assert.notEqual(spoof1.status, 429);

      // Changing X-Forwarded-For does NOT bypass IP rate limit because direct peer 127.0.0.1 is untrusted
      const spoof2 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.2',
        },
        body: '{}',
      });
      assert.equal(spoof2.status, 429);
    });
  });

  await t.test('Auth rejects invalid input types, NoSQL injection, and invalid/expired JWTs; preserves valid flows', async () => {
    const origFindOne = User.findOne;
    const origCreate = User.create;
    const store = [];
    let queryCalls = 0;

    User.findOne = async (query) => {
      queryCalls += 1;
      if (query.$or) {
        return store.find((u) => u.username === query.$or[0].username || u.email === query.$or[1].email) || null;
      }
      return store.find((u) => u.username === query.username) || null;
    };
    User.create = async (doc) => {
      const created = { _id: `uid-${store.length + 1}`, created_at: new Date(), ...doc };
      store.push(created);
      return created;
    };

    try {
      const injLoginRes = makeRes();
      await login({ body: { username: { $ne: '' }, password: 'password123' } }, injLoginRes);
      assert.equal(injLoginRes.statusCode, 400);
      assert.equal(queryCalls, 0);

      const injRegRes = makeRes();
      await register({
        body: {
          full_name: ['array'],
          username: 'alice',
          email: { $gt: '' },
          password: 'password123',
        },
      }, injRegRes);
      assert.equal(injRegRes.statusCode, 400);
      assert.equal(queryCalls, 0);

      const regRes = makeRes();
      await register({
        body: {
          full_name: ' Alice Dev ',
          username: 'AliceCase',
          email: ' Alice.Dev@Example.COM ',
          password: 'Password123!',
          type: 'admin',
        },
      }, regRes);
      assert.equal(regRes.statusCode, 201);
      assert.equal(regRes.body.user.email, 'alice.dev@example.com');
      assert.equal(regRes.body.user.type, 'user');

      const loginRes = makeRes();
      await login({ body: { username: 'AliceCase', password: 'Password123!' } }, loginRes);
      assert.equal(loginRes.statusCode, 200);
      assert.ok(loginRes.body.token);

      const config = loadAndValidateConfig(
        { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
        { requireMongoUri: false, requireRunnerConfig: false }
      );
      const app = createApp({ config, isDBConnected: () => true });
      await withServer(app, async (baseUrl) => {
        const validProfile = await fetch(`${baseUrl}/profile`, {
          headers: { Authorization: `Bearer ${loginRes.body.token}` },
        });
        assert.equal(validProfile.status, 200);

        const expiredToken = jwt.sign({ id: 'u1', username: 'AliceCase', type: 'user' }, TEST_SECRET, { expiresIn: -10 });
        assert.equal(
          (await fetch(`${baseUrl}/profile`, { headers: { Authorization: `Bearer ${expiredToken}` } })).status,
          401
        );
        assert.equal(
          (await fetch(`${baseUrl}/profile`, { headers: { Authorization: 'Bearer malformed.jwt.token' } })).status,
          401
        );
      });
    } finally {
      User.findOne = origFindOne;
      User.create = origCreate;
    }
  });

  await t.test('Rate limiters execute BEFORE JSON body parsing and return 429 on malformed JSON once limited', async () => {
    const config = loadAndValidateConfig(
      { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
      { requireMongoUri: false, requireRunnerConfig: false }
    );
    const rateLimiters = createRateLimiters({
      generalWindowMs: 60_000,
      generalMax: 8,
      authWindowMs: 60_000,
      authMax: 1,
      aiHintWindowMs: 60_000,
      aiHintMax: 1,
      formatWindowMs: 60_000,
      formatMax: 1,
    });
    const app = createApp({ config, rateLimiters, isDBConnected: () => true });
    const user1Token = jwt.sign({ id: 'u-rate-1', username: 'u1', type: 'user' }, TEST_SECRET);
    const user2Token = jwt.sign({ id: 'u-rate-2', username: 'u2', type: 'user' }, TEST_SECRET);

    await withServer(app, async (baseUrl) => {
      // 1st login consumes authLimiter (max 1)
      const auth1 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(auth1.status, 400);

      // 2nd login has MALFORMED JSON; authLimiter runs before express.json so it MUST return 429 (not 400)
      const auth2 = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{broken-json',
      });
      assert.equal(auth2.status, 429);

      // User-scoped format limiter runs after requireAuth and before express.json
      const f1 = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user1Token}` },
        body: JSON.stringify({ language: 'javascript', source_code: 'const a=1' }),
      });
      assert.equal(f1.status, 200);

      const f2 = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user1Token}` },
        body: '{broken-json',
      });
      assert.equal(f2.status, 429);

      // Second user succeeds independently
      const fUser2 = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2Token}` },
        body: JSON.stringify({ language: 'javascript', source_code: 'const b=2' }),
      });
      assert.equal(fUser2.status, 200);

      // AI hint user-scoped limiter
      const ai1 = await fetch(`${baseUrl}/ai/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user1Token}` },
        body: JSON.stringify({}),
      });
      assert.equal(ai1.status, 400);

      const ai2 = await fetch(`${baseUrl}/ai/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user1Token}` },
        body: '{broken-json',
      });
      assert.equal(ai2.status, 429);

      // General limiter (7 requests above; 8th succeeds, 9th with malformed JSON MUST return 429 before body parsing)
      const r8 = await fetch(`${baseUrl}/profile`, {
        headers: { Authorization: `Bearer ${user2Token}` },
      });
      assert.equal(r8.status, 200);

      const gen429Malformed = await fetch(`${baseUrl}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user2Token}` },
        body: '{malformed-json',
      });
      assert.equal(gen429Malformed.status, 429);

      // Health endpoint remains exempt
      assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    });
  });

  await t.test('Route-specific body limits enforce per-category caps while allowing 5mb admin testcases', async () => {
    const origFindOneProblem = Problem.findOne;
    const origCreateTestCase = TestCase.create;
    Problem.findOne = async () => ({ _id: '507f1f77bcf86cd799439011', created_by: 'admin-1', is_deleted: false });
    TestCase.create = async (doc) => ({ _id: '507f1f77bcf86cd799439012', ...doc });

    try {
      const config = loadAndValidateConfig(
        { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
        { requireMongoUri: false, requireRunnerConfig: false }
      );
      const app = createApp({ config, isDBConnected: () => true });
      const adminToken = jwt.sign({ id: 'admin-1', username: 'admin', type: 'admin' }, TEST_SECRET);

      await withServer(app, async (baseUrl) => {
        // 1. Auth > 16kb -> 413
        const bigAuth = await fetch(`${baseUrl}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'a'.repeat(20 * 1024), password: 'x' }),
        });
        assert.equal(bigAuth.status, 413);

        // 2. Format > 1mb -> 413
        const bigFormat = await fetch(`${baseUrl}/format`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ language: 'javascript', source_code: 'a'.repeat(1100 * 1024) }),
        });
        assert.equal(bigFormat.status, 413);

        // 3. Default endpoint (admin role patch > 256kb) -> 413
        const bigRole = await fetch(`${baseUrl}/admin/users/507f1f77bcf86cd799439011/role`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ type: 'user', extra: 'b'.repeat(300 * 1024) }),
        });
        assert.equal(bigRole.status, 413);

        // 4. Admin testcase > 1mb and <= 5mb (~2mb) -> 201 Accepted
        const largeTc = await fetch(`${baseUrl}/problems/507f1f77bcf86cd799439011/testcases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({
            input: '1 '.repeat(600 * 1024),
            output: '2 '.repeat(300 * 1024),
            is_sample: false,
          }),
        });
        assert.equal(largeTc.status, 201);

        // 5. Malformed JSON -> 400 without stack trace
        const badJson = await fetch(`${baseUrl}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{invalid-json',
        });
        assert.equal(badJson.status, 400);
        const badBody = await badJson.json();
        assert.equal(badBody.error, 'Invalid JSON payload');
        assert.equal(badBody.stack, undefined);
      });
    } finally {
      Problem.findOne = origFindOneProblem;
      TestCase.create = origCreateTestCase;
    }
  });

  await t.test('Formatting enforces production native/python restrictions, Worker Prettier isolation, and real hard timeout', async () => {
    // 1. Production mode disables native (C/C++/Java) and Python AST formatters with 503, while JS Worker works
    const prodConfig = loadAndValidateConfig({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://u:p@cluster/db',
      JWT_SECRET: TEST_SECRET,
      FRONTEND_URL: 'https://oj.vercel.app',
      RUNNER_API_SECRET: TEST_SECRET,
      TRUSTED_PROXY_IPS: '172.30.240.10',
    });
    const prodApp = createApp({ config: prodConfig, isDBConnected: () => true });
    const userToken = jwt.sign({ id: 'fmt-user-1', username: 'fmtuser', type: 'user' }, TEST_SECRET);

    await withServer(prodApp, async (baseUrl) => {
      assert.equal(
        (await fetch(`${baseUrl}/format`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ language: 'javascript', source_code: 'const x=1' }),
        })).status,
        401
      );

      // JavaScript Prettier runs inside Worker and formats cleanly
      const jsRes = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ language: 'javascript', source_code: 'const x=1+2' }),
      });
      assert.equal(jsRes.status, 200);
      assert.equal((await jsRes.json()).formatted_code.trim(), 'const x = 1 + 2;');

      // Native C/C++/Java disabled by default in production -> 503
      for (const lang of ['c', 'cpp', 'java']) {
        const res = await fetch(`${baseUrl}/format`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
          body: JSON.stringify({ language: lang, source_code: 'int main(){return 0;}' }),
        });
        assert.equal(res.status, 503, `Expected 503 for ${lang} in production`);
      }

      // Python AST formatting disabled by default -> 503
      const pyRes = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ language: 'python', source_code: 'x=1' }),
      });
      assert.equal(pyRes.status, 503);

      // Unsupported language / prototype key -> 400
      const badLang = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ language: 'toString', source_code: 'abc' }),
      });
      assert.equal(badLang.status, 400);
    });

    // 2. Development mode keeps clang-format working for C, C++, Java (real native process) while Python stays disabled
    const devConfig = loadAndValidateConfig(
      { NODE_ENV: 'development', JWT_SECRET: TEST_SECRET },
      { requireMongoUri: false, requireRunnerConfig: false }
    );
    const devApp = createApp({ config: devConfig, isDBConnected: () => true });
    await withServer(devApp, async (baseUrl) => {
      const cppRes = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ language: 'cpp', source_code: 'int main(){return 0;}' }),
      });
      assert.equal(cppRes.status, 200);
      assert.match((await cppRes.json()).formatted_code, /int main\(\) \{/);

      const pyRes = await fetch(`${baseUrl}/format`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ language: 'python', source_code: 'x=1' }),
      });
      assert.equal(pyRes.status, 503);
    });

    // 3. REAL Worker timeout test (synchronous CPU spin in real Worker thread terminated at deadline without blocking event loop)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-worker-test-'));
    const spinWorker = path.join(tmpDir, 'spinWorker.js');
    const envCheckWorker = path.join(tmpDir, 'envCheckWorker.js');
    try {
      await fs.writeFile(
        spinWorker,
        'while (true) {}\n',
        'utf8'
      );
      await fs.writeFile(
        envCheckWorker,
        'const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ ok: true, formatted: JSON.stringify({ hasJwtSecret: Boolean(process.env.JWT_SECRET) }) });\n',
        'utf8'
      );

      // Verify empty env inside worker (secrets not passed)
      const envController = createFormatController({ prettierWorkerPath: envCheckWorker });
      const envRes = makeRes();
      await envController({ body: { language: 'javascript', source_code: 'const a = 1;' } }, envRes);
      assert.equal(envRes.statusCode, 200);
      assert.deepEqual(JSON.parse(envRes.body.formatted_code), { hasJwtSecret: false });

      // Verify real hard timeout on synchronous CPU spin AND event loop responsiveness
      const timeoutController = createFormatController({
        timeoutMs: 120,
        maxConcurrentJobs: 1,
        prettierWorkerPath: spinWorker,
      });

      let eventLoopTicks = 0;
      const tickInterval = setInterval(() => {
        eventLoopTicks += 1;
      }, 20);

      const spinRes = makeRes();
      const start = Date.now();
      await timeoutController({ body: { language: 'javascript', source_code: 'const a = 1;' } }, spinRes);
      const elapsed = Date.now() - start;
      clearInterval(tickInterval);

      assert.equal(spinRes.statusCode, 408);
      assert.ok(elapsed >= 100 && elapsed < 2000, `Unexpected timeout duration: ${elapsed}ms`);
      assert.ok(eventLoopTicks >= 2, `Express event loop was blocked (ticks=${eventLoopTicks})`);

      // Verify slot recovered after real worker timeout
      const normalController = createFormatController({
        timeoutMs: 5000,
        maxConcurrentJobs: 1,
      });
      const recRes = makeRes();
      await normalController({ body: { language: 'javascript', source_code: 'const ok=1' } }, recRes);
      assert.equal(recRes.statusCode, 200);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test('Global formatting concurrency guard rejects concurrent requests with 503 Retry-After and recovers slots', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-conc-test-'));
    const slowWorker = path.join(tmpDir, 'slowWorker.js');
    try {
      await fs.writeFile(
        slowWorker,
        'const { parentPort } = require("node:worker_threads"); setTimeout(() => parentPort.postMessage({ ok: true, formatted: "const slow = 1;" }), 180);\n',
        'utf8'
      );

      const controller = createFormatController({
        maxConcurrentJobs: 1,
        timeoutMs: 5000,
        prettierWorkerPath: slowWorker,
      });

      const res1 = makeRes();
      const res2 = makeRes();

      const p1 = controller({ body: { language: 'javascript', source_code: 'const slow=1' } }, res1);
      // Wait briefly so p1 acquires the slot and starts worker
      await new Promise((r) => setTimeout(r, 25));
      await controller({ body: { language: 'javascript', source_code: 'const second=2' } }, res2);

      assert.equal(res2.statusCode, 503);
      assert.equal(res2.headers['retry-after'], '1');

      await p1;
      assert.equal(res1.statusCode, 200);

      // Slot recovered after completion
      const res3 = makeRes();
      await controller({ body: { language: 'javascript', source_code: 'const ok=3' } }, res3);
      assert.equal(res3.statusCode, 200);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // Mocked native process timeout & output overflow also release slots cleanly
    let mockMode = 'timeout';
    const mockController = createFormatController({
      maxConcurrentJobs: 1,
      enableNative: true,
      timeoutMs: 40,
      maxOutputBytes: 10,
      spawnFn: (_exe, _args, _opts) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          setImmediate(() => child.emit('close', null));
        };
        if (mockMode === 'success') {
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('ok'));
            child.emit('close', 0);
          });
        }
        return child;
      },
    });
    const tRes = makeRes();
    await mockController({ body: { language: 'cpp', source_code: 'int main(){}' } }, tRes);
    assert.equal(tRes.statusCode, 408);

    // Slot must be free now for subsequent formatting
    mockMode = 'success';
    const afterMockTimeout = makeRes();
    await mockController({ body: { language: 'cpp', source_code: 'int main(){}' } }, afterMockTimeout);
    assert.equal(afterMockTimeout.statusCode, 200);
    assert.equal(afterMockTimeout.body.formatted_code, 'ok');
  });

  await t.test('Graceful shutdown closes server and database exactly once', async () => {
    let serverClosed = 0;
    let dbClosed = 0;
    let exitCode = null;

    const fakeServer = {
      listening: true,
      close(cb) {
        serverClosed += 1;
        setImmediate(cb);
      },
    };

    const shutdown = createShutdownHandler({
      server: fakeServer,
      closeDatabase: async () => {
        dbClosed += 1;
      },
      exitFn: (code) => {
        exitCode = code;
      },
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

    assert.equal(serverClosed, 1);
    assert.equal(dbClosed, 1);
    assert.equal(exitCode, 0);
  });
});
