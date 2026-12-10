const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  FORMATTERS,
  MAX_FORMAT_SOURCE_CHARS,
  MAX_FORMAT_INPUT_BYTES,
  MAX_FORMAT_OUTPUT_BYTES,
  FORMAT_TIMEOUT_MS,
  resolvePythonExecutable,
  resolveClangFormatBinary,
  buildSanitizedChildEnv,
} = require('../config/formatters');

const DEFAULT_PRETTIER_WORKER_PATH = path.resolve(__dirname, '../workers/prettierWorker.js');

class FormatError extends Error {
  constructor(statusCode, message, code = 'FORMAT_ERROR') {
    super(message);
    this.name = 'FormatError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Process-local concurrency limiter for formatting operations.
 * Assumes a single backend replica for initial v1.0 deployment.
 */
function createFormatConcurrencyLimiter(maxConcurrent = 1) {
  const limit = Number.isInteger(maxConcurrent) && maxConcurrent >= 1 ? maxConcurrent : 1;
  let active = 0;

  return {
    tryAcquire() {
      if (active >= limit) {
        return false;
      }
      active += 1;
      return true;
    },
    release() {
      if (active > 0) {
        active -= 1;
      }
    },
    get activeCount() {
      return active;
    },
    get maxLimit() {
      return limit;
    },
  };
}

function sanitizeTempPaths(text, tempDir, extension) {
  if (!text) return '';
  let sanitized = String(text);
  if (tempDir) {
    const escapedDir = tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    sanitized = sanitized.replace(new RegExp(`${escapedDir}[\\\\/][^:\\s"']*`, 'g'), `source${extension}`);
  }
  return sanitized.trim();
}

/**
 * Runs an external formatter binary without a shell using a stripped environment
 * and isolated temporary workspace. Note: sanitized env and temp directories are
 * hygiene controls and are NOT equivalent to OS sandbox isolation.
 */
function runProcessFormatter({
  executable,
  args,
  cwd,
  env,
  timeoutMs = FORMAT_TIMEOUT_MS,
  maxOutputBytes = MAX_FORMAT_OUTPUT_BYTES,
  abortSignal = null,
  spawnFn = spawn,
}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(executable, args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return reject(err);
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputExceeded = false;

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      killChild();
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (settled || outputExceeded) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stdoutBytes + buf.length > maxOutputBytes) {
          outputExceeded = true;
          killChild();
          return;
        }
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = 16 * 1024 - stderrBytes;
        if (remaining > 0) {
          stderrChunks.push(buf.subarray(0, remaining));
          stderrBytes += Math.min(buf.length, remaining);
        }
      });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (aborted) {
        return reject(new FormatError(499, 'Formatting request aborted.', 'ABORTED'));
      }
      if (outputExceeded) {
        return reject(new FormatError(413, 'Formatted output exceeds maximum allowed size.', 'OUTPUT_LIMIT'));
      }
      if (timedOut) {
        return reject(new FormatError(408, 'Code formatting timed out.', 'TIMEOUT'));
      }

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (code !== 0) {
        return reject(new FormatError(400, stderr || 'Failed to format code.', 'SYNTAX_OR_FORMAT_ERROR'));
      }
      return resolve(stdout);
    });
  });
}

/**
 * Executes Prettier inside a dedicated Worker thread with empty env and bounded V8 heap
 * so synchronous parsing does not block the Express event loop and hard deadlines can
 * terminate execution. Worker isolation protects backend availability, not full OS sandboxing.
 */
function runPrettierWorker({
  sourceCode,
  parser,
  timeoutMs = FORMAT_TIMEOUT_MS,
  maxOutputBytes = MAX_FORMAT_OUTPUT_BYTES,
  workerMaxOldSpaceMb = 64,
  abortSignal = null,
  workerPath = DEFAULT_PRETTIER_WORKER_PATH,
  WorkerClass = Worker,
}) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new WorkerClass(workerPath, {
        workerData: { sourceCode, parser },
        env: {},
        resourceLimits: {
          maxOldGenerationSizeMb: workerMaxOldSpaceMb,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 4,
        },
      });
    } catch (err) {
      return reject(err);
    }

    let settled = false;
    let terminating = false;
    let timer = null;

    const cleanupListeners = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (err) reject(err);
      else resolve(value);
    };

    const stopWorkerAndFinish = (err, value) => {
      if (terminating || settled) return;
      terminating = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      Promise.resolve()
        .then(() => worker.terminate())
        .catch(() => {})
        .finally(() => finish(err, value));
    };

    const onAbort = () => {
      stopWorkerAndFinish(new FormatError(499, 'Formatting request aborted.', 'ABORTED'));
    };

    const onMessage = (msg) => {
      if (!msg || typeof msg !== 'object') {
        stopWorkerAndFinish(new FormatError(500, 'Invalid formatting worker response.', 'WORKER_INVALID'));
        return;
      }
      if (!msg.ok) {
        stopWorkerAndFinish(
          new FormatError(400, msg.error || 'Failed to format JavaScript code.', 'SYNTAX_OR_FORMAT_ERROR')
        );
        return;
      }
      if (typeof msg.formatted !== 'string') {
        stopWorkerAndFinish(new FormatError(500, 'Invalid formatting worker output.', 'WORKER_INVALID'));
        return;
      }
      if (Buffer.byteLength(msg.formatted, 'utf8') > maxOutputBytes) {
        stopWorkerAndFinish(
          new FormatError(413, 'Formatted output exceeds maximum allowed size.', 'OUTPUT_LIMIT')
        );
        return;
      }
      stopWorkerAndFinish(null, msg.formatted);
    };

    const onError = (err) => {
      stopWorkerAndFinish(
        new FormatError(400, (err && err.message) || 'Failed to format JavaScript code.', 'SYNTAX_OR_FORMAT_ERROR')
      );
    };

    const onExit = (code) => {
      if (terminating || settled) return;
      finish(new FormatError(500, `Formatting worker exited unexpectedly (code ${code}).`, 'WORKER_EXIT'));
    };

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      stopWorkerAndFinish(new FormatError(408, 'Code formatting timed out.', 'TIMEOUT'));
    }, timeoutMs);
  });
}

function createFormatController(deps = {}) {
  const spawnFn = deps.spawnFn || spawn;
  const WorkerClass = deps.WorkerClass || Worker;
  const workerPath = deps.prettierWorkerPath || DEFAULT_PRETTIER_WORKER_PATH;
  const timeoutMs = deps.timeoutMs ?? FORMAT_TIMEOUT_MS;
  const maxOutputBytes = deps.maxOutputBytes ?? MAX_FORMAT_OUTPUT_BYTES;
  const workerMaxOldSpaceMb = deps.workerMaxOldSpaceMb ?? 64;
  const enableNative = deps.enableNative ?? (process.env.NODE_ENV !== 'production');
  const enablePython = deps.enablePython ?? false;
  const limiter = deps.limiter || createFormatConcurrencyLimiter(deps.maxConcurrentJobs ?? 1);
  const resolveClangBin = deps.resolveClangFormatBinary || resolveClangFormatBinary;
  const resolvePythonBin = deps.resolvePythonExecutable || resolvePythonExecutable;

  return async function formatCode(req, res) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const { source_code, language } = req.body;

    if (!source_code || typeof source_code !== 'string') {
      return res.status(400).json({ error: 'source_code is required' });
    }

    if (source_code.length > MAX_FORMAT_SOURCE_CHARS) {
      return res.status(400).json({
        error: `Source code exceeds maximum allowed length of ${MAX_FORMAT_SOURCE_CHARS.toLocaleString('en-US')} characters`,
      });
    }

    if (Buffer.byteLength(source_code, 'utf8') > MAX_FORMAT_INPUT_BYTES) {
      return res.status(413).json({
        error: 'Source code exceeds maximum allowed byte size',
      });
    }

    if (!language || typeof language !== 'string' || !Object.hasOwn(FORMATTERS, language)) {
      return res.status(400).json({ error: `Unsupported language: ${String(language)}` });
    }

    const formatter = FORMATTERS[language];

    if (formatter.kind === 'python-ast' && !enablePython) {
      return res.status(503).json({
        error: 'Python code formatting is currently unavailable.',
      });
    }

    if (formatter.kind === 'clang-format' && !enableNative) {
      return res.status(503).json({
        error: `Code formatting for '${language}' is currently disabled in this environment.`,
      });
    }

    if (!limiter.tryAcquire()) {
      res.set('Retry-After', '1');
      return res.status(503).json({
        error: 'Formatting service is currently busy. Please try again shortly.',
      });
    }

    let released = false;
    const releaseSlotOnce = () => {
      if (!released) {
        released = true;
        limiter.release();
      }
    };

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    if (typeof res.on === 'function') {
      res.on('close', onClose);
    }

    try {
      if (formatter.kind === 'prettier') {
        const formatted = await runPrettierWorker({
          sourceCode: source_code,
          parser: formatter.parser,
          timeoutMs,
          maxOutputBytes,
          workerMaxOldSpaceMb,
          abortSignal: abortController.signal,
          workerPath,
          WorkerClass,
        });
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        return res.status(200).json({ formatted_code: formatted });
      }

      const executable = formatter.kind === 'clang-format'
        ? resolveClangBin()
        : resolvePythonBin();

      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oj-fmt-'));
      await fs.chmod(tempDir, 0o700);
      const tempFile = path.join(tempDir, `source${formatter.extension}`);

      try {
        await fs.writeFile(tempFile, source_code, { encoding: 'utf8', mode: 0o600 });

        const formatted = await runProcessFormatter({
          executable,
          args: formatter.args(tempFile),
          cwd: tempDir,
          env: buildSanitizedChildEnv(),
          timeoutMs,
          maxOutputBytes,
          abortSignal: abortController.signal,
          spawnFn,
        });

        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        return res.status(200).json({ formatted_code: formatted });
      } catch (err) {
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        if (err instanceof FormatError) {
          const cleanMessage = sanitizeTempPaths(err.message, tempDir, formatter.extension);
          return res.status(err.statusCode).json({ error: cleanMessage || 'Failed to format code' });
        }

        if (err && err.code === 'ENOENT') {
          return res.status(503).json({
            error: `Code formatter for '${language}' is not installed on the server.`,
          });
        }

        console.error('Format execution error:', err.message || err);
        return res.status(500).json({ error: 'Something went wrong formatting code' });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      if (res.writableEnded || abortController.signal.aborted) {
        return undefined;
      }
      if (err instanceof FormatError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error('formatCode error:', err.message || err);
      return res.status(500).json({ error: 'Something went wrong formatting code' });
    } finally {
      if (typeof res.off === 'function') {
        res.off('close', onClose);
      }
      releaseSlotOnce();
    }
  };
}

const formatCode = createFormatController();

module.exports = {
  FormatError,
  DEFAULT_PRETTIER_WORKER_PATH,
  createFormatConcurrencyLimiter,
  sanitizeTempPaths,
  runProcessFormatter,
  runPrettierWorker,
  createFormatController,
  formatCode,
};
