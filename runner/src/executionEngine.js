const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getLanguageConfig } = require('./languages');
const {
  getExecutionLimits,
  getCompileLimits,
  resolveResourceProfile,
} = require('./resourceLimits');
const { normalizeOutput, truncateUtf8Bytes } = require('./output');
const {
  createJobWorkspace,
  cleanupJobWorkspace,
  validateJobId,
} = require('./workspace');
const {
  DEFAULT_MAX_OUTPUT_BYTES,
  runSandboxedJob,
} = require('./sandboxRunner');
const { verifyJobCgroupsRemoved } = require('./cgroups');

const MAX_JOB_DEADLINE_MS = 600_000;
const DEFAULT_JOB_DEADLINE_MS = 180_000;
const JOB_BASE_OVERHEAD_MS = 1_000;
const JOB_PER_TEST_OVERHEAD_MS = 500;
const MAX_DIAGNOSTIC_FIELD_BYTES = 8 * 1024;

function getDefaultMaxJobDeadlineMs(raw = process.env.RUNNER_MAX_JOB_DEADLINE_MS) {
  if (raw === undefined || raw === '') {
    return DEFAULT_JOB_DEADLINE_MS;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(parsed) || parsed < 10_000 || parsed > MAX_JOB_DEADLINE_MS) {
    return DEFAULT_JOB_DEADLINE_MS;
  }
  return parsed;
}

function computeRunnerJobDeadlineMs({
  language,
  testCaseCount = 1,
  compileLimitsOverride = {},
  executionLimitsOverride = {},
  resourceProfile,
}) {
  const langConfig = getLanguageConfig(language, { resourceProfile });
  const compileMs = langConfig.requiresCompile
    ? getCompileLimits(compileLimitsOverride, { resourceProfile }).deadlineMs
    : 0;
  const execMs = getExecutionLimits(language, executionLimitsOverride, { resourceProfile }).deadlineMs;
  const count = Math.max(1, Number.isInteger(testCaseCount) ? testCaseCount : 1);
  return compileMs + count * execMs + JOB_BASE_OVERHEAD_MS + count * JOB_PER_TEST_OVERHEAD_MS;
}

const RESOURCE_INFRASTRUCTURE_FAILURE_CODES = new Set([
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

function isResourceInfrastructureFailureCode(code) {
  return typeof code === 'string' && RESOURCE_INFRASTRUCTURE_FAILURE_CODES.has(code);
}

function isCleanupFailureError(err) {
  if (!err || typeof err.code !== 'string') {
    return false;
  }
  return (
    err.code === 'CGROUP_CLEANUP_TIMEOUT' ||
    err.code === 'CGROUP_RMDIR_FAILED' ||
    err.code === 'WORKSPACE_CLEANUP_FAILED'
  );
}

const RESULT_STATUS = Object.freeze({
  SUCCESS: 'Success',
  COMPILE_ERROR: 'CompileError',
  COMPILATION_TIMEOUT: 'CompilationTimeout',
  COMPILATION_RESOURCE_LIMIT_EXCEEDED: 'CompilationResourceLimitExceeded',
  TIME_LIMIT_EXCEEDED: 'TimeLimitExceeded',
  MEMORY_LIMIT_EXCEEDED: 'MemoryLimitExceeded',
  OUTPUT_LIMIT_EXCEEDED: 'OutputLimitExceeded',
  RUNTIME_ERROR: 'RuntimeError',
  INTERNAL_ERROR: 'InternalError',
});

function buildPhaseCgroupId(jobId, suffix) {
  const combined = `${jobId}-${suffix}`;
  if (combined.length <= 64) {
    return combined;
  }
  const digest = crypto
    .createHash('sha256')
    .update(jobId)
    .digest('hex')
    .slice(0, 12);
  const maxPrefixLen = Math.max(1, 64 - suffix.length - digest.length - 2);
  return `${jobId.slice(0, maxPrefixLen)}-${digest}-${suffix}`;
}

function isNsjailInternalFailure(runResult) {
  if (!runResult || runResult.exitCode !== 255) {
    return false;
  }
  const stderr = runResult.stderr || '';
  return (
    stderr.includes('[F][') ||
    stderr.includes("Couldn't prepare sandboxing policy") ||
    stderr.includes("Couldn't setup parent cgroup") ||
    stderr.includes('Launching child process failed')
  );
}

function hasUnresolvedTelemetryFailure(runResult) {
  const telemetry = runResult?.cgroupTelemetry;
  if (!telemetry) return false;
  return Boolean(telemetry.telemetryFailed || telemetry.oomKilled === null);
}

function classifyCompileResult(runResult, missingArtifact = null) {
  if (runResult.cgroupTelemetry?.daemonOomKilled === true) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'DAEMON_CGROUP_OOM',
        message: 'Runner daemon or service cgroup experienced an OOM event during compilation',
      },
    };
  }
  if (runResult.cgroupTelemetry?.aggregateOomKilled === true) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'AGGREGATE_CGROUP_OOM',
        message: 'Aggregate jobs cgroup experienced an OOM event during compilation',
      },
    };
  }
  if (isNsjailInternalFailure(runResult)) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'NSJAIL_INTERNAL_FAILURE',
        message: runResult.stderr.trim() || 'nsjail failed during compilation setup',
      },
    };
  }
  if (runResult.timedOut) {
    return { status: RESULT_STATUS.COMPILATION_TIMEOUT, error: null };
  }
  if (
    runResult.cgroupTelemetry?.oomKilled === true ||
    runResult.cgroupTelemetry?.pidsLimitHit === true ||
    runResult.outputLimitExceeded
  ) {
    return { status: RESULT_STATUS.COMPILATION_RESOURCE_LIMIT_EXCEEDED, error: null };
  }
  if (
    hasUnresolvedTelemetryFailure(runResult) &&
    (runResult.exitCode === 0 || runResult.signal === 'SIGKILL' || runResult.exitCode === 137)
  ) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'CGROUP_TELEMETRY_FAILED',
        message: 'Cgroup telemetry failed during compilation; refusing unreliable status classification',
      },
    };
  }
  if (runResult.exitCode !== 0 || runResult.signal !== null) {
    return { status: RESULT_STATUS.COMPILE_ERROR, error: null };
  }
  if (missingArtifact) {
    return {
      status: RESULT_STATUS.COMPILE_ERROR,
      error: {
        code: 'MISSING_BUILD_ARTIFACT',
        message: `Expected build artifact "${missingArtifact}" was not produced`,
      },
    };
  }
  return { status: RESULT_STATUS.SUCCESS, error: null };
}

function classifyExecutionResult(runResult) {
  if (runResult.cgroupTelemetry?.daemonOomKilled === true) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'DAEMON_CGROUP_OOM',
        message: 'Runner daemon or service cgroup experienced an OOM event during execution',
      },
    };
  }
  if (runResult.cgroupTelemetry?.aggregateOomKilled === true) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'AGGREGATE_CGROUP_OOM',
        message: 'Aggregate jobs cgroup experienced an OOM event during execution',
      },
    };
  }
  if (isNsjailInternalFailure(runResult)) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'NSJAIL_INTERNAL_FAILURE',
        message: runResult.stderr.trim() || 'nsjail failed during execution setup',
      },
    };
  }
  if (runResult.outputLimitExceeded) {
    return { status: RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED, error: null };
  }
  if (runResult.timedOut) {
    return { status: RESULT_STATUS.TIME_LIMIT_EXCEEDED, error: null };
  }
  if (runResult.cgroupTelemetry?.oomKilled === true) {
    return { status: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED, error: null };
  }
  if (
    hasUnresolvedTelemetryFailure(runResult) &&
    (runResult.exitCode === 0 || runResult.signal === 'SIGKILL' || runResult.exitCode === 137)
  ) {
    return {
      status: RESULT_STATUS.INTERNAL_ERROR,
      error: {
        code: 'CGROUP_TELEMETRY_FAILED',
        message: 'Cgroup telemetry failed during execution; cannot rule out OOM or resource violation',
      },
    };
  }
  if (runResult.exitCode !== 0 || runResult.signal !== null) {
    return { status: RESULT_STATUS.RUNTIME_ERROR, error: null };
  }
  return { status: RESULT_STATUS.SUCCESS, error: null };
}

function formatRunOutcome(runResult, classification) {
  const stderr =
    classification.error && !runResult.stderr
      ? classification.error.message
      : runResult.stderr;
  return {
    status: classification.status,
    exitCode: runResult.exitCode,
    signal: runResult.signal,
    stdout: runResult.stdout,
    stderr,
    outputBytes: runResult.outputBytes,
    outputTruncated: Boolean(runResult.outputLimitExceeded),
    timedOut: Boolean(runResult.timedOut),
    oomKilled: runResult.cgroupTelemetry?.oomKilled ?? null,
    durationMs: runResult.durationMs,
    memoryPeakBytes: runResult.cgroupTelemetry?.memoryPeakBytes ?? null,
    error: classification.error,
  };
}

async function findMissingArtifact(buildDir, expectedArtifacts, accessFn) {
  for (const artifact of expectedArtifacts) {
    try {
      await accessFn(path.join(buildDir, artifact));
    } catch {
      return artifact;
    }
  }
  return null;
}

async function executeJob(
  {
    jobId,
    language,
    sourceCode,
    testCases = [],
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    abortSignal = null,
    jobDeadlineMs = null,
    discardOutputsAfterComparison = false,
    onCleanupStateChange = null,
    compileLimitsOverride = {},
    executionLimitsOverride = {},
    resourceProfile,
    workspaceOptions = {},
    cgroupOptions = {},
    seccompPolicyDir,
    rootfsDir,
    toolchainDir,
    quiet = true,
  },
  deps = {}
) {
  validateJobId(jobId);
  const effectiveProfile = resolveResourceProfile(resourceProfile);
  const langConfig = getLanguageConfig(language, { resourceProfile: effectiveProfile });
  if (typeof sourceCode !== 'string') {
    throw new Error('sourceCode must be a string');
  }
  if (!Array.isArray(testCases)) {
    throw new Error('testCases must be an array');
  }

  // Validate overrides eagerly against the active resource profile before workspace creation
  if (langConfig.requiresCompile) {
    getCompileLimits(compileLimitsOverride, { resourceProfile: effectiveProfile });
  }
  getExecutionLimits(language, executionLimitsOverride, { resourceProfile: effectiveProfile });

  const createWorkspace = deps.createJobWorkspace || createJobWorkspace;
  const cleanupWorkspace = deps.cleanupJobWorkspace || cleanupJobWorkspace;
  const runSandbox = deps.runSandboxedJob || runSandboxedJob;
  const accessFn = deps.accessFn || fs.access;

  const maxAllowedJobDeadlineMs = getDefaultMaxJobDeadlineMs();
  const computedDeadlineMs = computeRunnerJobDeadlineMs({
    language,
    testCaseCount: testCases.length,
    compileLimitsOverride,
    executionLimitsOverride,
    resourceProfile: effectiveProfile,
  });
  const requestedDeadlineMs =
    Number.isInteger(jobDeadlineMs) && jobDeadlineMs > 0
      ? jobDeadlineMs
      : computedDeadlineMs;
  const effectiveJobDeadlineMs = Math.min(requestedDeadlineMs, maxAllowedJobDeadlineMs);

  const jobAbortController = new AbortController();
  let externalAborted = Boolean(abortSignal?.aborted);
  let jobTimedOut = false;

  const onExternalAbort = () => {
    externalAborted = true;
    jobAbortController.abort();
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      jobAbortController.abort();
    } else {
      abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const jobTimer = setTimeout(() => {
    jobTimedOut = true;
    jobAbortController.abort();
  }, effectiveJobDeadlineMs);

  let workspaceCreated = false;
  let cleanupFailed = false;
  let resourceLimitFailed = false;
  let compileResult = null;
  const executions = [];
  let resultToReturn = null;
  const registeredPhaseCgroupIds = new Set();

  try {
    if (jobAbortController.signal.aborted) {
      resultToReturn = {
        jobId,
        language,
        status: RESULT_STATUS.INTERNAL_ERROR,
        compile: compileResult,
        executions,
        cleanupFailed: false,
        error: jobTimedOut
          ? { code: 'JOB_DEADLINE_EXCEEDED', message: 'Evaluation exceeded maximum runner job deadline' }
          : { code: 'CLIENT_ABORTED', message: 'Request aborted' },
      };
    } else {
      const workspace = await createWorkspace(
        jobId,
        { [langConfig.sourceFilename]: sourceCode },
        workspaceOptions
      );
      workspaceCreated = true;

      if (langConfig.requiresCompile) {
        const compilePhaseId = buildPhaseCgroupId(jobId, 'compile');
        registeredPhaseCgroupIds.add(compilePhaseId);
        const rawCompile = await runSandbox({
          jobId: compilePhaseId,
          language,
          phase: 'compile',
          command: [...langConfig.compileCommand],
          srcDir: workspace.srcDir,
          buildDir: workspace.buildDir,
          buildMode: 'rw',
          maxOutputBytes,
          abortSignal: jobAbortController.signal,
          limitsOverride: compileLimitsOverride,
          resourceProfile: effectiveProfile,
          cgroupOptions,
          seccompPolicyDir,
          rootfsDir,
          toolchainDir,
          quiet,
        });

        const hasCompileParentOom =
          rawCompile.cgroupTelemetry?.daemonOomKilled === true ||
          rawCompile.cgroupTelemetry?.aggregateOomKilled === true;

        if (!hasCompileParentOom && jobTimedOut) {
          resultToReturn = {
            jobId,
            language,
            status: RESULT_STATUS.INTERNAL_ERROR,
            compile: compileResult,
            executions,
            cleanupFailed: false,
            error: { code: 'JOB_DEADLINE_EXCEEDED', message: 'Evaluation exceeded maximum runner job deadline' },
          };
        } else if (!hasCompileParentOom && (externalAborted || jobAbortController.signal.aborted)) {
          resultToReturn = {
            jobId,
            language,
            status: RESULT_STATUS.INTERNAL_ERROR,
            compile: compileResult,
            executions,
            cleanupFailed: false,
            error: { code: 'CLIENT_ABORTED', message: 'Request aborted' },
          };
        } else {
          const cleanExit =
            rawCompile.exitCode === 0 &&
            rawCompile.signal === null &&
            !rawCompile.timedOut &&
            !rawCompile.outputLimitExceeded &&
            !rawCompile.cgroupTelemetry?.oomKilled &&
            !hasUnresolvedTelemetryFailure(rawCompile);

          const missingArtifact = cleanExit
            ? await findMissingArtifact(
                workspace.buildDir,
                langConfig.expectedBuildArtifacts,
                accessFn
              )
            : null;

          compileResult = formatRunOutcome(
            rawCompile,
            classifyCompileResult(rawCompile, missingArtifact)
          );

          if (compileResult.status !== RESULT_STATUS.SUCCESS) {
            if (isResourceInfrastructureFailureCode(compileResult.error?.code)) {
              resourceLimitFailed = true;
            }
            resultToReturn = {
              jobId,
              language,
              status: compileResult.status,
              compile: compileResult,
              executions: [],
              cleanupFailed: false,
              error: compileResult.error,
            };
          }
        }
      }

      if (!resultToReturn) {
        for (let i = 0; i < testCases.length; i += 1) {
          if (jobTimedOut) {
            resultToReturn = {
              jobId,
              language,
              status: RESULT_STATUS.INTERNAL_ERROR,
              compile: compileResult,
              executions,
              cleanupFailed: false,
              error: { code: 'JOB_DEADLINE_EXCEEDED', message: 'Evaluation exceeded maximum runner job deadline' },
            };
            break;
          }
          if (externalAborted || jobAbortController.signal.aborted) {
            resultToReturn = {
              jobId,
              language,
              status: RESULT_STATUS.INTERNAL_ERROR,
              compile: compileResult,
              executions,
              cleanupFailed: false,
              error: { code: 'CLIENT_ABORTED', message: 'Request aborted' },
            };
            break;
          }
          const tc = testCases[i] ?? {};
          const tcId = tc.id !== undefined ? String(tc.id) : String(i);
          const stdin = tc.stdin !== undefined && tc.stdin !== null ? tc.stdin : '';

          const execPhaseId = buildPhaseCgroupId(jobId, `tc-${i}`);
          registeredPhaseCgroupIds.add(execPhaseId);
          const rawExec = await runSandbox({
            jobId: execPhaseId,
            language,
            phase: 'execute',
            command: [...langConfig.executeCommand],
            srcDir: workspace.srcDir,
            buildDir: workspace.buildDir,
            buildMode: langConfig.executeBuildMode,
            stdin,
            maxOutputBytes,
            abortSignal: jobAbortController.signal,
            limitsOverride: executionLimitsOverride,
            resourceProfile: effectiveProfile,
            cgroupOptions,
            seccompPolicyDir,
            rootfsDir,
            toolchainDir,
            quiet,
          });

          const hasExecParentOom =
            rawExec.cgroupTelemetry?.daemonOomKilled === true ||
            rawExec.cgroupTelemetry?.aggregateOomKilled === true;

          if (!hasExecParentOom && jobTimedOut) {
            resultToReturn = {
              jobId,
              language,
              status: RESULT_STATUS.INTERNAL_ERROR,
              compile: compileResult,
              executions,
              cleanupFailed: false,
              error: { code: 'JOB_DEADLINE_EXCEEDED', message: 'Evaluation exceeded maximum runner job deadline' },
            };
            break;
          }
          if (!hasExecParentOom && (externalAborted || jobAbortController.signal.aborted)) {
            resultToReturn = {
              jobId,
              language,
              status: RESULT_STATUS.INTERNAL_ERROR,
              compile: compileResult,
              executions,
              cleanupFailed: false,
              error: { code: 'CLIENT_ABORTED', message: 'Request aborted' },
            };
            break;
          }

          const outcome = formatRunOutcome(rawExec, classifyExecutionResult(rawExec));

          if (discardOutputsAfterComparison) {
            // Perform lossless full-output comparison immediately, then discard large buffers
            let precomputedStatus = outcome.status;
            if (outcome.status === RESULT_STATUS.SUCCESS && typeof tc.expected_output === 'string') {
              const actualNorm = normalizeOutput(outcome.stdout);
              const expectedNorm = normalizeOutput(tc.expected_output);
              precomputedStatus = actualNorm === expectedNorm ? 'Accepted' : 'WrongAnswer';
            }
            outcome.precomputedStatus = precomputedStatus;
            outcome.stdout = '';
            outcome.stderr = tc.is_sample
              ? truncateUtf8Bytes(outcome.stderr || '', MAX_DIAGNOSTIC_FIELD_BYTES)
              : '';
          }

          if (
            outcome.status === RESULT_STATUS.INTERNAL_ERROR &&
            isResourceInfrastructureFailureCode(outcome.error?.code)
          ) {
            resourceLimitFailed = true;
            executions.push({
              index: i,
              id: tcId,
              ...outcome,
            });
            break;
          }

          executions.push({
            index: i,
            id: tcId,
            ...outcome,
          });
        }
      }

      if (!resultToReturn) {
        const internalErrExec = executions.find(
          (e) => e.status === RESULT_STATUS.INTERNAL_ERROR
        );
        const firstFailedExec = executions.find(
          (e) => e.status !== RESULT_STATUS.SUCCESS
        );
        const overallStatus = internalErrExec
          ? RESULT_STATUS.INTERNAL_ERROR
          : firstFailedExec
            ? firstFailedExec.status
            : RESULT_STATUS.SUCCESS;

        resultToReturn = {
          jobId,
          language,
          status: overallStatus,
          compile: compileResult,
          executions,
          cleanupFailed: false,
          error: internalErrExec ? internalErrExec.error : null,
        };
      }
    }
  } catch (err) {
    if (isCleanupFailureError(err)) {
      cleanupFailed = true;
    }
    if (isResourceInfrastructureFailureCode(err?.code)) {
      resourceLimitFailed = true;
    }
    resultToReturn = jobTimedOut
      ? {
          jobId,
          language,
          status: RESULT_STATUS.INTERNAL_ERROR,
          compile: compileResult,
          executions,
          cleanupFailed,
          error: {
            code: 'JOB_DEADLINE_EXCEEDED',
            message: 'Evaluation exceeded maximum runner job deadline',
          },
        }
      : {
          jobId,
          language,
          status: RESULT_STATUS.INTERNAL_ERROR,
          compile: compileResult,
          executions,
          cleanupFailed,
          error: {
            code: err.code || 'INTERNAL_ERROR',
            message: err.message || 'Unexpected execution engine error',
          },
        };
  } finally {
    clearTimeout(jobTimer);
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onExternalAbort);
    }
    const usingProductionSandbox = !deps.runSandboxedJob;
    const hasMockCg = Boolean(cgroupOptions && Object.keys(cgroupOptions).length > 0);
    const registeredPhaseIds = [...registeredPhaseCgroupIds];

    const verifyCgroupsClean = usingProductionSandbox
      ? async () => {
          const status = await verifyJobCgroupsRemoved(jobId, {
            ...cgroupOptions,
            resourceProfile: effectiveProfile,
            phaseCgroupIds: registeredPhaseIds,
          });
          return Boolean(status.removed);
        }
      : typeof deps.verifyJobCgroupsClean === 'function'
        ? () =>
            deps.verifyJobCgroupsClean(jobId, {
              ...cgroupOptions,
              resourceProfile: effectiveProfile,
              phaseCgroupIds: registeredPhaseIds,
            })
        : hasMockCg
          ? async () => {
              const status = await verifyJobCgroupsRemoved(jobId, {
                ...cgroupOptions,
                resourceProfile: effectiveProfile,
                phaseCgroupIds: registeredPhaseIds,
              });
              return Boolean(status.removed);
            }
          : null;

    if (workspaceCreated || registeredPhaseIds.length > 0) {
      onCleanupStateChange?.(true);
      try {
        let cgroupsVerified = true;
        if (verifyCgroupsClean) {
          const removed = await verifyCgroupsClean();
          if (removed !== true) {
            cgroupsVerified = false;
            cleanupFailed = true;
            if (resultToReturn && !resultToReturn.error) {
              resultToReturn.error = {
                code: 'CGROUP_CLEANUP_VERIFICATION_FAILED',
                message: `Residual job cgroup remains for "${jobId}"; workspace preserved for inspection`,
              };
            }
          }
        }

        if (cgroupsVerified && workspaceCreated) {
          await cleanupWorkspace(jobId, {
            ...workspaceOptions,
            confirmJobTerminated: !cleanupFailed,
            verifyJobCgroupsClean: verifyCgroupsClean || (() => true),
          });
        }
      } catch (cleanupErr) {
        cleanupFailed = true;
        const cleanupErrorInfo = {
          code: cleanupErr?.code || 'CLEANUP_VERIFICATION_FAILED',
          message: cleanupErr?.message || 'Cleanup verification failed',
        };
        if (resultToReturn) {
          resultToReturn.cleanupError = cleanupErrorInfo;
          if (!resultToReturn.error) {
            resultToReturn.error = cleanupErrorInfo;
          }
        }
      } finally {
        onCleanupStateChange?.(false);
      }
    }
  }

  if (cleanupFailed && resultToReturn) {
    resultToReturn.cleanupFailed = true;
    resultToReturn.status = RESULT_STATUS.INTERNAL_ERROR;
  }
  if (resourceLimitFailed && resultToReturn) {
    resultToReturn.resourceLimitFailed = true;
    resultToReturn.status = RESULT_STATUS.INTERNAL_ERROR;
  }

  return resultToReturn;
}

module.exports = {
  RESULT_STATUS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_JOB_DEADLINE_MS,
  MAX_JOB_DEADLINE_MS,
  getDefaultMaxJobDeadlineMs,
  computeRunnerJobDeadlineMs,
  buildPhaseCgroupId,
  isNsjailInternalFailure,
  isResourceInfrastructureFailureCode,
  classifyCompileResult,
  classifyExecutionResult,
  formatRunOutcome,
  executeJob,
};
