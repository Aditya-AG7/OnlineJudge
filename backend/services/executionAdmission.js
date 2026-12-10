class AdmissionError extends Error {
  constructor({ statusCode = 503, code = 'ADMISSION_DENIED', message, retryAfterSeconds = null }) {
    super(message);
    this.name = 'AdmissionError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function isRunnerCleanlyIdle(statusObj) {
  return Boolean(
    statusObj &&
    statusObj.status === 'ok' &&
    statusObj.active_jobs === 0 &&
    statusObj.cleanup_pending === false &&
    statusObj.cleanup_failed === false &&
    statusObj.accepting_jobs === true
  );
}

function isCleanCoordinatedStartup(statusObj) {
  return Boolean(
    isRunnerCleanlyIdle(statusObj) &&
    statusObj.startup_cleanup_verified === true &&
    statusObj.jobs_started === 0
  );
}

function createExecutionAdmission({
  maxConcurrentJobs = 1,
  maxQueueSize = 3,
  queueTimeoutMs = 15_000,
  maxPerUserOutstanding = 1,
  recoveryPollIntervalMs = 250,
  recoveryMaxAttempts = 40,
  checkRunnerStatus = null,
} = {}) {
  let activeExecution = 0;
  let activeFormat = 0;
  let runnerUncertain = false;
  let interventionRequired = false;
  let shuttingDown = false;
  let recoveryInProgress = false;
  let recoveryTimer = null;
  let recoveryGeneration = 0;
  let lastRecoveryReason = null;
  let boundRunnerInstanceId = null;

  const queue = [];
  const userOutstanding = new Map();

  function normalizeUserKey(userId) {
    if (userId === undefined || userId === null || String(userId).trim() === '') {
      return 'anonymous';
    }
    return String(userId);
  }

  function incrementUser(userKey) {
    userOutstanding.set(userKey, (userOutstanding.get(userKey) || 0) + 1);
  }

  function decrementUser(userKey) {
    const current = userOutstanding.get(userKey) || 0;
    if (current <= 1) {
      userOutstanding.delete(userKey);
    } else {
      userOutstanding.set(userKey, current - 1);
    }
  }

  function canDispatchExecution() {
    return (
      !shuttingDown &&
      !runnerUncertain &&
      !interventionRequired &&
      activeExecution < maxConcurrentJobs &&
      activeFormat === 0
    );
  }

  function removeQueuedEntry(entry) {
    const idx = queue.indexOf(entry);
    if (idx !== -1) {
      queue.splice(idx, 1);
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.abortSignal && entry.onAbort) {
      entry.abortSignal.removeEventListener('abort', entry.onAbort);
    }
  }

  function rejectQueuedEntries({ statusCode, code, message, retryAfterSeconds }) {
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.abortSignal && entry.onAbort) {
        entry.abortSignal.removeEventListener('abort', entry.onAbort);
      }
      if (!entry.settled) {
        entry.settled = true;
        decrementUser(entry.userKey);
        entry.reject(
          new AdmissionError({
            statusCode,
            code,
            message,
            retryAfterSeconds,
          })
        );
      }
    }
  }

  function enterInterventionRequired(reason) {
    interventionRequired = true;
    runnerUncertain = true;
    recoveryInProgress = false;
    lastRecoveryReason = reason;
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    console.error(`CRITICAL: ${reason}`);
    rejectQueuedEntries({
      statusCode: 503,
      code: 'RUNNER_INTERVENTION_REQUIRED',
      message: 'Execution service requires operator intervention before accepting new requests.',
      retryAfterSeconds: 30,
    });
  }

  function makeLease(userKey) {
    let released = false;

    return {
      release({ uncertainCompletion = false, requestId = null } = {}) {
        if (released) {
          return;
        }
        released = true;

        if (!uncertainCompletion) {
          if (activeExecution > 0) {
            activeExecution -= 1;
          }
          decrementUser(userKey);
          drainQueue();
          return;
        }

        // Fail closed: retain execution slot and block new executions + formatting
        // until authenticated runner status confirms terminal lifecycle state + clean idleness.
        runnerUncertain = true;
        decrementUser(userKey);
        startUncertainRequestRecovery({ requestId, reason: 'Uncertain execution completion' });
      },
    };
  }

  function startUncertainRequestRecovery({ requestId = null, reason = 'Uncertain runner state' } = {}) {
    if (shuttingDown || interventionRequired || recoveryInProgress) {
      return;
    }

    runnerUncertain = true;
    lastRecoveryReason = reason;

    if (typeof requestId !== 'string' || requestId.trim() === '') {
      enterInterventionRequired(
        'Uncertain execution completion missing request ID; operator intervention required.'
      );
      return;
    }

    if (typeof checkRunnerStatus !== 'function') {
      enterInterventionRequired('Runner status endpoint client is unavailable; cannot confirm recovery.');
      return;
    }

    const normalizedRequestId = requestId.trim();
    recoveryInProgress = true;
    const generation = ++recoveryGeneration;
    let attempts = 0;
    const pollInterval = Number.isInteger(recoveryPollIntervalMs) && recoveryPollIntervalMs >= 10
      ? recoveryPollIntervalMs
      : 250;
    const maxAttempts = Number.isInteger(recoveryMaxAttempts) && recoveryMaxAttempts >= 1
      ? recoveryMaxAttempts
      : 40;

    const scheduleNextPoll = (delayMs) => {
      if (shuttingDown || generation !== recoveryGeneration || interventionRequired) {
        recoveryInProgress = false;
        return;
      }
      recoveryTimer = setTimeout(pollOnce, delayMs);
      if (typeof recoveryTimer.unref === 'function') {
        recoveryTimer.unref();
      }
    };

    const pollOnce = async () => {
      recoveryTimer = null;
      if (shuttingDown || generation !== recoveryGeneration) {
        recoveryInProgress = false;
        return;
      }

      attempts += 1;
      let statusObj = null;
      try {
        statusObj = await checkRunnerStatus({ requestId: normalizedRequestId });
      } catch {
        statusObj = null;
      }

      if (shuttingDown || generation !== recoveryGeneration) {
        recoveryInProgress = false;
        return;
      }

      if (
        statusObj &&
        (statusObj.cleanup_failed === true || statusObj.recent_request_status === 'cleanup_failed')
      ) {
        enterInterventionRequired('Runner reported sandbox cleanup failure; operator intervention required.');
        return;
      }

      if (
        boundRunnerInstanceId &&
        statusObj?.runner_instance_id &&
        statusObj.runner_instance_id !== boundRunnerInstanceId
      ) {
        enterInterventionRequired(
          'Runner instance restarted unexpectedly during uncertain recovery; coordinated restart required.'
        );
        return;
      }

      const reqStatus = statusObj ? (statusObj.recent_request_status || 'unknown') : 'unknown';
      const terminalConfirmed = reqStatus === 'completed' || reqStatus === 'rejected';

      if (
        terminalConfirmed &&
        isRunnerCleanlyIdle(statusObj) &&
        statusObj.startup_cleanup_verified !== false
      ) {
        if (activeExecution > 0) {
          activeExecution -= 1;
        }
        runnerUncertain = false;
        interventionRequired = false;
        recoveryInProgress = false;
        lastRecoveryReason = null;
        drainQueue();
        return;
      }

      // 'active', 'unknown', or busy/unverified runner never clears runnerUncertain;
      // continue bounded polling up to maxAttempts, then latch interventionRequired.
      if (attempts >= maxAttempts) {
        enterInterventionRequired(
          `Runner recovery could not confirm terminal state for request "${normalizedRequestId}" within ${maxAttempts} probes (last status: ${reqStatus}); operator intervention required.`
        );
        return;
      }

      scheduleNextPoll(pollInterval);
    };

    scheduleNextPoll(Math.min(pollInterval, 50));
  }

  function startStartupCleanSync({ reason = 'Waiting for clean runner startup verification' } = {}) {
    if (shuttingDown || interventionRequired || recoveryInProgress) {
      return;
    }

    runnerUncertain = true;
    lastRecoveryReason = reason;
    recoveryInProgress = true;
    const generation = ++recoveryGeneration;
    let attempts = 0;
    const pollInterval = Number.isInteger(recoveryPollIntervalMs) && recoveryPollIntervalMs >= 10
      ? recoveryPollIntervalMs
      : 250;
    const maxAttempts = Number.isInteger(recoveryMaxAttempts) && recoveryMaxAttempts >= 1
      ? recoveryMaxAttempts
      : 40;

    const scheduleNextPoll = (delayMs) => {
      if (shuttingDown || generation !== recoveryGeneration || interventionRequired) {
        recoveryInProgress = false;
        return;
      }
      recoveryTimer = setTimeout(pollOnce, delayMs);
      if (typeof recoveryTimer.unref === 'function') {
        recoveryTimer.unref();
      }
    };

    const pollOnce = async () => {
      recoveryTimer = null;
      if (shuttingDown || generation !== recoveryGeneration) {
        recoveryInProgress = false;
        return;
      }

      attempts += 1;
      let statusObj = null;
      try {
        statusObj = await checkRunnerStatus({ requestId: null });
      } catch {
        statusObj = null;
      }

      if (shuttingDown || generation !== recoveryGeneration) {
        recoveryInProgress = false;
        return;
      }

      if (statusObj) {
        if (statusObj.cleanup_failed === true) {
          enterInterventionRequired('Runner reported sandbox cleanup failure during startup sync.');
          return;
        }
        if (
          (Number.isInteger(statusObj.jobs_started) && statusObj.jobs_started > 0) ||
          statusObj.active_jobs > 0 ||
          statusObj.cleanup_pending === true
        ) {
          enterInterventionRequired(
            'Independent backend restart detected active or prior runner execution state; coordinated backend/runner restart and host cleanup verification required.'
          );
          return;
        }
        if (isCleanCoordinatedStartup(statusObj)) {
          boundRunnerInstanceId = statusObj.runner_instance_id || null;
          runnerUncertain = false;
          interventionRequired = false;
          recoveryInProgress = false;
          lastRecoveryReason = null;
          drainQueue();
          return;
        }
      }

      if (attempts >= maxAttempts) {
        enterInterventionRequired(
          `Coordinated clean runner startup was not verified within ${maxAttempts} probes; execution and formatting remain fail-closed.`
        );
        return;
      }

      scheduleNextPoll(pollInterval);
    };

    scheduleNextPoll(Math.min(pollInterval, 50));
  }

  async function verifyStartupRunnerState({ requestId = null } = {}) {
    if (shuttingDown || interventionRequired) {
      return { ready: false, state: 'unavailable' };
    }

    if (typeof checkRunnerStatus !== 'function') {
      enterInterventionRequired('Runner status endpoint client is unavailable on startup.');
      return { ready: false, state: 'intervention_required' };
    }

    let statusObj = null;
    try {
      statusObj = await checkRunnerStatus({ requestId });
    } catch {
      statusObj = null;
    }

    if (statusObj && statusObj.cleanup_failed === true) {
      enterInterventionRequired('Runner reported pre-existing sandbox cleanup failure on startup.');
      return { ready: false, state: 'intervention_required' };
    }

    if (
      statusObj &&
      ((Number.isInteger(statusObj.jobs_started) && statusObj.jobs_started > 0) ||
        statusObj.active_jobs > 0 ||
        statusObj.cleanup_pending === true)
    ) {
      enterInterventionRequired(
        'Independent backend restart detected active or prior runner execution state; coordinated backend/runner restart and host cleanup verification required.'
      );
      return { ready: false, state: 'intervention_required' };
    }

    if (isCleanCoordinatedStartup(statusObj)) {
      boundRunnerInstanceId = statusObj.runner_instance_id || null;
      return { ready: true, state: 'clean_startup' };
    }

    // Runner may still be starting or completing Linux cgroup/workspace verification;
    // keep execution & formatting blocked until verified clean startup (jobs_started === 0) succeeds.
    startStartupCleanSync({
      reason: 'Awaiting coordinated clean runner startup and host cleanup verification',
    });
    return { ready: false, state: 'awaiting_clean_startup' };
  }

  function drainQueue() {
    while (queue.length > 0 && canDispatchExecution()) {
      const next = queue.shift();
      if (next.timer) {
        clearTimeout(next.timer);
        next.timer = null;
      }
      if (next.abortSignal && next.onAbort) {
        next.abortSignal.removeEventListener('abort', next.onAbort);
      }

      if (next.settled) {
        continue;
      }
      next.settled = true;

      if (next.abortSignal && next.abortSignal.aborted) {
        decrementUser(next.userKey);
        next.reject(
          new AdmissionError({
            statusCode: 499,
            code: 'QUEUE_CANCELLED',
            message: 'Execution request cancelled while waiting in queue',
          })
        );
        continue;
      }

      activeExecution += 1;
      next.resolve(makeLease(next.userKey));
    }
  }

  function acquireExecution({ userId, abortSignal = null } = {}) {
    if (shuttingDown) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 503,
          code: 'SHUTTING_DOWN',
          message: 'Server is shutting down and not accepting new execution requests',
          retryAfterSeconds: 1,
        })
      );
    }

    if (interventionRequired) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 503,
          code: 'RUNNER_INTERVENTION_REQUIRED',
          message: 'Execution service requires operator intervention before accepting new requests.',
          retryAfterSeconds: 30,
        })
      );
    }

    if (runnerUncertain) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 503,
          code: 'RUNNER_RECOVERING',
          message: 'Execution service is verifying runner sandbox recovery. Please try again shortly.',
          retryAfterSeconds: 2,
        })
      );
    }

    if (abortSignal && abortSignal.aborted) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 499,
          code: 'REQUEST_ABORTED',
          message: 'Execution request was cancelled',
        })
      );
    }

    const userKey = normalizeUserKey(userId);
    const currentUserCount = userOutstanding.get(userKey) || 0;
    if (currentUserCount >= maxPerUserOutstanding) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 429,
          code: 'USER_OUTSTANDING_LIMIT',
          message: 'You already have an active or queued execution request. Please wait for it to finish.',
        })
      );
    }

    if (canDispatchExecution() && queue.length === 0) {
      activeExecution += 1;
      incrementUser(userKey);
      return Promise.resolve(makeLease(userKey));
    }

    if (queue.length >= maxQueueSize) {
      return Promise.reject(
        new AdmissionError({
          statusCode: 503,
          code: 'QUEUE_FULL',
          message: 'Execution queue is full. Please try again shortly.',
          retryAfterSeconds: 2,
        })
      );
    }

    incrementUser(userKey);

    return new Promise((resolve, reject) => {
      const entry = {
        userKey,
        resolve,
        reject,
        abortSignal,
        timer: null,
        onAbort: null,
        settled: false,
      };

      entry.onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        removeQueuedEntry(entry);
        decrementUser(userKey);
        reject(
          new AdmissionError({
            statusCode: 499,
            code: 'QUEUE_CANCELLED',
            message: 'Execution request cancelled while waiting in queue',
          })
        );
      };

      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        removeQueuedEntry(entry);
        decrementUser(userKey);
        reject(
          new AdmissionError({
            statusCode: 503,
            code: 'QUEUE_TIMEOUT',
            message: 'Execution queue wait timeout exceeded. Please try again.',
            retryAfterSeconds: 2,
          })
        );
      }, queueTimeoutMs);

      if (abortSignal) {
        abortSignal.addEventListener('abort', entry.onAbort, { once: true });
      }

      queue.push(entry);
    });
  }

  function tryAcquireFormat() {
    if (shuttingDown || runnerUncertain || interventionRequired || activeExecution > 0 || activeFormat >= 1) {
      return false;
    }
    activeFormat += 1;
    return true;
  }

  function releaseFormat() {
    if (activeFormat > 0) {
      activeFormat -= 1;
    }
    drainQueue();
  }

  function beginShutdown() {
    shuttingDown = true;
    recoveryGeneration += 1;
    recoveryInProgress = false;
    rejectQueuedEntries({
      statusCode: 503,
      code: 'SHUTTING_DOWN',
      message: 'Server is shutting down',
      retryAfterSeconds: 1,
    });
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  }

  function getStats() {
    return {
      activeExecutionJobs: activeExecution,
      activeFormatJobs: activeFormat,
      queuedExecutionJobs: queue.length,
      runnerUncertain,
      interventionRequired,
      recoveryInProgress,
      lastRecoveryReason,
      boundRunnerInstanceId,
      shuttingDown,
      outstandingUsersCount: userOutstanding.size,
    };
  }

  return {
    acquireExecution,
    verifyStartupRunnerState,
    tryAcquireFormat,
    releaseFormat,
    createFormatLimiterAdapter() {
      return {
        tryAcquire: tryAcquireFormat,
        release: releaseFormat,
        get activeCount() {
          return activeFormat;
        },
        get maxLimit() {
          return 1;
        },
      };
    },
    beginShutdown,
    getStats,
  };
}

module.exports = {
  AdmissionError,
  isRunnerCleanlyIdle,
  isCleanCoordinatedStartup,
  createExecutionAdmission,
};
