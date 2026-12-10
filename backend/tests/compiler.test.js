const test = require('node:test');
const assert = require('node:assert/strict');
const { createCompileController } = require('../controllers/compileController');
const { createExecutionAdmission } = require('../services/executionAdmission');

test('Run Controller Input Validation Suite', async (t) => {
  const mockRunnerClient = {
    async run() {
      throw new Error('Runner should not be invoked for invalid requests');
    },
    async checkHealth() {
      return true;
    },
  };
  const admission = createExecutionAdmission({ maxConcurrentJobs: 1, maxQueueSize: 3 });
  const runCode = createCompileController({
    runnerClient: mockRunnerClient,
    admission,
    executionEnabled: true,
  });

  await t.test('Scenario 1: Empty source code is rejected with 400 before calling runner', async () => {
    let statusCode = null;
    let jsonBody = null;
    const req = {
      user: { id: 'u1' },
      body: {
        source_code: '',
        language: 'python',
      },
    };
    const res = {
      status: (code) => {
        statusCode = code;
        return {
          json: (body) => {
            jsonBody = body;
          },
        };
      },
    };

    await runCode(req, res);
    assert.equal(statusCode, 400);
    assert.equal(jsonBody.error, 'source_code is required');
  });

  await t.test('Scenario 2: Whitespace-only source code is rejected with 400 before calling runner', async () => {
    let statusCode = null;
    let jsonBody = null;
    const req = {
      user: { id: 'u1' },
      body: {
        source_code: '   \n\t  \r\n   ',
        language: 'python',
      },
    };
    const res = {
      status: (code) => {
        statusCode = code;
        return {
          json: (body) => {
            jsonBody = body;
          },
        };
      },
    };

    await runCode(req, res);
    assert.equal(statusCode, 400);
    assert.equal(jsonBody.error, 'source_code is required');
  });
});
