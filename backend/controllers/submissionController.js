const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');

const Submission = require('../models/Submission');
const SubmissionResult = require('../models/SubmissionResult');
const Problem = require('../models/Problem');
const TestCase = require('../models/TestCase');
const languages = require('../config/languages');
const { compileCommand, runCommand } = require('../utils/compiler');

// POST /submissions
async function createSubmission(req, res) {
  const tmpDir = path.join(__dirname, '../tmp');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  const fileId = crypto.randomUUID();
  const jobDir = path.join(tmpDir, fileId);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    const problemId = req.body.problem_id || req.body.problem;
    const { source_code } = req.body;
    const language = req.body.language || 'cpp';

    if (!problemId || !source_code || typeof source_code !== 'string' || !source_code.trim()) {
      return res.status(400).json({ error: 'problem_id and source_code are required' });
    }

    if (source_code.length > 100000) {
      return res.status(400).json({ error: 'Source code exceeds maximum allowed length of 100,000 characters' });
    }

    if (!languages[language]) {
      return res.status(400).json({ error: `Unsupported language: ${language}` });
    }

    const langConfig = languages[language];

    if (!mongoose.Types.ObjectId.isValid(problemId)) {
      return res.status(400).json({ error: 'Invalid problem ID' });
    }

    const problem = await Problem.findOne({ _id: problemId, is_deleted: false });
    if (!problem) {
      return res.status(404).json({ error: 'Problem not found' });
    }

    const testCases = await TestCase.find({ problem: problemId }).sort({ createdAt: 1, _id: 1 });

    const fileName = langConfig.fixedFilename || `${fileId}${langConfig.extension}`;
    const sourceFile = path.join(jobDir, fileName);
    const outFile = path.join(jobDir, `${fileId}.out`);

    // 1. Write source code to temporary file in job directory
    fs.writeFileSync(sourceFile, source_code, 'utf8');

    // 2. Pre-flight Compilation / Syntax Check stage for ALL languages
    if (langConfig.compile) {
      const compileArg = langConfig.fixedFilename ? jobDir : outFile;
      const compileCmdStr = langConfig.compile(sourceFile, compileArg);

      const compileRes = await compileCommand(compileCmdStr, jobDir);
      if (!compileRes.success) {
        const submission = await Submission.create({
          user: req.user.id,
          problem: problemId,
          source_code,
          language,
          status: 'CompileError',
          exec_time_ms: 0,
        });

        return res.status(201).json({
          ...submission.toObject(),
          results: [],
        });
      }
    }

    // 3. Create initial Submission record
    const submission = await Submission.create({
      user: req.user.id,
      problem: problemId,
      source_code,
      language,
      status: 'Pending',
    });

    const results = [];
    let firstFailureVerdict = null;
    let maxExecTime = 0;

    const isCompiledExecutable = ['cpp', 'c'].includes(language);
    const runArg = langConfig.fixedFilename
      ? jobDir
      : (isCompiledExecutable ? outFile : sourceFile);
    const runCmdStr = langConfig.run(runArg);
    const tcTimeoutMs = (problem.time_limit_ms || 2000) + (langConfig.timeoutOffsetMs || 0);

    // 4. Run process against test cases sequentially (early exit on first failure)
    for (const tc of testCases) {
      const start = Date.now();
      const execRes = await runCommand(runCmdStr, tc.input || '', tcTimeoutMs, jobDir);
      const execTime = Date.now() - start;

      if (execTime > maxExecTime) {
        maxExecTime = execTime;
      }

      let verdict;
      if (execRes.status === 'TimeLimitExceeded') {
        verdict = 'TimeLimitExceeded';
      } else if (execRes.status === 'RuntimeError') {
        verdict = 'RuntimeError';
      } else {
        // Trim trailing whitespace and newlines before comparing
        const actualOutput = (execRes.output || '').replace(/\s+$/, '');
        const expectedOutput = (tc.output || '').replace(/\s+$/, '');

        if (actualOutput === expectedOutput) {
          verdict = 'Passed';
        } else {
          verdict = 'Failed';
        }
      }

      const resultDoc = await SubmissionResult.create({
        submission: submission._id,
        testcase: tc._id,
        verdict,
        stderr: execRes.stderr || '',
        exec_time_ms: execTime,
      });

      results.push(resultDoc);

      if (verdict !== 'Passed') {
        firstFailureVerdict = verdict;
        break;
      }
    }

    // 5. Determine overall Submission status
    let overallStatus = 'Accepted';
    if (firstFailureVerdict) {
      if (firstFailureVerdict === 'Failed') {
        overallStatus = 'WrongAnswer';
      } else if (firstFailureVerdict === 'TimeLimitExceeded') {
        overallStatus = 'TimeLimitExceeded';
      } else if (firstFailureVerdict === 'RuntimeError') {
        overallStatus = 'RuntimeError';
      }
    }

    submission.status = overallStatus;
    submission.exec_time_ms = maxExecTime;
    await submission.save();

    return res.status(201).json({
      ...submission.toObject(),
      total_test_cases: testCases.length,
      results,
    });
  } catch (err) {
    console.error('createSubmission error:', err);
    const message = process.env.NODE_ENV === 'production'
      ? 'Something went wrong creating submission'
      : (err.message || 'Something went wrong creating submission');
    return res.status(500).json({ error: message });
  } finally {
    // Clean up temporary job directory
    if (fs.existsSync(jobDir)) {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch (e) {}
    }
  }
}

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
          // Never expose hidden test case input/output
          obj.testcase = {
            _id: obj.testcase._id,
            is_sample: false,
          };
        }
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
  createSubmission,
  getSubmissionById,
  getSubmissions,
};
