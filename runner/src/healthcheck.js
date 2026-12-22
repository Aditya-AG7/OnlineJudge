const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 3000;
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '::0']);

function resolveHealthcheckHost(rawHost) {
  const host = (rawHost === undefined || rawHost === null || String(rawHost).trim() === '')
    ? '127.0.0.1'
    : String(rawHost).trim();

  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(`Invalid runner healthcheck host: wildcard address "${host}" is not allowed`);
  }

  return net.isIPv6(host) ? `[${host}]` : host;
}

function evaluateStatusPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'Status response is not a JSON object' };
  }
  if (typeof payload.runner_instance_id !== 'string' || payload.runner_instance_id.trim() === '') {
    return { ok: false, reason: 'Missing runner_instance_id in status payload' };
  }
  if (!Number.isInteger(payload.jobs_started) || payload.jobs_started < 0) {
    return { ok: false, reason: 'Invalid jobs_started in status payload' };
  }
  if (!Number.isInteger(payload.active_jobs) || payload.active_jobs < 0) {
    return { ok: false, reason: 'Invalid active_jobs in status payload' };
  }
  if (typeof payload.cleanup_pending !== 'boolean') {
    return { ok: false, reason: 'Invalid cleanup_pending in status payload' };
  }
  if (typeof payload.accepting_jobs !== 'boolean') {
    return { ok: false, reason: 'Invalid accepting_jobs in status payload' };
  }
  if (payload.startup_cleanup_verified !== true) {
    return { ok: false, reason: 'Runner startup cleanup verification has not succeeded' };
  }
  if (payload.cleanup_failed !== false) {
    return { ok: false, reason: 'Runner cleanup failure is latched' };
  }
  if (payload.broker_connected === false) {
    return { ok: false, reason: 'Native execution broker is disconnected' };
  }
  if (payload.status !== 'ok') {
    return { ok: false, reason: `Unexpected runner status: ${String(payload.status)}` };
  }

  return { ok: true, reason: null };
}

async function runHealthcheck({
  host = process.env.RUNNER_HEALTHCHECK_HOST || process.env.RUNNER_HOST || '127.0.0.1',
  port = process.env.PORT || '8080',
  secret = process.env.RUNNER_API_SECRET,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const normalizedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!normalizedSecret) {
    return { ok: false, reason: 'RUNNER_API_SECRET is missing' };
  }

  let formattedHost;
  try {
    formattedHost = resolveHealthcheckHost(host);
  } catch (err) {
    return { ok: false, reason: err?.message || 'Invalid runner healthcheck host' };
  }

  const parsedPort = Number.parseInt(String(port), 10);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    return { ok: false, reason: 'Invalid runner port' };
  }

  const boundedTimeout =
    Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs < 5000
      ? timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), boundedTimeout);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    const response = await fetchImpl(`http://${formattedHost}:${parsedPort}/api/v1/status`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${normalizedSecret}`,
      },
      redirect: 'manual',
      signal: controller.signal,
    });

    if (response.status !== 200) {
      return { ok: false, reason: `Status endpoint returned HTTP ${response.status}` };
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, reason: 'Status endpoint returned invalid JSON' };
    }

    return evaluateStatusPayload(payload);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, reason: `Status check timed out after ${boundedTimeout}ms` };
    }
    return { ok: false, reason: err?.message || 'Status check request failed' };
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  runHealthcheck()
    .then((result) => {
      if (!result.ok) {
        console.error(`Runner healthcheck failed: ${result.reason}`);
        process.exit(1);
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error(`Runner healthcheck error: ${err?.message || 'Unknown error'}`);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  resolveHealthcheckHost,
  evaluateStatusPayload,
  runHealthcheck,
};
