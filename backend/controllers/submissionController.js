const mongoose = require('mongoose');

const Submission = require('../models/Submission');
const SubmissionResult = require('../models/SubmissionResult');
const Problem = require('../models/Problem');
const TestCase = require('../models/TestCase');
const { getSupportedLanguageConfig } = require('../config/languages');
const { AdmissionError } = require('../services/executionAdmission');
const {
  RunnerClientError,
  RUNNER_MAX_HTTP_BODY_BYTES,
  computeEvaluationBudget,
} = require('../services/runnerClient');

const MAX_SOURCE_CODE_CHARS = 100_000;
const MAX_SOURCE_CODE_BYTES = 256 * 1024;
const MAX_TEST_CASES = 100;
const MAX_SINGLE_TESTCASE_BYTES = 2 * 1024 * 1024;
const MAX_COMBINED_TESTCASES_BYTES = 10 * 1024 * 1024;

function mapSubmissionVerdict(runnerVerdict) {
  switch (runnerVerdict) {
    case 'Accepted':
      return { status: 'Accepted', verdictDetail: 'Accepted' };
    case 'WrongAnswer':
      return { status: 'WrongAnswer', verdictDetail: 'WrongAnswer' };
    case 'TimeLimitExceeded':
      return { status: 'TimeLimitExceeded', verdictDetail: 'TimeLimitExceeded' };
    case 'CompileError':
    case 'CompilationTimeout':
    case 'CompilationResourceLimitExceeded':
      return { status: 'CompileError', verdictDetail: runnerVerdict };
    case 'MemoryLimitExceeded':
    case 'OutputLimitExceeded':
    case 'RuntimeError':
      // Submission schema enum currently has RuntimeError (not MemoryLimitExceeded/OutputLimitExceeded).
      return { status: 'RuntimeError', verdictDetail: runnerVerdict };
    default:
      return null;
  }
}

function mapTestCaseVerdict(runnerStatus) {
  switch (runnerStatus) {
    case 'Accepted':
      return 'Passed';
    case 'WrongAnswer':
      return 'Failed';
    case 'TimeLimitExceeded':
      return 'TimeLimitExceeded';
    case 'MemoryLimitExceeded':
    case 'OutputLimitExceeded':
    case 'RuntimeError':
      return 'RuntimeError';
    default:
      return 'RuntimeError';
  }
}

function createSubmissionController({
  runnerClient = null,
  admission = null,
  executionEnabled = true,
  maxEvalTimeoutMs = 180_000,
} = {}) {
  return async function createSubmission(req, res) {
    if (!executionEnabled || !runnerClient || !admission) {
      return res.status(503).json({
        error: 'Code evaluation service is currently unavailable.',
      });
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const problemId = req.body.problem_id || req.body.problem;
    const { source_code } = req.body;
    const language = req.body.language || 'cpp';

    if (!problemId || typeof problemId !== 'string' || !source_code || typeof source_code !== 'string' || !source_code.trim()) {
      return res.status(400).json({ error: 'problem_id and source_code are required' });
    }

    if (source_code.length > MAX_SOURCE_CODE_CHARS) {
      return res.status(400).json({
        error: 'Source code exceeds maximum allowed length of 100,000 characters',
      });
    }

    if (Buffer.byteLength(source_code, 'utf8') > MAX_SOURCE_CODE_BYTES) {
      return res.status(413).json({
        error: 'Source code exceeds maximum allowed size of 256 KiB',
      });
    }

    const langConfig = getSupportedLanguageConfig(language);
    if (!langConfig) {
      return res.status(400).json({ error: `Unsupported language: ${String(language)}` });
    }

    if (!mongoose.Types.ObjectId.isValid(problemId)) {
      return res.status(400).json({ error: 'Invalid problem ID' });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    if (typeof res.on === 'function') {
      res.on('close', onClose);
    }

    let lease = null;
    let uncertainCompletion = false;
    let dispatchedRequestId = null;

    try {
      const problem = await Problem.findOne({ _id: problemId, is_deleted: false });
      if (!problem) {
        return res.status(404).json({ error: 'Problem not found' });
      }

      const testCases = await TestCase.find({ problem: problemId }).sort({ createdAt: 1, _id: 1 });
      if (!Array.isArray(testCases) || testCases.length === 0) {
        return res.status(400).json({ error: 'Cannot submit to a problem with no test cases' });
      }

      if (testCases.length > MAX_TEST_CASES) {
        return res.status(400).json({
          error: `Problem exceeds maximum supported test case count of ${MAX_TEST_CASES}`,
        });
      }

      const tcById = new Map();
      const runnerTestCases = [];
      let combinedTestCaseBytes = 0;

      for (const tc of testCases) {
        if (typeof tc.input !== 'string' || typeof tc.output !== 'string') {
          return res.status(400).json({
            error: 'Problem test case configuration is invalid',
          });
        }
        const inputBytes = Buffer.byteLength(tc.input, 'utf8');
        const outputBytes = Buffer.byteLength(tc.output, 'utf8');
        if (inputBytes > MAX_SINGLE_TESTCASE_BYTES || outputBytes > MAX_SINGLE_TESTCASE_BYTES) {
          return res.status(400).json({
            error: 'Problem test case exceeds maximum runner input/output size of 2 MiB',
          });
        }
        combinedTestCaseBytes += inputBytes + outputBytes;
        if (combinedTestCaseBytes > MAX_COMBINED_TESTCASES_BYTES) {
          return res.status(400).json({
            error: 'Problem combined test cases exceed maximum runner size of 10 MiB',
          });
        }

        const id = String(tc._id);
        tcById.set(id, tc);
        runnerTestCases.push({
          id,
          input: tc.input,
          expected_output: tc.output,
          // Sample visibility strictly derived from trusted database record
          is_sample: Boolean(tc.is_sample),
        });
      }

      const baseTimeLimit = Number.isInteger(problem.time_limit_ms) && problem.time_limit_ms > 0
        ? problem.time_limit_ms
        : 2000;
      const perTestTimeoutMs = Math.min(
        baseTimeLimit + (langConfig.timeoutOffsetMs || 0),
        langConfig.maxTimeoutMs
      );
      const limits = {
        timeout_ms: perTestTimeoutMs,
      };
      if (Number.isInteger(problem.memory_limit_kb) && problem.memory_limit_kb > 0) {
        limits.memory_limit_kb = problem.memory_limit_kb;
      }

      const budget = computeEvaluationBudget({
        language,
        testCaseCount: runnerTestCases.length,
        perTestTimeoutMs,
        maxEvalTimeoutMs,
      });
      if (!budget.withinBudget) {
        return res.status(400).json({
          error: 'Problem evaluation configuration exceeds the supported execution budget',
        });
      }

      const evalPayload = {
        language: langConfig.runnerLanguage,
        source_code,
        test_cases: runnerTestCases,
        limits,
      };
      const serializedBody = JSON.stringify(evalPayload);
      if (Buffer.byteLength(serializedBody, 'utf8') > RUNNER_MAX_HTTP_BODY_BYTES) {
        return res.status(400).json({
          error: 'Problem evaluation payload exceeds runner HTTP body size limit',
        });
      }

      lease = await admission.acquireExecution({
        userId: req.user?.id,
        abortSignal: abortController.signal,
      });

      const evalRes = await runnerClient.evaluate(
        evalPayload,
        {
          timeoutMs: budget.requiredHttpDeadlineMs,
          abortSignal: abortController.signal,
          serializedBody,
          onDispatch: (id) => {
            dispatchedRequestId = id;
          },
        }
      );

      if (res.writableEnded || abortController.signal.aborted) {
        uncertainCompletion = true;
        return undefined;
      }

      // Release admission slot as soon as runner response has been safely received
      lease.release({ uncertainCompletion: false, requestId: dispatchedRequestId });
      lease = null;

      const mappedVerdict = mapSubmissionVerdict(evalRes.verdict);
      if (!mappedVerdict) {
        return res.status(503).json({
          error: 'Code evaluation service is temporarily unavailable. Please try again shortly.',
        });
      }

      if (mappedVerdict.status === 'CompileError') {
        const compileTime = evalRes.compile?.execution_time_ms ?? 0;
        const submission = await Submission.create({
          user: req.user.id,
          problem: problemId,
          source_code,
          language,
          status: 'CompileError',
          exec_time_ms: Math.round(compileTime),
        });

        const baseObj = submission.toObject ? submission.toObject() : submission;
        return res.status(201).json({
          ...baseObj,
          total_test_cases: testCases.length,
          compile_error: evalRes.compile?.compile_error || 'Compilation failed',
          results: [],
        });
      }

      let maxExecTime = 0;
      for (const r of evalRes.results) {
        if (r.execution_time_ms > maxExecTime) {
          maxExecTime = r.execution_time_ms;
        }
      }

      const submission = await Submission.create({
        user: req.user.id,
        problem: problemId,
        source_code,
        language,
        status: mappedVerdict.status,
        exec_time_ms: Math.round(maxExecTime),
      });

      const persistedResults = [];
      for (const r of evalRes.results) {
        const tc = tcById.get(r.id);
        if (!tc) {
          continue;
        }
        const verdict = mapTestCaseVerdict(r.status);
        // Never persist or expose hidden test case stdout/stderr
        const safeStderr = tc.is_sample ? (r.stderr || '') : '';

        const resultDoc = await SubmissionResult.create({
          submission: submission._id,
          testcase: tc._id,
          verdict,
          stderr: safeStderr,
          exec_time_ms: Math.round(r.execution_time_ms),
        });

        const docObj = resultDoc.toObject ? resultDoc.toObject() : { ...resultDoc };
        persistedResults.push({
          _id: docObj._id,
          submission: docObj.submission,
          testcase: tc.is_sample
            ? {
                _id: tc._id,
                input: tc.input,
                output: tc.output,
                is_sample: true,
              }
            : {
                _id: tc._id,
                is_sample: false,
              },
          verdict: docObj.verdict,
          stderr: safeStderr,
          exec_time_ms: docObj.exec_time_ms,
        });
      }

      const baseObj = submission.toObject ? submission.toObject() : submission;
      return res.status(201).json({
        ...baseObj,
        verdict_detail: mappedVerdict.verdictDetail,
        total_test_cases: testCases.length,
        results: persistedResults,
      });
    } catch (err) {
      if (err instanceof RunnerClientError) {
        uncertainCompletion = err.uncertainCompletion;
        dispatchedRequestId = err.requestId || dispatchedRequestId;
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        return res.status(err.statusCode).json({ error: err.message });
      }

      if (err instanceof AdmissionError) {
        if (res.writableEnded || abortController.signal.aborted) {
          return undefined;
        }
        if (err.retryAfterSeconds) {
          res.set?.('Retry-After', String(err.retryAfterSeconds));
        }
        return res.status(err.statusCode).json({ error: err.message });
      }

      if (res.writableEnded || abortController.signal.aborted) {
        uncertainCompletion = Boolean(lease && dispatchedRequestId);
        return undefined;
      }

      console.error('createSubmission error:', err ? err.message || err : 'Unknown error');
      const message = process.env.NODE_ENV === 'production'
        ? 'Something went wrong creating submission'
        : (err.message || 'Something went wrong creating submission');
      return res.status(500).json({ error: message });
    } finally {
      if (typeof res.off === 'function') {
        res.off('close', onClose);
      }
      if (lease) {
        lease.release({ uncertainCompletion, requestId: dispatchedRequestId });
      }
    }
  };
}

const createSubmission = createSubmissionController({ executionEnabled: false });

// GET /submissions/:id
async function getSubmissionById(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid submission ID' });
    }

    const submission = await Submission.findById(id)
      .populate('problem', 'title difficulty tags time_limit_ms memory_limit_kb')
      .populate('user', 'username full_name');

    if (!submission) {
      return res.status(404).json({ error: 'Submission not found' });
    }

    const subUserId = submission.user?._id ? submission.user._id.toString() : submission.user?.toString();
    const isOwner = Boolean(subUserId && subUserId === req.user.id);
    const isAdmin = req.user.type === 'admin';

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You do not have permission to view this submission' });
    }

    const results = await SubmissionResult.find({ submission: id }).populate('testcase');

    const safeResults = results.map((r) => {
      const obj = r.toObject();
      if (obj.testcase) {
        if (obj.testcase.is_sample) {
          obj.testcase = {
            _id: obj.testcase._id,
            input: obj.testcase.input,
            output: obj.testcase.output,
            is_sample: true,
          };
        } else {
          // Never expose hidden test case input/output or stderr
          obj.stderr = '';
          obj.testcase = {
            _id: obj.testcase._id,
            is_sample: false,
          };
        }
      } else {
        obj.stderr = '';
      }
      return obj;
    });

    const totalTestCases = await TestCase.countDocuments({ problem: submission.problem._id || submission.problem });

    return res.status(200).json({
      ...submission.toObject(),
      total_test_cases: totalTestCases,
      results: safeResults,
    });
  } catch (err) {
    console.error('getSubmissionById error:', err);
    return res.status(500).json({ error: 'Something went wrong fetching the submission' });
  }
}

// GET /submissions
async function getSubmissions(req, res) {
  try {
    const query = {};

    // User scoping logic
    if (req.user.type === 'admin') {
      if (req.query.user_id) {
        query.user = req.query.user_id;
      }
    } else {
      query.user = req.user.id;
    }

    // Problem filter logic
    const problemId = req.query.problem_id || req.query.problem;
    if (problemId) {
      if (mongoose.Types.ObjectId.isValid(problemId)) {
        query.problem = problemId;
      } else {
        return res.status(200).json([]);
      }
    }

    const submissions = await Submission.find(query)
      .select('-source_code')
      .populate('problem', 'title difficulty')
      .populate('user', 'username full_name')
      .sort({ submitted_at: -1 });

    return res.status(200).json(submissions);
  } catch (err) {
    console.error('getSubmissions error:', err);
    return res.status(500).json({ error: 'Something went wrong fetching submissions' });
  }
}

module.exports = {
  MAX_SOURCE_CODE_CHARS,
  MAX_SOURCE_CODE_BYTES,
  MAX_TEST_CASES,
  mapSubmissionVerdict,
  mapTestCaseVerdict,
  createSubmissionController,
  createSubmission,
  getSubmissionById,
  getSubmissions,
};
