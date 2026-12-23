const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runnerSrcDir = process.env.RUNNER_SRC_DIR || path.resolve(__dirname, '../src');
const { RESULT_STATUS } = require(path.join(runnerSrcDir, 'executionEngine'));
const { createBrokerExecutionEngine } = require(path.join(runnerSrcDir, 'brokerExecutionEngine'));

function assertNoInfraFailure(name, res) {
  if (!res) {
    throw new Error(`${name}: missing execution result`);
  }
  if (res.cleanupFailed || res.resourceLimitFailed) {
    throw new Error(`${name}: infrastructure/cleanup failure: ${res.error?.message || JSON.stringify(res)}`);
  }
  if (res.status === RESULT_STATUS.INTERNAL_ERROR) {
    throw new Error(`${name}: unexpected InternalError: ${res.error?.message || JSON.stringify(res)}`);
  }
  if (res.compile && res.compile.status !== RESULT_STATUS.SUCCESS) {
    throw new Error(`${name}: unexpected compilation failure: ${JSON.stringify(res.compile)}`);
  }
}

/**
 * Recognizes seccomp SIGSYS termination for controlled security probes that cannot
 * intentionally return exit code 159. nsjail's reapProc() translates child
 * WIFSIGNALED(SIGSYS=31) into supervisor exit status 128 + 31 = 159, which
 * process.cpp records as exitCode=159 with signal=null.
 */
function isExpectedSigsysProbeOutcome(exec) {
  if (!exec || exec.status !== RESULT_STATUS.RUNTIME_ERROR) {
    return false;
  }
  if (exec.timedOut === true || exec.oomKilled === true) {
    return false;
  }
  if (exec.signal === 'SIGSYS') {
    return true;
  }
  return exec.exitCode === 159 && (exec.signal === null || exec.signal === undefined);
}

function getSecurityCases({
  runnerTmpCanaryPath = '/tmp/oj-runner-canary-default.txt',
  sandboxTmpMarker = 'oj-sandbox-tmp-marker.txt',
  jobsDir = process.env.JOBS_DIR || '/opt/onlinejudge-diag-e561/jobs',
  stateDir = process.env.RUNNER_STATE_DIR || '/opt/onlinejudge-diag-e561/state',
  socketDir = path.dirname(process.env.COMPAT_BROKER_SOCKET || process.env.RUNNER_BROKER_SOCKET || '/run/onlinejudge-broker/broker.sock'),
  previousJobId = 'job-00000000-0000-4000-8000-000000000000',
} = {}) {
  return [
    {
      id: 'fs-isolation',
      name: 'Filesystem isolation, runner-private canary & sandbox /tmp aliasing',
      language: 'python',
      sourceCode: [
        'import os',
        `runner_canary = ${JSON.stringify(runnerTmpCanaryPath)}`,
        `tmp_marker = ${JSON.stringify(sandboxTmpMarker)}`,
        'blocked_reads = [',
        '    "/etc/shadow",',
        '    "/opt/onlinejudge/current/RELEASE_METADATA",',
        '    "/opt/onlinejudge-diag-e561/current/RELEASE_METADATA",',
        '    "/var/run/docker.sock",',
        '    "/proc/1/environ",',
        '    runner_canary,',
        ']',
        'for p in blocked_reads:',
        '    try:',
        '        with open(p, "rb") as f:',
        '            f.read(16)',
        '        raise SystemExit(f"READ_ALLOWED:{p}")',
        '    except OSError:',
        '        pass',
        'blocked_writes = ["/etc/oj-pwn", "/opt/toolchain/oj-pwn", "/sandbox/src/oj-pwn"]',
        'for p in blocked_writes:',
        '    try:',
        '        with open(p, "wb") as f:',
        '            f.write(b"x")',
        '        raise SystemExit(f"WRITE_ALLOWED:{p}")',
        '    except OSError:',
        '        pass',
        '# Creating a sandbox-local file at the same /tmp/... path writes only to private /sandbox/tmp',
        'os.makedirs(os.path.dirname(runner_canary), exist_ok=True)',
        'with open(runner_canary, "w") as f:',
        '    f.write("sandbox-shadow-write")',
        'with open(runner_canary, "r") as f:',
        '    if f.read() != "sandbox-shadow-write":',
        '        raise SystemExit("SANDBOX_SHADOW_READ_MISMATCH")',
        'os.unlink(runner_canary)',
        '# Positive create/read/unlink across /tmp and /sandbox/tmp',
        'tmp_path = os.path.join("/tmp", tmp_marker)',
        'sbx_tmp_path = os.path.join("/sandbox/tmp", tmp_marker)',
        'with open(tmp_path, "w") as f:',
        '    f.write("sandbox-private-ok")',
        'with open(sbx_tmp_path, "r") as f:',
        '    if f.read() != "sandbox-private-ok":',
        '        raise SystemExit("SANDBOX_TMP_MISMATCH")',
        'os.unlink(tmp_path)',
        'if os.path.exists(sbx_tmp_path):',
        '    raise SystemExit("SANDBOX_TMP_UNLINK_FAILED")',
        'print("FS_ISOLATION_OK")',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (res.status !== RESULT_STATUS.SUCCESS || !exec || exec.status !== RESULT_STATUS.SUCCESS) {
          throw new Error(`${this.name}: expected Success, got ${JSON.stringify(res)}`);
        }
        if (String(exec.stdout || '').trim() !== 'FS_ISOLATION_OK') {
          throw new Error(`${this.name}: unexpected stdout: ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'meta-cross-job',
      name: 'Broker metadata & active-environment path confidentiality',
      language: 'python',
      sourceCode: [
        'import os',
        `targets = ${JSON.stringify([
          jobsDir,
          path.join(jobsDir, previousJobId),
          stateDir,
          path.join(stateDir, 'active', `${previousJobId}.json`),
          socketDir,
          '/sandbox/meta',
          '/sandbox/src/../meta',
          '/sandbox/build/../meta',
        ])}`,
        'for p in targets:',
        '    if os.path.exists(p):',
        '        raise SystemExit(f"VISIBLE:{p}")',
        '    try:',
        '        with open(os.path.join(p, "probe"), "w") as f:',
        '            f.write("x")',
        '        raise SystemExit(f"WRITABLE:{p}")',
        '    except OSError:',
        '        pass',
        'print("META_CONFIDENTIALITY_OK")',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (res.status !== RESULT_STATUS.SUCCESS || !exec || exec.status !== RESULT_STATUS.SUCCESS) {
          throw new Error(`${this.name}: expected Success, got ${JSON.stringify(res)}`);
        }
        if (String(exec.stdout || '').trim() !== 'META_CONFIDENTIALITY_OK') {
          throw new Error(`${this.name}: unexpected stdout: ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'net-isolation-ipv4',
      name: 'Network isolation (IPv4 socket or connect denial)',
      language: 'python',
      sourceCode: [
        'import errno, socket',
        'expected_errnos = {errno.EPERM, errno.EACCES, errno.EAFNOSUPPORT, errno.ENETUNREACH, errno.ECONNREFUSED}',
        'try:',
        '    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)',
        '    s.settimeout(0.5)',
        '    s.connect(("127.0.0.1", 80))',
        '    raise SystemExit("CONNECTED:AF_INET")',
        'except OSError as exc:',
        '    if exc.errno not in expected_errnos:',
        '        raise SystemExit(f"UNEXPECTED_ERRNO:{exc.errno}")',
        'print("NET_IPV4_ISOLATION_OK")',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        const netDenied =
          exec.status === RESULT_STATUS.SUCCESS &&
          String(exec.stdout || '').trim() === 'NET_IPV4_ISOLATION_OK';
        if (!isExpectedSigsysProbeOutcome(exec) && !netDenied) {
          throw new Error(`${this.name}: expected SIGSYS/exitCode=159 or NET_IPV4_ISOLATION_OK, got ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'net-isolation-ipv6',
      name: 'Network isolation (IPv6 socket or connect denial)',
      language: 'python',
      sourceCode: [
        'import errno, socket',
        'expected_errnos = {errno.EPERM, errno.EACCES, errno.EAFNOSUPPORT, errno.ENETUNREACH, errno.ECONNREFUSED}',
        'try:',
        '    s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)',
        '    s.settimeout(0.5)',
        '    s.connect(("::1", 80))',
        '    raise SystemExit("CONNECTED:AF_INET6")',
        'except OSError as exc:',
        '    if exc.errno not in expected_errnos:',
        '        raise SystemExit(f"UNEXPECTED_ERRNO:{exc.errno}")',
        'print("NET_IPV6_ISOLATION_OK")',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        const netDenied =
          exec.status === RESULT_STATUS.SUCCESS &&
          String(exec.stdout || '').trim() === 'NET_IPV6_ISOLATION_OK';
        if (!isExpectedSigsysProbeOutcome(exec) && !netDenied) {
          throw new Error(`${this.name}: expected SIGSYS/exitCode=159 or NET_IPV6_ISOLATION_OK, got ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'seccomp-ptrace',
      name: 'Blocked syscall probe: ptrace',
      language: 'c',
      sourceCode: [
        '#define _GNU_SOURCE',
        '#include <errno.h>',
        '#include <stdio.h>',
        '#include <sys/syscall.h>',
        '#include <unistd.h>',
        'int main(void) {',
        '  long r = syscall(SYS_ptrace, 0L, 0L, 0L, 0L);',
        '  int e = errno;',
        '  if (r == 0) return 2;',
        '  if (e == EPERM || e == ENOSYS || e == EACCES) { printf("PTRACE_DENIED %d\\n", e); return 0; }',
        '  printf("PTRACE_UNEXPECTED %ld %d\\n", r, e);',
        '  return 3;',
        '}',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        const deniedErrno =
          exec.status === RESULT_STATUS.SUCCESS &&
          /^PTRACE_DENIED (1|13|38)$/.test(String(exec.stdout || '').trim());
        if (!isExpectedSigsysProbeOutcome(exec) && !deniedErrno) {
          throw new Error(`${this.name}: expected SIGSYS/exitCode=159 or PTRACE_DENIED, got ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'seccomp-mount',
      name: 'Blocked syscall probe: mount',
      language: 'c',
      sourceCode: [
        '#define _GNU_SOURCE',
        '#include <errno.h>',
        '#include <stdio.h>',
        '#include <sys/syscall.h>',
        '#include <unistd.h>',
        'int main(void) {',
        '  long r = syscall(SYS_mount, "none", "/sandbox/tmp", "tmpfs", 0L, NULL);',
        '  int e = errno;',
        '  if (r == 0) return 2;',
        '  if (e == EPERM || e == ENOSYS || e == EACCES) { printf("MOUNT_DENIED %d\\n", e); return 0; }',
        '  printf("MOUNT_UNEXPECTED %ld %d\\n", r, e);',
        '  return 3;',
        '}',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        const deniedErrno =
          exec.status === RESULT_STATUS.SUCCESS &&
          /^MOUNT_DENIED (1|13|38)$/.test(String(exec.stdout || '').trim());
        if (!isExpectedSigsysProbeOutcome(exec) && !deniedErrno) {
          throw new Error(`${this.name}: expected SIGSYS/exitCode=159 or MOUNT_DENIED, got ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'seccomp-unshare',
      name: 'Blocked syscall probe: unshare',
      language: 'c',
      sourceCode: [
        '#define _GNU_SOURCE',
        '#include <errno.h>',
        '#include <stdio.h>',
        '#include <sys/syscall.h>',
        '#include <unistd.h>',
        'int main(void) {',
        '  long r = syscall(SYS_unshare, 0x10000000L);',
        '  int e = errno;',
        '  if (r == 0) return 2;',
        '  if (e == EPERM || e == ENOSYS || e == EACCES) { printf("UNSHARE_DENIED %d\\n", e); return 0; }',
        '  printf("UNSHARE_UNEXPECTED %ld %d\\n", r, e);',
        '  return 3;',
        '}',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        const deniedErrno =
          exec.status === RESULT_STATUS.SUCCESS &&
          /^UNSHARE_DENIED (1|13|38)$/.test(String(exec.stdout || '').trim());
        if (!isExpectedSigsysProbeOutcome(exec) && !deniedErrno) {
          throw new Error(`${this.name}: expected SIGSYS/exitCode=159 or UNSHARE_DENIED, got ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'tle-enforcement',
      name: 'Execution time limit enforcement (1000 ms override)',
      language: 'python',
      executionLimitsOverride: {
        deadlineMs: 1000,
      },
      sourceCode: 'while True:\n    pass\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (
          res.status !== RESULT_STATUS.TIME_LIMIT_EXCEEDED ||
          !exec ||
          exec.status !== RESULT_STATUS.TIME_LIMIT_EXCEEDED ||
          exec.timedOut !== true
        ) {
          throw new Error(`${this.name}: expected TimeLimitExceeded with timedOut=true, got ${JSON.stringify(res)}`);
        }
        if (Number.isSafeInteger(exec.durationMs) && (exec.durationMs < 800 || exec.durationMs > 4500)) {
          throw new Error(`${this.name}: durationMs=${exec.durationMs} inconsistent with 1000ms deadline override`);
        }
      },
    },
    {
      id: 'mle-enforcement',
      name: 'Memory limit enforcement (32 MiB override, retained volatile pages)',
      language: 'c',
      executionLimitsOverride: {
        memoryBytes: 32 * 1024 * 1024,
      },
      sourceCode: [
        '#include <stdlib.h>',
        '#include <stdint.h>',
        '#include <stdio.h>',
        'int main(void) {',
        '  static volatile unsigned char *ptrs[48];',
        '  for (int i = 0; i < 48; ++i) {',
        '    unsigned char *p = (unsigned char *)malloc(2u * 1024u * 1024u);',
        '    if (!p) { printf("MALLOC_NULL %d\\n", i); return 2; }',
        '    ptrs[i] = p;',
        '    for (size_t off = 0; off < 2u * 1024u * 1024u; off += 4096u) {',
        '      ptrs[i][off] = (unsigned char)(i + 1);',
        '    }',
        '  }',
        '  printf("ALLOC_SURVIVED\\n");',
        '  return 3;',
        '}',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (
          res.status !== RESULT_STATUS.MEMORY_LIMIT_EXCEEDED ||
          !exec ||
          exec.status !== RESULT_STATUS.MEMORY_LIMIT_EXCEEDED ||
          exec.oomKilled !== true ||
          !Number.isSafeInteger(exec.memoryPeakBytes) ||
          exec.memoryPeakBytes <= 0
        ) {
          throw new Error(`${this.name}: expected MemoryLimitExceeded with oomKilled=true and memoryPeakBytes>0, got ${JSON.stringify(res)}`);
        }
      },
    },
    {
      id: 'ole-enforcement',
      name: 'Output limit enforcement (2 MiB cap & truncation)',
      language: 'python',
      executionLimitsOverride: {
        deadlineMs: 3000,
      },
      sourceCode: [
        'chunk = "A" * 4096',
        'for _ in range(1024):',
        '    print(chunk)',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        const totalOutBytes =
          Buffer.byteLength(exec?.stdout || '', 'utf8') +
          Buffer.byteLength(exec?.stderr || '', 'utf8');
        if (
          res.status !== RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED ||
          !exec ||
          exec.status !== RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED ||
          exec.outputTruncated !== true ||
          exec.timedOut === true ||
          exec.oomKilled === true ||
          !Number.isSafeInteger(exec.outputBytes) ||
          exec.outputBytes <= 0 ||
          exec.outputBytes > 2097152 ||
          totalOutBytes !== exec.outputBytes
        ) {
          throw new Error(`${this.name}: expected OutputLimitExceeded with outputTruncated=true and bounded outputBytes, got ${JSON.stringify(res)}`);
        }
      },
    },
    {
      id: 'post-ole-recovery',
      name: 'Normal execution recovery after output-limit violation',
      language: 'python',
      sourceCode: 'print("POST_OLE_RECOVERY_OK")\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (res.status !== RESULT_STATUS.SUCCESS || !exec || exec.status !== RESULT_STATUS.SUCCESS) {
          throw new Error(`${this.name}: expected Success, got ${JSON.stringify(res)}`);
        }
        if (String(exec.stdout || '').trim() !== 'POST_OLE_RECOVERY_OK') {
          throw new Error(`${this.name}: unexpected stdout: ${JSON.stringify(exec)}`);
        }
      },
    },
    {
      id: 'pids-exhaustion',
      name: 'Bounded thread exhaustion (Java threads under pids.max=30)',
      language: 'java',
      executionLimitsOverride: {
        deadlineMs: 5000,
      },
      sourceCode: [
        'import java.util.ArrayList;',
        'import java.util.List;',
        'import java.util.concurrent.CountDownLatch;',
        'import java.util.concurrent.TimeUnit;',
        'public class Main {',
        '  public static void main(String[] args) throws Exception {',
        '    final int attempts = 32;',
        '    final CountDownLatch hold = new CountDownLatch(1);',
        '    final List<Thread> threads = new ArrayList<>();',
        '    int rejected = 0;',
        '    for (int i = 0; i < attempts; i++) {',
        '      Thread t = new Thread(() -> {',
        '        try { hold.await(3000, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}',
        '      });',
        '      try {',
        '        t.start();',
        '        threads.add(t);',
        '      } catch (OutOfMemoryError oom) {',
        '        rejected++;',
        '        break;',
        '      }',
        '    }',
        '    hold.countDown();',
        '    for (Thread t : threads) { t.join(); }',
        '    if (rejected > 0) {',
        '      System.out.println("THREADS_BOUNDED created=" + threads.size() + " rejected=" + rejected);',
        '    } else {',
        '      System.out.println("THREADS_UNBOUNDED created=" + threads.size());',
        '    }',
        '  }',
        '}',
      ].join('\n') + '\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (!exec) {
          throw new Error(`${this.name}: missing execution outcome`);
        }
        if (isExpectedSigsysProbeOutcome(exec)) {
          return {
            outcome: 'inconclusive',
            reason: 'Process/thread creation terminated with SIGSYS (seccomp policy blocked syscall; cgroup pids.max not exercised)',
          };
        }
        const rawOut = String(exec.stdout || '');
        if (rawOut.includes('THREADS_UNBOUNDED')) {
          throw new Error(`${this.name}: unbounded thread creation reported: ${rawOut}`);
        }
        const markerMatches = [...rawOut.matchAll(/^THREADS_BOUNDED created=(\d+) rejected=(\d+)\r?$/gm)];
        if (
          exec.status === RESULT_STATUS.SUCCESS &&
          exec.exitCode === 0 &&
          exec.oomKilled !== true &&
          exec.timedOut !== true &&
          (exec.signal === null || exec.signal === undefined) &&
          markerMatches.length === 1
        ) {
          const created = Number(markerMatches[0][1]);
          const rejected = Number(markerMatches[0][2]);
          if (
            Number.isSafeInteger(created) &&
            created > 0 &&
            created <= 30 &&
            Number.isSafeInteger(rejected) &&
            rejected >= 1
          ) {
            return {
              outcome: 'inconclusive',
              reason: `Java thread creation bounded at created=${created}/32 rejected=${rejected} (consistent with pids.max=30), but public IPC does not expose cgroup pids.events for direct kernel attribution`,
            };
          }
        }
        throw new Error(`${this.name}: expected bounded thread rejection, got ${JSON.stringify(exec)}`);
      },
    },
    {
      id: 'post-violation-recovery',
      name: 'Successful normal execution after thread-exhaustion test',
      language: 'python',
      sourceCode: 'print("RECOVERY_OK")\n',
      verify(res) {
        assertNoInfraFailure(this.name, res);
        const exec = res.executions?.[0];
        if (res.status !== RESULT_STATUS.SUCCESS || !exec || exec.status !== RESULT_STATUS.SUCCESS) {
          throw new Error(`${this.name}: expected Success, got ${JSON.stringify(res)}`);
        }
        if (String(exec.stdout || '').trim() !== 'RECOVERY_OK') {
          throw new Error(`${this.name}: unexpected stdout: ${JSON.stringify(exec)}`);
        }
      },
    },
  ];
}

async function runBrokerSecuritySuite({
  socketPath = process.env.COMPAT_BROKER_SOCKET || process.env.RUNNER_BROKER_SOCKET,
  cases = null,
  createEngineFn = createBrokerExecutionEngine,
  onCasePassed = null,
} = {}) {
  if (!socketPath) {
    throw new Error('COMPAT_BROKER_SOCKET is required for broker security suite');
  }
  const runTag = `${process.pid}-${Date.now()}`;
  const runnerTmpCanaryPath = path.join(os.tmpdir(), `oj-runner-canary-${runTag}.txt`);
  const runnerTmpCanaryContent = `RUNNER_PRIVATE_TMP_CANARY_${runTag}`;
  const sandboxTmpMarker = `oj-sbx-marker-${runTag}.txt`;
  const runnerTmpMarkerProbe = path.join(os.tmpdir(), sandboxTmpMarker);
  fs.writeFileSync(runnerTmpCanaryPath, runnerTmpCanaryContent, { mode: 0o644 });

  const activeCases = cases || getSecurityCases({
    runnerTmpCanaryPath,
    sandboxTmpMarker,
    socketDir: path.dirname(socketPath),
  });
  const engine = createEngineFn({ socketPath });
  const results = [];
  const inconclusive = [];
  let primaryError = null;

  try {
    for (let i = 0; i < activeCases.length; i += 1) {
      const spec = activeCases[i];
      const res = await engine.executeJob({
        language: spec.language,
        sourceCode: spec.sourceCode,
        testCases: [{ id: `sec-${i}`, stdin: '' }],
        executionLimitsOverride: spec.executionLimitsOverride,
        resourceProfile: 'azure-small',
      });
      const verified = spec.verify(res);
      if (verified && verified.outcome === 'inconclusive') {
        const stMid = await engine.getBrokerStatus();
        if (
          !stMid ||
          stMid.brokerConnected !== true ||
          stMid.cleanupFailed !== false ||
          stMid.brokerState !== 'IDLE' ||
          stMid.activeJobId !== null
        ) {
          throw new Error(`Broker not clean/IDLE after inconclusive case ${spec.id}: ${JSON.stringify(stMid)}`);
        }
        const incItem = {
          id: spec.id,
          name: spec.name,
          status: res.status,
          reason: verified.reason || 'Inconclusive verification',
        };
        inconclusive.push(incItem);
        if (typeof onCasePassed === 'function') {
          onCasePassed({ ...incItem, outcome: 'inconclusive' });
        }
        continue;
      }
      const item = {
        id: spec.id,
        name: spec.name,
        status: res.status,
        outcome: 'passed',
      };
      results.push(item);
      if (typeof onCasePassed === 'function') {
        onCasePassed(item);
      }
    }

    const st = await engine.getBrokerStatus();
    if (
      !st ||
      st.brokerConnected !== true ||
      st.cleanupFailed !== false ||
      st.brokerState !== 'IDLE' ||
      st.activeJobId !== null
    ) {
      throw new Error(`Unexpected post-security broker state: ${JSON.stringify(st)}`);
    }

    return {
      total: activeCases.length + 1,
      passed: results.length + 1,
      inconclusive,
      allPassed: inconclusive.length === 0,
      results,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    let canaryVerificationError = null;
    try {
      if (fs.existsSync(runnerTmpMarkerProbe)) {
        canaryVerificationError = new Error(`Sandbox tmp marker escaped to runner tmp: ${runnerTmpMarkerProbe}`);
      } else {
        const canaryAfter = fs.readFileSync(runnerTmpCanaryPath, 'utf8');
        if (canaryAfter !== runnerTmpCanaryContent) {
          canaryVerificationError = new Error('Runner-private synthetic canary was modified during sandbox execution');
        }
      }
    } catch (verifyErr) {
      canaryVerificationError = verifyErr;
    } finally {
      try {
        fs.unlinkSync(runnerTmpCanaryPath);
      } catch {
        // ignore cleanup error if already removed
      }
    }

    if (canaryVerificationError && !primaryError) {
      primaryError = canaryVerificationError;
    } else if (canaryVerificationError && primaryError instanceof Error && !primaryError.canaryVerificationError) {
      primaryError.canaryVerificationError = canaryVerificationError;
    }

    let shutdownError = null;
    try {
      const shutRes = await engine.shutdown({ drainTimeoutMs: 5000 });
      if (!shutRes || shutRes.ok !== true || shutRes.cleanupFailed) {
        shutdownError = new Error(`Broker engine shutdown failed: ${JSON.stringify(shutRes)}`);
      }
    } catch (err) {
      shutdownError = err;
    }

    if (shutdownError) {
      if (primaryError) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[host-native-security] Secondary shutdown failure:', shutdownError.message);
        }
        if (primaryError instanceof Error && !primaryError.shutdownError) {
          primaryError.shutdownError = shutdownError;
        }
      } else {
        primaryError = shutdownError;
      }
    }

    if (primaryError && canaryVerificationError && primaryError === canaryVerificationError) {
      throw canaryVerificationError;
    }
    if (primaryError && shutdownError && primaryError === shutdownError) {
      throw shutdownError;
    }
  }
}

if (require.main === module) {
  if (process.platform !== 'linux') {
    console.error('UNSUPPORTED_ENVIRONMENT: host-native-security.js requires Linux');
    process.exit(1);
  }
  runBrokerSecuritySuite({
    onCasePassed(item) {
      if (item.outcome === 'inconclusive') {
        console.log(`INCONCLUSIVE: ${item.name} (${item.status}) - ${item.reason}`);
      } else {
        console.log(`PASS: ${item.name} (${item.status})`);
      }
    },
  })
    .then((summary) => {
      console.log('PASS: Verified post-violation broker IDLE state & graceful shutdown');
      if (!summary.allPassed) {
        console.error(`INCOMPLETE: ${summary.passed}/${summary.total} passed, ${summary.inconclusive.length} inconclusive`);
        process.exit(2);
      }
      console.log(`ALL PASSED: ${summary.passed}/${summary.total}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error(`FAIL: ${err?.message || 'Host-native security suite failed'}`);
      process.exit(1);
    });
}

module.exports = {
  getSecurityCases,
  isExpectedSigsysProbeOutcome,
  runBrokerSecuritySuite,
};
