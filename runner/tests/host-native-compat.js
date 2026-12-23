const fs = require('node:fs/promises');
const path = require('node:path');

const SRC_DIR = process.env.RUNNER_SRC_DIR
  ? path.resolve(process.env.RUNNER_SRC_DIR)
  : path.resolve(__dirname, '../src');

const { RESULT_STATUS, executeJob } = require(path.join(SRC_DIR, 'executionEngine'));
const { createBrokerExecutionEngine } = require(path.join(SRC_DIR, 'brokerExecutionEngine'));
const { prepareJobsCgroupParent, verifyJobCgroupsRemoved } = require(path.join(SRC_DIR, 'cgroups'));
const { DEFAULT_JOBS_DIR } = require(path.join(SRC_DIR, 'workspace'));

const HOST_NATIVE_COMPAT_CASES = Object.freeze([
  Object.freeze({
    id: 'c-stdin',
    name: 'C compile and stdin addition',
    language: 'c',
    requiresCompile: true,
    sourceCode: [
      '#include <stdio.h>',
      'int main(void) {',
      '  int a = 0, b = 0;',
      '  if (scanf("%d %d", &a, &b) != 2) return 2;',
      '  printf("%d\\n", a + b);',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    stdin: '19 23\n',
    expectedStdout: '42',
  }),
  Object.freeze({
    id: 'cpp-stdin',
    name: 'C++ compile and stdin addition',
    language: 'cpp',
    requiresCompile: true,
    sourceCode: [
      '#include <iostream>',
      'int main() {',
      '  int a = 0, b = 0;',
      '  if (!(std::cin >> a >> b)) return 2;',
      '  std::cout << (a + b) << "\\n";',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    stdin: '19 23\n',
    expectedStdout: '42',
  }),
  Object.freeze({
    id: 'python-stdin',
    name: 'Python stdin addition',
    language: 'python',
    requiresCompile: false,
    sourceCode: [
      'import sys',
      'a, b = map(int, sys.stdin.read().split())',
      'print(a + b)',
      '',
    ].join('\n'),
    stdin: '19 23\n',
    expectedStdout: '42',
  }),
  Object.freeze({
    id: 'javascript-stdin',
    name: 'JavaScript stdin addition',
    language: 'javascript',
    requiresCompile: false,
    sourceCode: [
      'const fs = require("node:fs");',
      'const parts = fs.readFileSync(0, "utf8").trim().split(/\\s+/).map(Number);',
      'console.log(parts[0] + parts[1]);',
      '',
    ].join('\n'),
    stdin: '19 23\n',
    expectedStdout: '42',
  }),
  Object.freeze({
    id: 'java-stdin',
    name: 'Java compile and stdin addition',
    language: 'java',
    requiresCompile: true,
    sourceCode: [
      'import java.util.Scanner;',
      'public class Main {',
      '  public static void main(String[] args) {',
      '    Scanner sc = new Scanner(System.in);',
      '    int a = sc.nextInt();',
      '    int b = sc.nextInt();',
      '    System.out.println(a + b);',
      '  }',
      '}',
      '',
    ].join('\n'),
    stdin: '19 23\n',
    expectedStdout: '42',
  }),
  Object.freeze({
    id: 'c-memory',
    name: 'C memory allocation and access',
    language: 'c',
    requiresCompile: true,
    sourceCode: [
      '#include <stdio.h>',
      '#include <stdlib.h>',
      '#include <sys/mman.h>',
      'int main(void) {',
      '  char *heap = malloc(1024 * 1024);',
      '  if (!heap) return 1;',
      '  heap[0] = 42;',
      '  heap[1024 * 1024 - 1] = 24;',
      '  free(heap);',
      '  void *p = mmap(NULL, 4096 * 16, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);',
      '  if (p == MAP_FAILED) return 2;',
      '  ((char *)p)[0] = 7;',
      '  if (munmap(p, 4096 * 16) != 0) return 3;',
      '  printf("MEM_OK\\n");',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    stdin: '',
    expectedStdout: 'MEM_OK',
  }),
  Object.freeze({
    id: 'python-stdlib-tmp',
    name: 'Python stdlib imports and /sandbox/tmp file lifecycle',
    language: 'python',
    requiresCompile: false,
    sourceCode: [
      'import json, math, os',
      'p = "/sandbox/tmp/compat_probe.json"',
      'with open(p, "w", encoding="utf-8") as f:',
      '    json.dump({"sq": math.isqrt(144)}, f)',
      'with open(p, "r", encoding="utf-8") as f:',
      '    data = json.load(f)',
      'os.unlink(p)',
      'assert not os.path.exists(p)',
      'assert data["sq"] == 12',
      'print("PY_RUNTIME_OK")',
      '',
    ].join('\n'),
    stdin: '',
    expectedStdout: 'PY_RUNTIME_OK',
  }),
  Object.freeze({
    id: 'java-threads',
    name: 'Java creation and joining of four threads',
    language: 'java',
    requiresCompile: true,
    sourceCode: [
      'import java.util.concurrent.atomic.AtomicInteger;',
      'public class Main {',
      '  public static void main(String[] args) throws Exception {',
      '    AtomicInteger counter = new AtomicInteger(0);',
      '    Thread[] threads = new Thread[4];',
      '    for (int i = 0; i < threads.length; i++) {',
      '      threads[i] = new Thread(counter::incrementAndGet);',
      '      threads[i].start();',
      '    }',
      '    for (Thread t : threads) t.join();',
      '    System.out.println(counter.get());',
      '  }',
      '}',
      '',
    ].join('\n'),
    stdin: '',
    expectedStdout: '4',
  }),
  Object.freeze({
    id: 'javascript-workers',
    name: 'JavaScript worker_threads execution',
    language: 'javascript',
    requiresCompile: false,
    sourceCode: [
      'const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");',
      'if (isMainThread) {',
      '  const w = new Worker(__filename, { workerData: 21 });',
      '  w.on("message", (msg) => console.log(String(msg)));',
      '  w.on("error", (err) => { console.error(err); process.exit(1); });',
      '} else {',
      '  parentPort.postMessage(workerData * 2);',
      '}',
      '',
    ].join('\n'),
    stdin: '',
    expectedStdout: '42',
  }),
]);

async function assertPathAbsent(targetPath, label, accessFn = fs.access) {
  try {
    await accessFn(targetPath);
    throw new Error(`Residual ${label} remains after job cleanup: ${targetPath}`);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

async function runHostNativeCompatSuite({
  cases = HOST_NATIVE_COMPAT_CASES,
  executeJobFn = executeJob,
  prepareJobsCgroupParentFn = prepareJobsCgroupParent,
  verifyJobCgroupsRemovedFn = verifyJobCgroupsRemoved,
  jobsRoot = DEFAULT_JOBS_DIR,
  cgroupOptions = {},
  workspaceOptions = {},
  accessFn = fs.access,
  runId = `${process.pid}-${Date.now()}`,
} = {}) {
  const resolvedJobsRoot = path.resolve(workspaceOptions.jobsRoot || jobsRoot);
  if (executeJobFn === executeJob && process.platform === 'linux') {
    await prepareJobsCgroupParentFn({
      ...cgroupOptions,
      initializeAggregate: true,
    });
  }
  const results = [];

  for (const spec of cases) {
    const jobId = `compat-${spec.id}-${runId}`;
    const res = await executeJobFn({
      jobId,
      language: spec.language,
      sourceCode: spec.sourceCode,
      testCases: [{ id: 'tc0', stdin: spec.stdin }],
      cgroupOptions,
      workspaceOptions: { ...workspaceOptions, jobsRoot: resolvedJobsRoot },
    });

    if (res.cleanupFailed) {
      throw new Error(
        `Cleanup failed on "${spec.name}" (${jobId}); stopping immediately: ${
          res.error?.message || 'unknown cleanup failure'
        }`
      );
    }

    await assertPathAbsent(path.join(resolvedJobsRoot, jobId), 'job workspace', accessFn);
    const cgState = await verifyJobCgroupsRemovedFn(jobId, cgroupOptions);
    if (!cgState || !cgState.removed) {
      throw new Error(
        `Residual job cgroup remains after "${spec.name}" (${jobId}): ${JSON.stringify(cgState)}`
      );
    }

    if (spec.requiresCompile) {
      if (
        !res.compile ||
        res.compile.status !== RESULT_STATUS.SUCCESS ||
        res.compile.exitCode !== 0 ||
        res.compile.signal !== null ||
        res.compile.timedOut ||
        res.compile.oomKilled
      ) {
        throw new Error(
          `Compilation failed for "${spec.name}": ${JSON.stringify(res.compile)}`
        );
      }
    }

    const exec = res.executions?.[0];
    if (
      res.status !== RESULT_STATUS.SUCCESS ||
      !exec ||
      exec.status !== RESULT_STATUS.SUCCESS ||
      exec.exitCode !== 0 ||
      exec.signal !== null ||
      exec.timedOut ||
      exec.oomKilled
    ) {
      throw new Error(
        `Execution failed for "${spec.name}": status=${res.status}, exec=${JSON.stringify(exec)}, err=${JSON.stringify(res.error)}`
      );
    }

    const actualStdout = String(exec.stdout || '').trim();
    if (actualStdout !== spec.expectedStdout) {
      throw new Error(
        `Unexpected stdout for "${spec.name}": expected "${spec.expectedStdout}", got "${actualStdout}"`
      );
    }

    results.push({
      id: spec.id,
      name: spec.name,
      language: spec.language,
      jobId,
      memoryPeakBytes: exec.memoryPeakBytes ?? null,
      compileMemoryPeakBytes: res.compile?.memoryPeakBytes ?? null,
    });
  }

  return {
    total: cases.length,
    passed: results.length,
    results,
  };
}

async function runBrokerCompatSuite({
  socketPath = process.env.COMPAT_BROKER_SOCKET || process.env.RUNNER_BROKER_SOCKET,
  cases = HOST_NATIVE_COMPAT_CASES,
  createEngineFn = createBrokerExecutionEngine,
} = {}) {
  if (!socketPath) {
    throw new Error('COMPAT_BROKER_SOCKET is required for broker compatibility mode');
  }
  const engine = createEngineFn({ socketPath });
  const results = [];
  let primaryError = null;
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const spec = cases[i];
      const res = await engine.executeJob({
        language: spec.language,
        sourceCode: spec.sourceCode,
        testCases: [{ id: 'compat-0', stdin: spec.stdin }],
        resourceProfile: 'azure-small',
      });
      if (res.cleanupFailed || res.resourceLimitFailed) {
        throw new Error(`Broker cleanup/infra failure on "${spec.name}": ${res.error?.message || 'unknown'}`);
      }
      if (spec.requiresCompile && (!res.compile || res.compile.status !== RESULT_STATUS.SUCCESS)) {
        throw new Error(`Broker compilation failed for "${spec.name}": ${JSON.stringify(res.compile)}`);
      }
      const exec = res.executions?.[0];
      if (res.status !== RESULT_STATUS.SUCCESS || !exec || exec.status !== RESULT_STATUS.SUCCESS) {
        throw new Error(`Broker execution failed for "${spec.name}": ${JSON.stringify(exec)}`);
      }
      const actualStdout = String(exec.stdout || '').trim();
      if (actualStdout !== spec.expectedStdout) {
        throw new Error(`Unexpected stdout for "${spec.name}": expected "${spec.expectedStdout}", got "${actualStdout}"`);
      }
      if (!Number.isSafeInteger(exec.durationMs) || exec.durationMs < 0) {
        throw new Error(`Invalid durationMs telemetry for "${spec.name}": ${exec.durationMs}`);
      }
      if (exec.memoryPeakBytes !== null && exec.memoryPeakBytes !== undefined &&
          (!Number.isSafeInteger(exec.memoryPeakBytes) || exec.memoryPeakBytes < 0)) {
        throw new Error(`Invalid memoryPeakBytes telemetry for "${spec.name}": ${exec.memoryPeakBytes}`);
      }
      results.push({
        id: spec.id,
        name: spec.name,
        language: spec.language,
        durationMs: exec.durationMs,
        memoryPeakBytes: exec.memoryPeakBytes ?? null,
        compileMemoryPeakBytes: res.compile?.memoryPeakBytes ?? null,
      });
    }

    // Verify control-channel cancellation + clean IDLE recovery
    const ac = new AbortController();
    let observedExecuting = false;
    const cancelJobP = engine.executeJob({
      language: 'python',
      sourceCode: 'import time\ntime.sleep(4)\nprint("late")\n',
      testCases: [{ id: 'cancel-0', stdin: '' }],
      resourceProfile: 'azure-small',
      abortSignal: ac.signal,
    });
    const pollUntil = Date.now() + 3000;
    while (Date.now() < pollUntil) {
      const st = await engine.getBrokerStatus();
      if (
        st.brokerConnected === true &&
        st.cleanupFailed === false &&
        typeof st.activeJobId === 'string' &&
        st.activeJobId.length > 0 &&
        st.brokerState === 'EXECUTING'
      ) {
        observedExecuting = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!observedExecuting) {
      ac.abort();
      await cancelJobP.catch(() => {});
      throw new Error('Cancellation test did not observe EXECUTING state with non-null activeJobId before abort');
    }
    ac.abort();
    const cancelRes = await cancelJobP;
    if (cancelRes.cleanupFailed) {
      throw new Error(`Broker cancellation cleanup failed: ${cancelRes.error?.message || 'unknown'}`);
    }
    if (cancelRes.status === RESULT_STATUS.SUCCESS ||
        String(cancelRes.executions?.[0]?.stdout || '').includes('late')) {
      throw new Error(`Cancellation did not prevent natural completion: ${JSON.stringify(cancelRes)}`);
    }
    const postSt = await engine.getBrokerStatus();
    if (
      postSt.brokerConnected !== true ||
      postSt.cleanupFailed !== false ||
      postSt.brokerState !== 'IDLE' ||
      postSt.activeJobId !== null
    ) {
      throw new Error(`Unexpected post-compat broker state: ${JSON.stringify(postSt)}`);
    }

    // Confirm subsequent normal execution succeeds after cancellation
    const postCancelRes = await engine.executeJob({
      language: 'python',
      sourceCode: 'print("POST_CANCEL_OK")\n',
      testCases: [{ id: 'post-cancel-0', stdin: '' }],
      resourceProfile: 'azure-small',
    });
    if (
      postCancelRes.cleanupFailed ||
      postCancelRes.status !== RESULT_STATUS.SUCCESS ||
      String(postCancelRes.executions?.[0]?.stdout || '').trim() !== 'POST_CANCEL_OK'
    ) {
      throw new Error(`Post-cancellation execution failed: ${JSON.stringify(postCancelRes)}`);
    }

    return {
      total: cases.length + 2,
      passed: results.length + 2,
      results,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let shutRes = null;
    let shutdownError = null;
    try {
      shutRes = await engine.shutdown({ drainTimeoutMs: 5000 });
      if (!shutRes || shutRes.ok !== true || shutRes.cleanupFailed) {
        shutdownError = new Error(`Broker engine shutdown failed: ${JSON.stringify(shutRes)}`);
      }
    } catch (err) {
      shutdownError = err;
    }
    if (shutdownError) {
      if (primaryError) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[host-native-compat] Secondary shutdown failure after execution error:', shutdownError.message);
        }
        if (primaryError instanceof Error && !primaryError.shutdownError) {
          primaryError.shutdownError = shutdownError;
        }
      } else {
        throw shutdownError;
      }
    }
  }
}

if (require.main === module) {
  if (process.platform !== 'linux') {
    console.error(
      'UNSUPPORTED_ENVIRONMENT: host-native-compat.js requires Linux namespaces, delegated cgroups v2, and nsjail'
    );
    process.exit(1);
  }

  const useBroker = process.argv.includes('--broker-mode') || Boolean(process.env.COMPAT_BROKER_SOCKET);
  const runnerPromise = useBroker ? runBrokerCompatSuite() : runHostNativeCompatSuite();

  runnerPromise
    .then((summary) => {
      for (const item of summary.results) {
        console.log(
          `PASS: ${item.name} (${item.language}) peak=${item.memoryPeakBytes ?? 'n/a'}B compilePeak=${item.compileMemoryPeakBytes ?? 'n/a'}B`
        );
      }
      console.log(`ALL PASSED: ${summary.passed}/${summary.total}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(`FAIL: ${err?.message || 'Host-native compatibility suite failed'}`);
      process.exit(1);
    });
}

module.exports = {
  HOST_NATIVE_COMPAT_CASES,
  runHostNativeCompatSuite,
  runBrokerCompatSuite,
};
