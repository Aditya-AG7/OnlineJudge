const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getLanguageConfig } = require('./languages');
const {
  createJobWorkspace,
  cleanupJobWorkspace,
  validateJobId,
} = require('./workspace');
const {
  DEFAULT_MAX_OUTPUT_BYTES,
  runSandboxedJob,
} = require('./sandboxRunner');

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

function classifyCompileResult(runResult, missingArtifact = null) {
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
    runResult.cgroupTelemetry?.oomKilled ||
    runResult.cgroupTelemetry?.pidsLimitHit ||
    runResult.outputLimitExceeded
  ) {
    return { status: RESULT_STATUS.COMPILATION_RESOURCE_LIMIT_EXCEEDED, error: null };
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
  if (runResult.cgroupTelemetry?.oomKilled) {
    return { status: RESULT_STATUS.MEMORY_LIMIT_EXCEEDED, error: null };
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
    oomKilled: Boolean(runResult.cgroupTelemetry?.oomKilled),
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
    compileLimitsOverride = {},
    executionLimitsOverride = {},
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
  const langConfig = getLanguageConfig(language);
  if (typeof sourceCode !== 'string') {
    throw new Error('sourceCode must be a string');
  }
  if (!Array.isArray(testCases)) {
    throw new Error('testCases must be an array');
  }

  const createWorkspace = deps.createJobWorkspace || createJobWorkspace;
  const cleanupWorkspace = deps.cleanupJobWorkspace || cleanupJobWorkspace;
  const runSandbox = deps.runSandboxedJob || runSandboxedJob;
  const accessFn = deps.accessFn || fs.access;

  let workspaceCreated = false;
  let compileResult = null;
  const executions = [];

  try {
    const workspace = await createWorkspace(
      jobId,
      { [langConfig.sourceFilename]: sourceCode },
      workspaceOptions
    );
    workspaceCreated = true;

    if (langConfig.requiresCompile) {
      const rawCompile = await runSandbox({
        jobId: buildPhaseCgroupId(jobId, 'compile'),
        language,
        phase: 'compile',
        command: [...langConfig.compileCommand],
        srcDir: workspace.srcDir,
        buildDir: workspace.buildDir,
        buildMode: 'rw',
        maxOutputBytes,
        abortSignal,
        limitsOverride: compileLimitsOverride,
        cgroupOptions,
        seccompPolicyDir,
        rootfsDir,
        toolchainDir,
        quiet,
      });

      const cleanExit =
        rawCompile.exitCode === 0 &&
        rawCompile.signal === null &&
        !rawCompile.timedOut &&
        !rawCompile.outputLimitExceeded &&
        !rawCompile.cgroupTelemetry?.oomKilled;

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
        return {
          jobId,
          language,
          status: compileResult.status,
          compile: compileResult,
          executions: [],
          error: compileResult.error,
        };
      }
    }

    for (let i = 0; i < testCases.length; i += 1) {
      if (abortSignal?.aborted) {
        return {
          jobId,
          language,
          status: RESULT_STATUS.INTERNAL_ERROR,
          compile: compileResult,
          executions,
          error: { code: 'CLIENT_ABORTED', message: 'Request aborted' },
        };
      }
      const tc = testCases[i] ?? {};
      const tcId = tc.id !== undefined ? String(tc.id) : String(i);
      const stdin = tc.stdin !== undefined && tc.stdin !== null ? tc.stdin : '';

      const rawExec = await runSandbox({
        jobId: buildPhaseCgroupId(jobId, `tc-${i}`),
        language,
        phase: 'execute',
        command: [...langConfig.executeCommand],
        srcDir: workspace.srcDir,
        buildDir: workspace.buildDir,
        buildMode: langConfig.executeBuildMode,
        stdin,
        maxOutputBytes,
        abortSignal,
        limitsOverride: executionLimitsOverride,
        cgroupOptions,
        seccompPolicyDir,
        rootfsDir,
        toolchainDir,
        quiet,
      });

      const outcome = formatRunOutcome(rawExec, classifyExecutionResult(rawExec));
      executions.push({
        index: i,
        id: tcId,
        ...outcome,
      });
    }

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

    return {
      jobId,
      language,
      status: overallStatus,
      compile: compileResult,
      executions,
      error: internalErrExec ? internalErrExec.error : null,
    };
  } catch (err) {
    return {
      jobId,
      language,
      status: RESULT_STATUS.INTERNAL_ERROR,
      compile: compileResult,
      executions,
      error: {
        code: err.code || 'INTERNAL_ERROR',
        message: err.message || 'Unexpected execution engine error',
      },
    };
  } finally {
    if (workspaceCreated) {
      await cleanupWorkspace(jobId, workspaceOptions).catch(() => {});
    }
  }
}

module.exports = {
  RESULT_STATUS,
  DEFAULT_MAX_OUTPUT_BYTES,
  buildPhaseCgroupId,
  isNsjailInternalFailure,
  classifyCompileResult,
  classifyExecutionResult,
  executeJob,
};
