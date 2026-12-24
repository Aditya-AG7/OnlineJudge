#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');

const DEFAULT_RUNNER_ENV_FILE = '/opt/onlinejudge/env/runner.prod.env';
const DEFAULT_RUNNER_STATUS_URL = 'http://172.30.241.1:8080/api/v1/status';
const DEFAULT_BACKEND_HEALTH_URL = 'http://127.0.0.1:5000/health';

function parseEnvFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const map = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

function loadRunnerApiSecret(envFilePath = process.env.RUNNER_ENV_FILE || DEFAULT_RUNNER_ENV_FILE) {
  const envMap = parseEnvFile(envFilePath);
  const secret = envMap.get('RUNNER_API_SECRET');
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error(`RUNNER_API_SECRET is missing or empty in ${envFilePath}`);
  }
  return secret.trim();
}

function evaluateFreshRunnerStatus(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ready: false, fatal: false, reason: 'Runner status payload is not a JSON object' };
  }
  if (payload.cleanup_failed === true) {
    return {
      ready: false,
      fatal: true,
      reason: 'Runner reports cleanup_failed=true; operator intervention required before starting backend',
    };
  }
  if (Number.isInteger(payload.jobs_started) && payload.jobs_started > 0) {
    return {
      ready: false,
      fatal: true,
      reason: `Runner is not fresh (jobs_started=${payload.jobs_started}); coordinated restart required`,
    };
  }
  if (Number.isInteger(payload.active_jobs) && payload.active_jobs > 0) {
    return {
      ready: false,
      fatal: true,
      reason: `Runner has active jobs (active_jobs=${payload.active_jobs}); coordinated restart required`,
    };
  }

  const checks = [
    [payload.status === 'ok', `status=${String(payload.status)} (expected "ok")`],
    [payload.jobs_started === 0, `jobs_started=${String(payload.jobs_started)} (expected 0)`],
    [payload.startup_cleanup_verified === true, `startup_cleanup_verified=${String(payload.startup_cleanup_verified)} (expected true)`],
    [payload.active_jobs === 0, `active_jobs=${String(payload.active_jobs)} (expected 0)`],
    [payload.cleanup_pending === false, `cleanup_pending=${String(payload.cleanup_pending)} (expected false)`],
    [payload.cleanup_failed === false, `cleanup_failed=${String(payload.cleanup_failed)} (expected false)`],
    [payload.accepting_jobs === true, `accepting_jobs=${String(payload.accepting_jobs)} (expected true)`],
    [payload.broker_connected === true, `broker_connected=${String(payload.broker_connected)} (expected true)`],
    [payload.broker_ready === true, `broker_ready=${String(payload.broker_ready)} (expected true)`],
    [payload.broker_state === 'IDLE', `broker_state=${String(payload.broker_state)} (expected "IDLE")`],
  ];

  const failures = checks.filter(([ok]) => !ok).map(([, msg]) => msg);
  if (failures.length > 0) {
    return {
      ready: false,
      fatal: false,
      reason: `Runner not yet ready: ${failures.join(', ')}`,
    };
  }

  return { ready: true, fatal: false, reason: null };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = 3000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForFreshRunner({
  statusUrl = process.env.RUNNER_STATUS_URL || DEFAULT_RUNNER_STATUS_URL,
  envFilePath = process.env.RUNNER_ENV_FILE || DEFAULT_RUNNER_ENV_FILE,
  secret = null,
  maxAttempts = 30,
  retryIntervalMs = 1000,
  requestTimeoutMs = 3000,
  fetchImpl = fetch,
  sleepFn = sleep,
} = {}) {
  const apiSecret = secret || loadRunnerApiSecret(envFilePath);
  let lastReason = 'Runner status check did not run';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { status, json } = await fetchJsonWithTimeout(statusUrl, {
        headers: { Authorization: `Bearer ${apiSecret}` },
        timeoutMs: requestTimeoutMs,
        fetchImpl,
      });

      if (status === 401 || status === 403) {
        return {
          ok: false,
          reason: `Runner status authentication failed (HTTP ${status}); verify RUNNER_API_SECRET`,
        };
      }

      if (status !== 200) {
        lastReason = `Runner status returned HTTP ${status}`;
      } else {
        const evalRes = evaluateFreshRunnerStatus(json);
        if (evalRes.ready) {
          return { ok: true, reason: null, attempts: attempt };
        }
        lastReason = evalRes.reason;
        if (evalRes.fatal) {
          return { ok: false, reason: evalRes.reason };
        }
      }
    } catch (err) {
      const errCode = err?.cause?.code || err?.code || '';
      const errName = err?.name || '';
      lastReason = errName === 'AbortError'
        ? `Runner status request timed out after ${requestTimeoutMs}ms`
        : `Runner status request failed${errCode ? ` (${errCode})` : ''}`;
    }

    if (attempt < maxAttempts) {
      await sleepFn(retryIntervalMs);
    }
  }

  return {
    ok: false,
    reason: `Runner readiness gate timed out after ${maxAttempts} attempts: ${lastReason}`,
  };
}

function evaluateBackendHealthPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'Backend health payload is not a JSON object' };
  }
  if (payload.status !== 'ok') {
    return { ok: false, reason: `Backend status=${String(payload.status)} (expected "ok")` };
  }
  if (payload.database !== 'connected') {
    return { ok: false, reason: `Backend database=${String(payload.database)} (expected "connected")` };
  }
  return { ok: true, reason: null };
}

async function waitForBackendHealth({
  healthUrl = process.env.BACKEND_HEALTH_URL || DEFAULT_BACKEND_HEALTH_URL,
  maxAttempts = 45,
  retryIntervalMs = 1000,
  requestTimeoutMs = 3000,
  fetchImpl = fetch,
  sleepFn = sleep,
} = {}) {
  let lastReason = 'Backend health check did not run';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { status, json } = await fetchJsonWithTimeout(healthUrl, {
        timeoutMs: requestTimeoutMs,
        fetchImpl,
      });
      if (status !== 200) {
        lastReason = `Backend /health returned HTTP ${status}`;
      } else {
        const evalRes = evaluateBackendHealthPayload(json);
        if (evalRes.ok) {
          return { ok: true, reason: null, attempts: attempt };
        }
        lastReason = evalRes.reason;
      }
    } catch (err) {
      const errCode = err?.cause?.code || err?.code || '';
      const errName = err?.name || '';
      lastReason = errName === 'AbortError'
        ? `Backend /health request timed out after ${requestTimeoutMs}ms`
        : `Backend /health request failed${errCode ? ` (${errCode})` : ''}`;
    }

    if (attempt < maxAttempts) {
      await sleepFn(retryIntervalMs);
    }
  }

  return {
    ok: false,
    reason: `Backend readiness check timed out after ${maxAttempts} attempts: ${lastReason}`,
  };
}

function isHostIpAssigned(targetIp, interfacesFn = os.networkInterfaces) {
  const ifaces = interfacesFn() || {};
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry && entry.address === targetIp) {
        return true;
      }
    }
  }
  return false;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'runner-ready') {
    const maxAttempts = Number.parseInt(process.env.OJ_RUNNER_READY_ATTEMPTS || '30', 10);
    const retryIntervalMs = Number.parseInt(process.env.OJ_RUNNER_READY_INTERVAL_MS || '1000', 10);
    const res = await waitForFreshRunner({ maxAttempts, retryIntervalMs });
    if (!res.ok) {
      console.error(`[oj-stack-check] ERROR: ${res.reason}`);
      process.exit(1);
    }
    console.log(`[oj-stack-check] Runner readiness gate passed (attempts=${res.attempts})`);
    return;
  }

  if (cmd === 'backend-health') {
    const maxAttempts = Number.parseInt(process.env.OJ_BACKEND_READY_ATTEMPTS || '45', 10);
    const retryIntervalMs = Number.parseInt(process.env.OJ_BACKEND_READY_INTERVAL_MS || '1000', 10);
    const res = await waitForBackendHealth({ maxAttempts, retryIntervalMs });
    if (!res.ok) {
      console.error(`[oj-stack-check] ERROR: ${res.reason}`);
      process.exit(1);
    }
    console.log(`[oj-stack-check] Backend health check passed (attempts=${res.attempts})`);
    return;
  }

  if (cmd === 'check-host-ip') {
    const ip = process.argv[3];
    if (!ip) {
      console.error('[oj-stack-check] ERROR: Missing IP argument');
      process.exit(2);
    }
    process.exit(isHostIpAssigned(ip) ? 0 : 1);
  }

  console.error('Usage: oj-stack-check.js <runner-ready|backend-health|check-host-ip <ip>>');
  process.exit(2);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[oj-stack-check] ERROR: ${err?.message || 'Unexpected error'}`);
    process.exit(1);
  });
}

module.exports = {
  parseEnvFile,
  loadRunnerApiSecret,
  evaluateFreshRunnerStatus,
  waitForFreshRunner,
  evaluateBackendHealthPayload,
  waitForBackendHealth,
  isHostIpAssigned,
};
