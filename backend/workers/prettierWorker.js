const { parentPort, workerData } = require('node:worker_threads');
const prettier = require('prettier');

async function run() {
  if (!workerData || typeof workerData.sourceCode !== 'string' || typeof workerData.parser !== 'string') {
    throw new Error('Invalid worker input');
  }

  // Fixed Prettier options only; never pass filepath or user plugins/configuration.
  const formatted = await prettier.format(workerData.sourceCode, {
    parser: workerData.parser,
  });

  parentPort.postMessage({ ok: true, formatted });
}

run().catch((err) => {
  if (parentPort) {
    parentPort.postMessage({
      ok: false,
      error: err && err.message ? err.message : 'Failed to format JavaScript code.',
    });
  }
});
