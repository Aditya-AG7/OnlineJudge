const {
  BrokerClient,
  BrokerClientError,
  MAX_OUTPUT_DECODED_BYTES,
} = require('./brokerClient');
const { RESULT_STATUS } = require('./executionEngine');
const { getCompileLimits, getExecutionLimits, resolveResourceProfile } = require('./resourceLimits');
const {
  VERDICT,
  MAX_DIAGNOSTIC_FIELD_BYTES,
  MAX_EVAL_RESPONSE_BYTES,
  normalizeOutput,
  truncateUtf8Bytes,
} = require('./verdict');

const DEFAULT_BROKER_SOCKET_PATH = '/run/onlinejudge-broker/broker.sock';
const IPC_PHASE_TEARDOWN_ALLOWANCE_MS = 2000;
const BEGIN_JOB_TIMEOUT_MS = 5000;
const GET_STATUS_TIMEOUT_MS = 3000;
const FINISH_JOB_TIMEOUT_MS = 5000;
const CANCEL_JOB_TIMEOUT_MS = 10000;
const MAX_QUEUED_STATUS_WAITERS = 8;

const CLEANUP_LATCHING_ERROR_CODES = new Set([
  'ERR_CLEANUP_FAILED',
  'ERR_DURABILITY_FAILED',
  'ERR_UNCERTAIN_DURABILITY',
  'INTERNAL_ERROR',
  'NSJAIL_INTERNAL_FAILURE',
  'CGROUP_TELEMETRY_FAILED',
  'CGROUP_LIMIT_VERIFY_FAILED',
  'CGROUP_LIMIT_INIT_FAILED',
  'CGROUP_LIMIT_FILE_MISSING',
  'CGROUP_LIMIT_UNREADABLE',
  'CGROUP_LIMIT_MALFORMED',
  'CGROUP_LIMIT_WRITE_FAILED',
  'CGROUP_SERVICE_LIMITS_MISMATCH',
  'CGROUP_PROFILE_CONFLICT',
  'CGROUP_AZURE_SMALL_REQUIRES_EC2',
  'CGROUP_PARENT_TELEMETRY_MISSING',
  'CGROUP_PARENT_TELEMETRY_UNREADABLE',
  'CGROUP_PARENT_TELEMETRY_MALFORMED',
  'AGGREGATE_CGROUP_OOM',
  'DAEMON_CGROUP_OOM',
]);

function isCleanupLatchingErrorCode(code) {
  return typeof code === 'string' && CLEANUP_LATCHING_ERROR_CODES.has(code);
}

function classifyBrokerResponse(op, resp) {
  if (!resp || typeof resp !== 'object') {
    return {
      ok: false,
      code: 'ERR_INVALID_RESPONSE',
      message: `Malformed ${op} response from broker`,
      latchesCleanup: true,
    };
  }
  if (resp.ok === true) {
    return { ok: true, resp };
  }
  const code = resp.error?.code || 'INTERNAL_ERROR';
  const message = resp.error?.message || `Broker rejected ${op}`;
  return {
    ok: false,
    code,
    message,
    latchesCleanup: isCleanupLatchingErrorCode(code),
  };
}

function toPhaseOutcomeFromBroker(resp) {
  return {
    status: resp.status,
    stdout: Buffer.isBuffer(resp.stdout) ? resp.stdout.toString('utf8') : String(resp.stdout || ''),
    stderr: Buffer.isBuffer(resp.stderr) ? resp.stderr.toString('utf8') : String(resp.stderr || ''),
    durationMs: typeof resp.duration_ms === 'number' ? resp.duration_ms : 0,
    memoryPeakBytes:
      typeof resp.memory_peak_bytes === 'number' && Number.isFinite(resp.memory_peak_bytes)
        ? resp.memory_peak_bytes
        : null,
    outputBytes: typeof resp.output_bytes === 'number' ? resp.output_bytes : 0,
    outputTruncated: Boolean(resp.output_truncated),
    timedOut: Boolean(resp.timed_out),
    oomKilled: Boolean(resp.oom_killed),
    exitCode: resp.exit_code ?? null,
    signal: resp.signal ?? null,
    artifactVerified: Boolean(resp.artifact_verified),
  };
}

function buildBrokerLimits(executionLimitsOverride = {}) {
  if (!executionLimitsOverride || typeof executionLimitsOverride !== 'object') {
    return undefined;
  }
  const limits = {};
  if (Number.isInteger(executionLimitsOverride.deadlineMs)) {
    limits.deadline_ms = executionLimitsOverride.deadlineMs;
  } else if (Number.isInteger(executionLimitsOverride.deadline_ms)) {
    limits.deadline_ms = executionLimitsOverride.deadline_ms;
  }
  if (Number.isInteger(executionLimitsOverride.memoryBytes)) {
    limits.memory_bytes = executionLimitsOverride.memoryBytes;
  } else if (Number.isInteger(executionLimitsOverride.memory_bytes)) {
    limits.memory_bytes = executionLimitsOverride.memory_bytes;
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function computePhaseIpcTimeoutMs({
  phase,
  language,
  executionLimitsOverride = {},
  resourceProfile = 'azure-small',
  teardownAllowanceMs = IPC_PHASE_TEARDOWN_ALLOWANCE_MS,
}) {
  const effectiveProfile = resolveResourceProfile(resourceProfile || 'azure-small');
  const allowance =
    Number.isInteger(teardownAllowanceMs) && teardownAllowanceMs >= 0
      ? teardownAllowanceMs
      : IPC_PHASE_TEARDOWN_ALLOWANCE_MS;

  if (phase === 'compile') {
    const compileLimits = getCompileLimits({}, { resourceProfile: effectiveProfile });
    return compileLimits.deadlineMs + allowance;
  }
  const execOverride = {};
  if (Number.isInteger(executionLimitsOverride?.deadlineMs)) {
    execOverride.deadlineMs = executionLimitsOverride.deadlineMs;
  } else if (Number.isInteger(executionLimitsOverride?.deadline_ms)) {
    execOverride.deadlineMs = executionLimitsOverride.deadline_ms;
  }
  const execLimits = getExecutionLimits(language, execOverride, { resourceProfile: effectiveProfile });
  return execLimits.deadlineMs + allowance;
}

function createBrokerExecutionEngine(options = {}) {
  const socketPath =
    typeof options.socketPath === 'string' && options.socketPath.trim() !== ''
      ? options.socketPath.trim()
      : process.env.RUNNER_BROKER_SOCKET || DEFAULT_BROKER_SOCKET_PATH;

  const clientFactory =
    typeof options.clientFactory === 'function'
      ? options.clientFactory
      : (clientOpts) => new BrokerClient(clientOpts);

  const connectTimeoutMs = options.connectTimeoutMs;
  const handshakeTimeoutMs = options.handshakeTimeoutMs;
  const teardownAllowanceMs = options.phaseTeardownAllowanceMs ?? IPC_PHASE_TEARDOWN_ALLOWANCE_MS;
  const beginTimeoutMs = options.beginTimeoutMs ?? BEGIN_JOB_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? GET_STATUS_TIMEOUT_MS;
  const finishTimeoutMs = options.finishTimeoutMs ?? FINISH_JOB_TIMEOUT_MS;
  const cancelTimeoutMs = options.cancelTimeoutMs ?? CANCEL_JOB_TIMEOUT_MS;
  const maxOutputBytes =
    Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes > 0
      ? Math.min(options.maxOutputBytes, MAX_OUTPUT_DECODED_BYTES)
      : MAX_OUTPUT_DECODED_BYTES;

  let execClient = null;
  let ctrlClient = null;
  let connectPromise = null;
  let activeJobOp = null; // Protects connection/admission/execution/cleanup against overlap
  let brokerCleanupFailed = false;
  let brokerUncertain = false;
  let closed = false;

  // Bounded priority control-channel coordinator (priority 0 = cancel, 1 = status)
  let ctrlBusy = false;
  const ctrlCancelQueue = [];
  const ctrlStatusQueue = [];
  let coalescedStatusWaiters = null;
  let statusSessionGen = 0;

  function drainControlQueue() {
    if (ctrlBusy) return;
    const next = ctrlCancelQueue.shift() || ctrlStatusQueue.shift();
    if (!next) return;
    ctrlBusy = true;
    Promise.resolve()
      .then(() => next.fn())
      .then(next.resolve, next.reject)
      .finally(() => {
        ctrlBusy = false;
        drainControlQueue();
      });
  }

  function enqueueControlTask(priority, fn) {
    return new Promise((resolve, reject) => {
      if (priority === 0) {
        ctrlCancelQueue.push({ fn, resolve, reject });
      } else {
        if (ctrlStatusQueue.length >= MAX_QUEUED_STATUS_WAITERS) {
          reject(new BrokerClientError('ERR_REQUEST_IN_FLIGHT', 'Control status queue saturated'));
          return;
        }
        ctrlStatusQueue.push({ fn, resolve, reject });
      }
      drainControlQueue();
    });
  }

  async function closeConnections() {
    const c = ctrlClient;
    const e = execClient;
    ctrlClient = null;
    execClient = null;
    statusSessionGen += 1;
    coalescedStatusWaiters = null;
    await Promise.allSettled([
      c ? c.close() : Promise.resolve(),
      e ? e.close() : Promise.resolve(),
    ]);
  }

  async function ensureConnected() {
    if (closed) {
      throw new BrokerClientError('ERR_CLIENT_CLOSED', 'Broker execution engine is closed');
    }
    if (brokerUncertain || execClient?.uncertainActiveJob) {
      throw new BrokerClientError(
        'ERR_UNCERTAIN_ACTIVE_JOB',
        'Refusing to reconnect/resume after an uncertain mutating broker operation',
        { uncertain: true }
      );
    }
    if (
      execClient &&
      execClient.connected &&
      ctrlClient &&
      ctrlClient.connected &&
      execClient.sessionId &&
      ctrlClient.sessionId === execClient.sessionId
    ) {
      return { execClient, ctrlClient };
    }
    if (connectPromise) {
      return connectPromise;
    }

    connectPromise = (async () => {
      await closeConnections();
      if (closed) {
        throw new BrokerClientError('ERR_CLIENT_CLOSED', 'Broker execution engine closed before connect');
      }

      const nextExec = clientFactory({
        socketPath,
        channel: 'execution',
        handshake: true,
        connectTimeoutMs,
        handshakeTimeoutMs,
        responseTimeoutMs: finishTimeoutMs,
      });
      await nextExec.connect();

      if (closed) {
        await nextExec.close().catch(() => {});
        throw new BrokerClientError('ERR_CLIENT_CLOSED', 'Broker execution engine closed during connect');
      }

      const nextCtrl = clientFactory({
        socketPath,
        channel: 'control',
        handshake: true,
        sessionId: nextExec.sessionId,
        connectTimeoutMs,
        handshakeTimeoutMs,
        responseTimeoutMs: statusTimeoutMs,
      });
      try {
        await nextCtrl.connect();
      } catch (err) {
        await nextExec.close().catch(() => {});
        throw err;
      }

      if (closed) {
        await Promise.allSettled([nextCtrl.close(), nextExec.close()]);
        throw new BrokerClientError('ERR_CLIENT_CLOSED', 'Broker execution engine closed after connect');
      }

      execClient = nextExec;
      ctrlClient = nextCtrl;
      return { execClient, ctrlClient };
    })();

    try {
      return await connectPromise;
    } finally {
      connectPromise = null;
    }
  }

  async function runCoordinatedGetStatus(queryRequestId = null) {
    if (closed || brokerUncertain || execClient?.uncertainActiveJob) {
      return {
        brokerConnected: false,
        brokerReady: false,
        brokerState: null,
        cleanupFailed: brokerCleanupFailed || brokerUncertain,
        activeJobId: activeJobOp?.jobId || null,
        executionOwnerConnected: false,
        queryRequestStatus: 'unknown',
        error: brokerUncertain ? 'Uncertain broker state latched' : 'Broker execution engine closed',
      };
    }

    // Coalesce concurrent read-only status calls without distinct queryRequestId
    const canCoalesce = !queryRequestId;
    if (canCoalesce && coalescedStatusWaiters) {
      return coalescedStatusWaiters;
    }

    const expectedGen = statusSessionGen;
    const executeStatus = async () => {
      let targetCtrl = ctrlClient && ctrlClient.connected ? ctrlClient : null;
      if (!targetCtrl) {
        if (activeJobOp) {
          return {
            brokerConnected: Boolean(execClient?.connected),
            brokerReady: false,
            brokerState: null,
            cleanupFailed: brokerCleanupFailed,
            activeJobId: activeJobOp.jobId || null,
            executionOwnerConnected: Boolean(execClient?.connected),
            queryRequestStatus: 'unknown',
          };
        }
        try {
          const pair = await ensureConnected();
          targetCtrl = pair.ctrlClient;
        } catch (err) {
          return {
            brokerConnected: false,
            brokerReady: false,
            brokerState: null,
            cleanupFailed: brokerCleanupFailed,
            activeJobId: null,
            executionOwnerConnected: false,
            queryRequestStatus: 'unknown',
            error: err?.message || 'Failed connecting to native broker',
          };
        }
      }

      if (expectedGen !== statusSessionGen && !ctrlClient?.connected) {
        return {
          brokerConnected: false,
          brokerReady: false,
          brokerState: null,
          cleanupFailed: brokerCleanupFailed,
          activeJobId: activeJobOp?.jobId || null,
          executionOwnerConnected: false,
          queryRequestStatus: 'unknown',
          error: 'Status request invalidated by connection reset',
        };
      }

      try {
        const raw = await enqueueControlTask(1, () =>
          targetCtrl.getStatus({
            ...(typeof queryRequestId === 'string' && queryRequestId.length > 0 ? { queryRequestId } : {}),
            responseTimeoutMs: statusTimeoutMs,
          })
        );
        const checked = classifyBrokerResponse('get_status', raw);
        if (!checked.ok) {
          if (checked.latchesCleanup) {
            brokerCleanupFailed = true;
          }
          return {
            brokerConnected: true,
            brokerReady: false,
            brokerState: null,
            cleanupFailed: brokerCleanupFailed || checked.latchesCleanup,
            activeJobId: activeJobOp?.jobId || null,
            executionOwnerConnected: Boolean(execClient?.connected),
            queryRequestStatus: 'unknown',
            error: checked.message,
          };
        }
        const st = checked.resp;
        if (st.cleanup_failed) {
          brokerCleanupFailed = true;
        }
        return {
          brokerConnected: true,
          brokerReady: Boolean(st.ready),
          brokerState: st.state,
          cleanupFailed: Boolean(st.cleanup_failed) || brokerCleanupFailed,
          activeJobId: st.active_job_id ?? null,
          executionOwnerConnected: Boolean(st.execution_owner_connected),
          queryRequestStatus: st.query_request_status || 'unknown',
        };
      } catch (err) {
        if (err?.code === 'ERR_REQUEST_IN_FLIGHT') {
          return {
            brokerConnected: Boolean(execClient?.connected && ctrlClient?.connected),
            brokerReady: false,
            brokerState: activeJobOp ? 'EXECUTING' : null,
            cleanupFailed: brokerCleanupFailed,
            activeJobId: activeJobOp?.jobId || null,
            executionOwnerConnected: Boolean(execClient?.connected),
            queryRequestStatus: 'unknown',
          };
        }
        return {
          brokerConnected: false,
          brokerReady: false,
          brokerState: null,
          cleanupFailed: brokerCleanupFailed,
          activeJobId: activeJobOp?.jobId || null,
          executionOwnerConnected: false,
          queryRequestStatus: 'unknown',
          error: err?.message || 'Broker status query failed',
        };
      }
    };

    if (canCoalesce) {
      let tracked = null;
      tracked = executeStatus().finally(() => {
        if (coalescedStatusWaiters === tracked) {
          coalescedStatusWaiters = null;
        }
      });
      coalescedStatusWaiters = tracked;
      return tracked;
    }
    return executeStatus();
  }

  async function executeJob(params) {
    const {
      language,
      sourceCode,
      testCases = [],
      executionLimitsOverride = {},
      resourceProfile = 'azure-small',
      abortSignal = null,
      onCleanupStateChange = null,
      onJobAdmitted = null,
    } = params || {};

    if (activeJobOp) {
      return {
        status: RESULT_STATUS.INTERNAL_ERROR,
        compile: null,
        executions: [],
        cleanupFailed: false,
        resourceLimitFailed: false,
        brokerUnavailable: true,
        error: new Error('Broker execution engine already has an active job operation'),
      };
    }

    const op = {
      admissionPending: true,
      jobId: null,
      cancelled: Boolean(abortSignal?.aborted || closed),
      phaseRunning: false,
      cleanupInProgress: false,
      cleanupKind: null, // 'finish' | 'cancel' (selected synchronously at most once)
      cleanupPromise: null,
      terminalUncertain: false,
    };
    activeJobOp = op;

    const selectAndRunCleanup = (kind, fn) => {
      if (op.cleanupPromise) {
        return op.cleanupPromise;
      }
      op.cleanupKind = kind;
      op.cleanupPromise = Promise.resolve().then(fn);
      return op.cleanupPromise;
    };

    const triggerControlCancel = (reason = 'http_client_abort') => {
      op.cancelled = true;
      if (!op.jobId) {
        return null; // Never send cancel_job with unknown job ID
      }
      // If finish_job was already selected/started, await finish_job instead of sending competing cancel_job
      if (op.cleanupPromise) {
        return op.cleanupPromise;
      }
      return selectAndRunCleanup('cancel', () =>
        enqueueControlTask(0, async () => {
          if (!ctrlClient || !ctrlClient.connected) {
            throw new BrokerClientError('ERR_NOT_CONNECTED', 'Control channel unavailable for cancellation');
          }
          return ctrlClient.cancelJob({
            jobId: op.jobId,
            reason,
            responseTimeoutMs: cancelTimeoutMs,
          });
        })
      );
    };

    const onAbort = () => {
      const p = triggerControlCancel('http_client_abort');
      if (p) p.catch(() => {});
    };
    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const finishWithPreAdmissionRejection = (err, { brokerUnavailable = true, cleanupFailed = false, uncertainCompletion = false } = {}) => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      activeJobOp = null;
      return {
        status: RESULT_STATUS.INTERNAL_ERROR,
        compile: null,
        executions: [],
        cleanupFailed,
        resourceLimitFailed: cleanupFailed,
        uncertainCompletion,
        brokerUnavailable,
        error: err,
      };
    };

    try {
      if (op.cancelled) {
        return finishWithPreAdmissionRejection(
          new Error('Execution cancelled or engine closed before broker connection'),
          { brokerUnavailable: closed }
        );
      }

      let pair;
      try {
        pair = await ensureConnected();
      } catch (err) {
        if (err?.uncertain) {
          brokerUncertain = true;
          brokerCleanupFailed = true;
        }
        return finishWithPreAdmissionRejection(err, {
          brokerUnavailable: !err?.uncertain,
          cleanupFailed: Boolean(err?.uncertain),
          uncertainCompletion: Boolean(err?.uncertain),
        });
      }

      if (op.cancelled || closed) {
        return finishWithPreAdmissionRejection(
          new Error('Execution cancelled before pre-admission status check'),
          { brokerUnavailable: closed }
        );
      }

      const preStatus = await runCoordinatedGetStatus();
      if (!preStatus.brokerConnected) {
        await closeConnections();
        return finishWithPreAdmissionRejection(
          new Error(preStatus.error || 'Native broker disconnected before admission'),
          { brokerUnavailable: true }
        );
      }
      if (preStatus.cleanupFailed) {
        brokerCleanupFailed = true;
        return finishWithPreAdmissionRejection(
          new Error('Native broker reports latched cleanup failure'),
          { brokerUnavailable: true, cleanupFailed: true }
        );
      }
      if (!preStatus.brokerReady || preStatus.brokerState !== 'IDLE') {
        return finishWithPreAdmissionRejection(
          new Error(`Broker not ready for admission (ready=${preStatus.brokerReady}, state=${preStatus.brokerState})`),
          { brokerUnavailable: true }
        );
      }

      if (op.cancelled || closed) {
        return finishWithPreAdmissionRejection(
          new Error('Execution cancelled before begin_job'),
          { brokerUnavailable: closed }
        );
      }

      // Admission: begin_job
      const limits = buildBrokerLimits(executionLimitsOverride);
      let rawBegin;
      try {
        rawBegin = await pair.execClient.beginJob({
          language,
          sourceCode,
          limits,
          responseTimeoutMs: beginTimeoutMs,
        });
      } catch (err) {
        op.admissionPending = false;
        if (err?.uncertain) {
          brokerUncertain = true;
          brokerCleanupFailed = true;
          await closeConnections();
          return finishWithPreAdmissionRejection(err, {
            brokerUnavailable: false,
            cleanupFailed: true,
            uncertainCompletion: true,
          });
        }
        await closeConnections();
        return finishWithPreAdmissionRejection(err, { brokerUnavailable: true });
      }

      op.admissionPending = false;
      const beginChecked = classifyBrokerResponse('begin_job', rawBegin);
      if (!beginChecked.ok) {
        if (beginChecked.latchesCleanup) {
          brokerCleanupFailed = true;
          return finishWithPreAdmissionRejection(
            new BrokerClientError(beginChecked.code, beginChecked.message),
            { brokerUnavailable: true, cleanupFailed: true }
          );
        }
        return finishWithPreAdmissionRejection(
          new BrokerClientError(beginChecked.code, beginChecked.message),
          { brokerUnavailable: true }
        );
      }

      const beginResp = beginChecked.resp;
      op.jobId = beginResp.job_id;
      if (typeof onJobAdmitted === 'function') {
        onJobAdmitted(op.jobId);
      }

      let compileOutcome = null;
      const executionOutcomes = [];
      let phaseInfraError = null;
      let uncertain = false;
      let cleanupFailed = false;

      // If cancelled while begin_job was in flight, do NOT launch compile/execute; cancel immediately
      if (op.cancelled || closed) {
        triggerControlCancel(closed ? 'runner_shutdown' : 'http_client_abort');
      } else {
        try {
          if (beginResp.requires_compile) {
            if (!ctrlClient || !ctrlClient.connected) {
              phaseInfraError = new BrokerClientError(
                'ERR_NOT_CONNECTED',
                'Control channel disconnected before compilation phase'
              );
            } else {
              op.phaseRunning = true;
            const compileTimeoutMs = computePhaseIpcTimeoutMs({
              phase: 'compile',
              language,
              resourceProfile,
              teardownAllowanceMs,
            });
            const rawComp = await pair.execClient.runPhase({
              jobId: op.jobId,
              phase: 'compile',
              maxOutputBytes,
              responseTimeoutMs: compileTimeoutMs,
            });
            op.phaseRunning = false;
            const compChecked = classifyBrokerResponse('run_phase(compile)', rawComp);
              if (!compChecked.ok) {
                phaseInfraError = new BrokerClientError(compChecked.code, compChecked.message);
                if (compChecked.latchesCleanup) {
                  cleanupFailed = true;
                }
              } else {
                compileOutcome = toPhaseOutcomeFromBroker(compChecked.resp);
                if (compileOutcome.status === RESULT_STATUS.SUCCESS && !compileOutcome.artifactVerified) {
                  phaseInfraError = new BrokerClientError(
                    'ERR_ARTIFACT_VERIFICATION_FAILED',
                    'Compilation succeeded without verified artifact confirmation'
                  );
                  cleanupFailed = true;
                }
              }
            }
          }

          const canExecute =
            !phaseInfraError &&
            !op.cancelled &&
            !closed &&
            (!beginResp.requires_compile ||
              (compileOutcome &&
                compileOutcome.status === RESULT_STATUS.SUCCESS &&
                compileOutcome.artifactVerified === true));

          if (canExecute) {
            const execTimeoutMs = computePhaseIpcTimeoutMs({
              phase: 'execute',
              language,
              executionLimitsOverride,
              resourceProfile,
              teardownAllowanceMs,
            });

            // Track remaining evaluation response budget incrementally to bound runner RSS
            const isEvaluation = testCases.some((tc) => tc && tc.expected_output !== undefined);
            let remainingEvalBytes = MAX_EVAL_RESPONSE_BYTES - 2048;

            for (let i = 0; i < testCases.length; i += 1) {
              if (op.cancelled || closed) {
                break;
              }
              if (!ctrlClient || !ctrlClient.connected) {
                phaseInfraError = new BrokerClientError(
                  'ERR_NOT_CONNECTED',
                  'Control channel disconnected during execution'
                );
                break;
              }
              const tc = testCases[i];
              const stdinBuf = Buffer.isBuffer(tc.stdin)
                ? tc.stdin
                : Buffer.from(String(tc.stdin ?? ''), 'utf8');

              op.phaseRunning = true;
              let rawEx = await pair.execClient.runPhase({
                jobId: op.jobId,
                phase: 'execute',
                phaseIndex: i,
                stdin: stdinBuf,
                maxOutputBytes,
                responseTimeoutMs: execTimeoutMs,
              });
              op.phaseRunning = false;

              const exChecked = classifyBrokerResponse('run_phase(execute)', rawEx);
              if (!exChecked.ok) {
                phaseInfraError = new BrokerClientError(exChecked.code, exChecked.message);
                if (exChecked.latchesCleanup) {
                  cleanupFailed = true;
                }
                break;
              }

              const exResp = exChecked.resp;
              if (isEvaluation && tc.expected_output !== undefined) {
                // Immediate comparison + release raw stdout/stderr buffers before next testcase
                let stdoutStr = Buffer.isBuffer(exResp.stdout)
                  ? exResp.stdout.toString('utf8')
                  : String(exResp.stdout || '');
                let precomputedStatus = exResp.status;
                if (exResp.status === RESULT_STATUS.SUCCESS) {
                  precomputedStatus =
                    normalizeOutput(stdoutStr) === normalizeOutput(tc.expected_output)
                      ? VERDICT.ACCEPTED
                      : VERDICT.WRONG_ANSWER;
                }
                stdoutStr = '';
                exResp.stdout = null;

                let retainedStderr = '';
                if (tc.is_sample && exResp.stderr) {
                  const rawStderr = Buffer.isBuffer(exResp.stderr)
                    ? exResp.stderr.toString('utf8')
                    : String(exResp.stderr || '');
                  const reserve = (testCases.length - i - 1) * 200;
                  const avail = Math.max(0, Math.floor((remainingEvalBytes - 200 - reserve) / 2));
                  const cap = Math.min(MAX_DIAGNOSTIC_FIELD_BYTES, avail);
                  if (cap > 0) {
                    retainedStderr = truncateUtf8Bytes(rawStderr, cap);
                  }
                }
                exResp.stderr = null;
                remainingEvalBytes -= 200 + Buffer.byteLength(retainedStderr, 'utf8');

                executionOutcomes.push({
                  id: tc.id,
                  status: exResp.status,
                  precomputedStatus,
                  stdout: '',
                  stderr: retainedStderr,
                  durationMs: typeof exResp.duration_ms === 'number' ? exResp.duration_ms : 0,
                  memoryPeakBytes:
                    typeof exResp.memory_peak_bytes === 'number' && Number.isFinite(exResp.memory_peak_bytes)
                      ? exResp.memory_peak_bytes
                      : null,
                  outputTruncated: Boolean(exResp.output_truncated),
                  timedOut: Boolean(exResp.timed_out),
                  oomKilled: Boolean(exResp.oom_killed),
                });
              } else {
                executionOutcomes.push({
                  id: tc.id,
                  ...toPhaseOutcomeFromBroker(exResp),
                });
              }
              rawEx = null;
            }
          }
        } catch (err) {
          op.phaseRunning = false;
          phaseInfraError = err;
          if (err?.uncertain) {
            uncertain = true;
            brokerUncertain = true;
          }
        }
      }

      // Single coordinated cleanup path (finish_job OR cancel_job, selected synchronously at most once)
      op.cleanupInProgress = true;
      if (typeof onCleanupStateChange === 'function') {
        onCleanupStateChange(true);
      }
      try {
        if (op.cleanupPromise) {
          try {
            const rawCleanup = await op.cleanupPromise;
            const checked = classifyBrokerResponse(
              op.cleanupKind === 'cancel' ? 'cancel_job' : 'finish_job',
              rawCleanup
            );
            const okClean = op.cleanupKind === 'cancel'
              ? (checked.ok && checked.resp.cancelled)
              : (checked.ok && checked.resp.cleaned_up && checked.resp.state === 'IDLE');
            if (!okClean) {
              cleanupFailed = true;
            }
          } catch (err) {
            cleanupFailed = true;
            if (err?.uncertain) {
              uncertain = true;
              brokerUncertain = true;
            }
          }
        } else if (!uncertain) {
          try {
            const rawFin = await selectAndRunCleanup('finish', () =>
              pair.execClient.finishJob({
                jobId: op.jobId,
                responseTimeoutMs: finishTimeoutMs,
              })
            );
            const finChecked = classifyBrokerResponse('finish_job', rawFin);
            if (!finChecked.ok || !finChecked.resp.cleaned_up || finChecked.resp.state !== 'IDLE') {
              cleanupFailed = true;
            }
          } catch (err) {
            cleanupFailed = true;
            if (err?.uncertain) {
              uncertain = true;
              brokerUncertain = true;
            }
          }
        } else {
          cleanupFailed = true;
        }
      } finally {
        op.cleanupInProgress = false;
        if (typeof onCleanupStateChange === 'function') {
          onCleanupStateChange(false);
        }
      }

      if (cleanupFailed || uncertain) {
        brokerCleanupFailed = true;
        op.terminalUncertain = true;
        await closeConnections();
        return {
          status: RESULT_STATUS.INTERNAL_ERROR,
          compile: compileOutcome,
          executions: executionOutcomes,
          cleanupFailed: true,
          resourceLimitFailed: true,
          uncertainCompletion: uncertain,
          error: phaseInfraError || new Error('Broker job cleanup could not be confirmed'),
        };
      }

      if (phaseInfraError || op.cancelled || abortSignal?.aborted) {
        return {
          status: RESULT_STATUS.INTERNAL_ERROR,
          compile: compileOutcome,
          executions: executionOutcomes,
          cleanupFailed: false,
          resourceLimitFailed: false,
          error: phaseInfraError || new Error('Execution cancelled'),
        };
      }

      const overallStatus =
        compileOutcome && compileOutcome.status !== RESULT_STATUS.SUCCESS
          ? compileOutcome.status
          : executionOutcomes[0]?.status || RESULT_STATUS.SUCCESS;

      return {
        status: overallStatus,
        compile: compileOutcome,
        executions: executionOutcomes,
        cleanupFailed: false,
        resourceLimitFailed: false,
      };
    } finally {
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      if (activeJobOp === op) {
        activeJobOp = null;
      }
    }
  }

  async function shutdown({ drainTimeoutMs = 15_000 } = {}) {
    closed = true;
    let shutdownOk = true;
    let shutdownReason = null;

    if (connectPromise) {
      await connectPromise.catch(() => {});
    }

    if (activeJobOp) {
      const trackedOp = activeJobOp;
      trackedOp.cancelled = true;
      if (trackedOp.jobId && !trackedOp.cleanupPromise) {
        if (ctrlClient && ctrlClient.connected) {
          trackedOp.cleanupKind = 'cancel';
          trackedOp.cleanupPromise = enqueueControlTask(0, () =>
            ctrlClient.cancelJob({
              jobId: trackedOp.jobId,
              reason: 'runner_shutdown',
              responseTimeoutMs: cancelTimeoutMs,
            })
          );
        } else {
          shutdownOk = false;
          brokerCleanupFailed = true;
          shutdownReason = 'Control channel unavailable to cancel admitted job during shutdown';
        }
      }
      if (trackedOp.cleanupPromise) {
        let timedOut = false;
        const cleanupResult = await Promise.race([
          trackedOp.cleanupPromise
            .then((resp) => ({ settled: true, resp }))
            .catch((err) => ({ settled: true, err })),
          new Promise((resolve) => {
            const t = setTimeout(() => {
              timedOut = true;
              resolve({ settled: false });
            }, drainTimeoutMs);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
        if (timedOut || !cleanupResult.settled) {
          shutdownOk = false;
          brokerCleanupFailed = true;
          shutdownReason = 'Timed out waiting for broker cleanup during shutdown';
        } else if (cleanupResult.err) {
          shutdownOk = false;
          brokerCleanupFailed = true;
          if (cleanupResult.err?.uncertain) brokerUncertain = true;
          shutdownReason = cleanupResult.err?.message || 'Broker cleanup failed during shutdown';
        } else {
          const opName = trackedOp.cleanupKind === 'cancel' ? 'cancel_job' : 'finish_job';
          const checked = classifyBrokerResponse(opName, cleanupResult.resp);
          const cleanConfirmed = trackedOp.cleanupKind === 'cancel'
            ? (checked.ok && checked.resp.cancelled)
            : (checked.ok && checked.resp.cleaned_up && checked.resp.state === 'IDLE');
          if (!cleanConfirmed) {
            shutdownOk = false;
            brokerCleanupFailed = true;
            shutdownReason = checked.message || `Broker ${opName} was not confirmed during shutdown`;
          }
        }
      } else if (trackedOp.admissionPending) {
        shutdownOk = false;
        brokerCleanupFailed = true;
        shutdownReason = 'Shutdown occurred while broker admission was still pending';
      }
    }

    await closeConnections();
    if (brokerCleanupFailed || brokerUncertain) {
      shutdownOk = false;
      shutdownReason = shutdownReason || 'Broker cleanup failure or uncertain state latched';
    }
    return {
      ok: shutdownOk,
      cleanupFailed: brokerCleanupFailed || brokerUncertain,
      reason: shutdownReason,
    };
  }

  return {
    executeJob,
    getBrokerStatus: ({ queryRequestId = null } = {}) => runCoordinatedGetStatus(queryRequestId),
    shutdown,
    isBrokerCleanupFailed: () => brokerCleanupFailed || brokerUncertain,
  };
}

module.exports = {
  DEFAULT_BROKER_SOCKET_PATH,
  IPC_PHASE_TEARDOWN_ALLOWANCE_MS,
  BEGIN_JOB_TIMEOUT_MS,
  GET_STATUS_TIMEOUT_MS,
  FINISH_JOB_TIMEOUT_MS,
  CANCEL_JOB_TIMEOUT_MS,
  classifyBrokerResponse,
  computePhaseIpcTimeoutMs,
  createBrokerExecutionEngine,
  toPhaseOutcomeFromBroker,
  buildBrokerLimits,
};
