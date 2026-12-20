#!/usr/bin/env bash
set -uo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
RUNNER_DIR="$BASE_DIR/runner"
JOBS_DIR="$BASE_DIR/jobs"
FAILED=0
CREATED_JOBS=()

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1${2:+ ($2)}"
  FAILED=1
}

cleanup_all() {
  local j
  for j in "${CREATED_JOBS[@]:-}"; do
    [ -n "$j" ] || continue
    JOBS_DIR="$JOBS_DIR" node -e '
      const { cleanupJobWorkspace } = require(process.argv[1]);
      cleanupJobWorkspace(process.argv[2]).catch(() => {});
    ' "$RUNNER_DIR/src/workspace.js" "$j" >/dev/null 2>&1 || true
  done
}
trap cleanup_all EXIT

run_node_check() {
  local label="$1"
  shift
  local out
  if ! out="$(JOBS_DIR="$JOBS_DIR" ONLINEJUDGE_BASE_DIR="$BASE_DIR" node "$@" 2>&1)"; then
    fail "$label" "$out"
    return 1
  fi
  pass "$label"
  return 0
}

# Integration smoke test (Linux + real namespaces, Kafel seccomp, and cgroups v2 required).
if [ "$(uname -s)" != "Linux" ]; then
  echo "UNSUPPORTED_ENVIRONMENT: seccomp-smoke-test.sh requires Linux namespaces and cgroups v2" >&2
  exit 1
fi

# 1. Verify Seccomp, UID/GID 65534, zero caps, NoNewPrivs, and cgroup limits via host-side inspection
test_seccomp_active() {
  local job_id="seccomp-active-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Host-side inspection confirms Seccomp:2, UID/GID 65534, CapEff:0, NoNewPrivs:1, and cgroup limits" -e '
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { createJobCgroup, cleanupJobCgroup } = require(process.argv[2]);
    const { getExecutionLimits } = require(process.argv[3]);
    const { buildNsjailArgs, runWithMonotonicDeadline } = require(process.argv[4]);
    (async () => {
      const jobId = process.argv[5];
      const ws = await createJobWorkspace(jobId, { "wait.py": "import time\ntime.sleep(3)\n" });
      const { jobCgroupDir } = await createJobCgroup(jobId);
      const limits = getExecutionLimits("python", { deadlineMs: 5000 });
      const args = buildNsjailArgs({
        language: "python",
        phase: "execute",
        command: ["/opt/toolchain/bin/python3", "/sandbox/src/wait.py"],
        srcDir: ws.srcDir,
        buildMode: "none",
        jobCgroupDir,
        limits,
      });

      const ac = new AbortController();
      const runPromise = runWithMonotonicDeadline({
        args,
        deadlineMs: limits.deadlineMs,
        jobCgroupDir,
        abortSignal: ac.signal,
      });

      let verified = false;
      try {
        const deadline = Date.now() + 3500;
        while (Date.now() < deadline) {
          const entries = await fs.readdir(jobCgroupDir, { withFileTypes: true }).catch(() => []);
          const child = entries.find((e) => e.isDirectory() && e.name.startsWith("NSJAIL."));
          if (child) {
            const childDir = path.join(jobCgroupDir, child.name);
            const procsRaw = await fs.readFile(path.join(childDir, "cgroup.procs"), "utf8").catch(() => "");
            const pid = procsRaw.trim().split(/\s+/).find((t) => /^[1-9]\d*$/.test(t));
            if (pid) {
              const status = await fs.readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
              const cg = await fs.readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => "");
              const memMax = (await fs.readFile(path.join(childDir, "memory.max"), "utf8").catch(() => "")).trim();
              const swapMax = (await fs.readFile(path.join(childDir, "memory.swap.max"), "utf8").catch(() => "")).trim();
              const pidsMax = (await fs.readFile(path.join(childDir, "pids.max"), "utf8").catch(() => "")).trim();
              const cpuMax = (await fs.readFile(path.join(childDir, "cpu.max"), "utf8").catch(() => "")).trim();

              if (!/^Uid:\s+65534\s+65534\s+65534\s+65534$/m.test(status)) throw new Error(`Unexpected Uid in /proc/${pid}/status:\n${status}`);
              if (!/^Gid:\s+65534\s+65534\s+65534\s+65534$/m.test(status)) throw new Error(`Unexpected Gid in /proc/${pid}/status:\n${status}`);
              if (!/^CapEff:\s+0000000000000000$/m.test(status)) throw new Error(`Expected zero CapEff:\n${status}`);
              if (!/^NoNewPrivs:\s+1$/m.test(status)) throw new Error(`Expected NoNewPrivs: 1:\n${status}`);
              if (!/^Seccomp:\s+2$/m.test(status)) throw new Error(`Expected Seccomp: 2:\n${status}`);
              if (!/^Seccomp_filters:\s+[1-9]\d*$/m.test(status)) throw new Error(`Expected Seccomp_filters >= 1:\n${status}`);
              if (!cg.includes(jobId)) throw new Error(`Unexpected cgroup membership ${cg}`);
              if (memMax !== String(limits.memoryBytes)) throw new Error(`Unexpected memory.max=${memMax}`);
              if (swapMax !== "0") throw new Error(`Unexpected memory.swap.max=${swapMax}`);
              if (pidsMax !== String(limits.pidsMax)) throw new Error(`Unexpected pids.max=${pidsMax}`);
              if (!cpuMax.startsWith("1000000 ")) throw new Error(`Unexpected cpu.max=${cpuMax}`);

              verified = true;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        if (!verified) throw new Error("Did not observe active sandbox PID for host-side seccomp/proc inspection");
      } finally {
        ac.abort();
        await runPromise.catch(() => {});
        await cleanupJobCgroup(jobCgroupDir);
        await cleanupJobWorkspace(jobId);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/cgroups.js" "$RUNNER_DIR/src/resourceLimits.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 2 & 3. C, C++, Java compilation and all 5 languages execution under seccomp policies
test_compile_and_execute_all_languages() {
  local job_id="seccomp-langs-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "C, C++, Java compilation and all 5 language runtimes succeed under seccomp" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const base = process.argv[3];

      // C compile + execute
      const wsC = await createJobWorkspace(`${base}-c`, { "main.c": "#include <stdio.h>\nint main(void){printf(\"Hello, C!\\n\");return 0;}\n" });
      try {
        const c1 = await runSandboxedJob({ jobId: `${base}-c-comp`, language: "c", phase: "compile", command: ["/opt/toolchain/bin/gcc", "/sandbox/src/main.c", "-o", "/sandbox/build/main"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (c1.exitCode !== 0) throw new Error(`C compile failed: rc=${c1.exitCode} sig=${c1.signal} err=${c1.stderr}`);
        const c2 = await runSandboxedJob({ jobId: `${base}-c-exec`, language: "c", phase: "execute", command: ["/sandbox/build/main"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (c2.exitCode !== 0 || c2.stdout.trim() !== "Hello, C!") throw new Error(`C exec failed: rc=${c2.exitCode} sig=${c2.signal} out=${c2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-c`); }

      // C++ compile + execute
      const wsCpp = await createJobWorkspace(`${base}-cpp`, { "main.cpp": "#include <iostream>\nint main(){std::cout<<\"Hello, C++!\"<<std::endl;return 0;}\n" });
      try {
        const x1 = await runSandboxedJob({ jobId: `${base}-cpp-comp`, language: "cpp", phase: "compile", command: ["/opt/toolchain/bin/g++", "/sandbox/src/main.cpp", "-o", "/sandbox/build/main"], srcDir: wsCpp.srcDir, buildDir: wsCpp.buildDir });
        if (x1.exitCode !== 0) throw new Error(`C++ compile failed: rc=${x1.exitCode} sig=${x1.signal} err=${x1.stderr}`);
        const x2 = await runSandboxedJob({ jobId: `${base}-cpp-exec`, language: "cpp", phase: "execute", command: ["/sandbox/build/main"], srcDir: wsCpp.srcDir, buildDir: wsCpp.buildDir });
        if (x2.exitCode !== 0 || x2.stdout.trim() !== "Hello, C++!") throw new Error(`C++ exec failed: rc=${x2.exitCode} sig=${x2.signal} out=${x2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-cpp`); }

      // Java compile + execute
      const wsJava = await createJobWorkspace(`${base}-java`, { "Main.java": "public class Main{public static void main(String[] a){System.out.println(\"Hello, Java!\");}}\n" });
      try {
        const j1 = await runSandboxedJob({ jobId: `${base}-java-comp`, language: "java", phase: "compile", command: ["/opt/toolchain/bin/javac", "-J-Xmx256m", "-d", "/sandbox/build", "/sandbox/src/Main.java"], srcDir: wsJava.srcDir, buildDir: wsJava.buildDir });
        if (j1.exitCode !== 0) throw new Error(`Java compile failed: rc=${j1.exitCode} sig=${j1.signal} err=${j1.stderr}`);
        const j2 = await runSandboxedJob({ jobId: `${base}-java-exec`, language: "java", phase: "execute", command: ["/opt/toolchain/bin/java", "-Xmx256m", "-Djava.io.tmpdir=/sandbox/tmp", "-cp", "/sandbox/build", "Main"], srcDir: wsJava.srcDir, buildDir: wsJava.buildDir });
        if (j2.exitCode !== 0 || j2.stdout.trim() !== "Hello, Java!") throw new Error(`Java exec failed: rc=${j2.exitCode} sig=${j2.signal} out=${j2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-java`); }

      // Python execute
      const wsPy = await createJobWorkspace(`${base}-py`, { "main.py": "print(\"Hello, Python!\")\n" });
      try {
        const p1 = await runSandboxedJob({ jobId: `${base}-py-exec`, language: "python", phase: "execute", command: ["/opt/toolchain/bin/python3", "/sandbox/src/main.py"], srcDir: wsPy.srcDir, buildMode: "none" });
        if (p1.exitCode !== 0 || p1.stdout.trim() !== "Hello, Python!") throw new Error(`Python exec failed: rc=${p1.exitCode} sig=${p1.signal} out=${p1.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-py`); }

      // JavaScript execute
      const wsJs = await createJobWorkspace(`${base}-js`, { "main.js": "console.log(\"Hello, JavaScript!\");\n" });
      try {
        const n1 = await runSandboxedJob({ jobId: `${base}-js-exec`, language: "javascript", phase: "execute", command: ["/opt/toolchain/bin/node", "/sandbox/src/main.js"], srcDir: wsJs.srcDir, buildMode: "none" });
        if (n1.exitCode !== 0 || n1.stdout.trim() !== "Hello, JavaScript!") throw new Error(`JS exec failed: rc=${n1.exitCode} sig=${n1.signal} out=${n1.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-js`); }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 4. Legitimate memory allocation and runtime operations work
test_legitimate_runtime_operations() {
  local job_id="seccomp-memops-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Legitimate memory allocation and runtime operations succeed" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const base = process.argv[3];
      const cCode = [
        "#include <stdio.h>",
        "#include <stdlib.h>",
        "#include <sys/mman.h>",
        "int main(void) {",
        "  char *heap = malloc(1024 * 1024);",
        "  if (!heap) return 1;",
        "  heap[0] = 42;",
        "  free(heap);",
        "  void *p = mmap(NULL, 4096 * 16, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);",
        "  if (p == MAP_FAILED) return 2;",
        "  ((char *)p)[0] = 7;",
        "  if (munmap(p, 4096 * 16) != 0) return 3;",
        "  printf(\"MEM_OK\\n\");",
        "  return 0;",
        "}",
      ].join("\n") + "\n";

      const wsC = await createJobWorkspace(`${base}-c`, { "mem.c": cCode });
      try {
        const comp = await runSandboxedJob({ jobId: `${base}-c-comp`, language: "c", phase: "compile", command: ["/opt/toolchain/bin/gcc", "/sandbox/src/mem.c", "-o", "/sandbox/build/mem"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (comp.exitCode !== 0) throw new Error(`C mem compile failed: ${comp.stderr}`);
        const exec = await runSandboxedJob({ jobId: `${base}-c-exec`, language: "c", phase: "execute", command: ["/sandbox/build/mem"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (exec.exitCode !== 0 || exec.stdout.trim() !== "MEM_OK") throw new Error(`C mem exec failed: rc=${exec.exitCode} sig=${exec.signal} out=${exec.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-c`); }

      const pyCode = [
        "import json, math, os",
        "with open(\"/sandbox/tmp/data.json\", \"w\") as f:",
        "    json.dump({\"sq\": math.isqrt(144)}, f)",
        "with open(\"/sandbox/tmp/data.json\") as f:",
        "    d = json.load(f)",
        "os.unlink(\"/sandbox/tmp/data.json\")",
        "assert d[\"sq\"] == 12",
        "print(\"PY_RUNTIME_OK\")",
      ].join("\n") + "\n";

      const wsPy = await createJobWorkspace(`${base}-py`, { "ops.py": pyCode });
      try {
        const p = await runSandboxedJob({ jobId: `${base}-py-exec`, language: "python", phase: "execute", command: ["/opt/toolchain/bin/python3", "/sandbox/src/ops.py"], srcDir: wsPy.srcDir, buildMode: "none" });
        if (p.exitCode !== 0 || p.stdout.trim() !== "PY_RUNTIME_OK") throw new Error(`Python ops failed: rc=${p.exitCode} sig=${p.signal} out=${p.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-py`); }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 5. Required Java and JavaScript thread creation works
test_java_and_js_threads() {
  local job_id="seccomp-threads-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Java and JavaScript legitimate thread creation succeeds" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const base = process.argv[3];

      const javaCode = [
        "import java.util.concurrent.atomic.AtomicInteger;",
        "public class Main {",
        "  public static void main(String[] args) throws Exception {",
        "    AtomicInteger count = new AtomicInteger(0);",
        "    Thread[] threads = new Thread[4];",
        "    for (int i = 0; i < threads.length; i++) {",
        "      threads[i] = new Thread(count::incrementAndGet);",
        "      threads[i].start();",
        "    }",
        "    for (Thread t : threads) t.join();",
        "    System.out.println(\"JAVA_THREADS:\" + count.get());",
        "  }",
        "}",
      ].join("\n") + "\n";

      const wsJ = await createJobWorkspace(`${base}-java`, { "Main.java": javaCode });
      try {
        const jc = await runSandboxedJob({ jobId: `${base}-java-c`, language: "java", phase: "compile", command: ["/opt/toolchain/bin/javac", "-J-Xmx256m", "-d", "/sandbox/build", "/sandbox/src/Main.java"], srcDir: wsJ.srcDir, buildDir: wsJ.buildDir });
        if (jc.exitCode !== 0) throw new Error(`Java thread compile failed: ${jc.stderr}`);
        const je = await runSandboxedJob({ jobId: `${base}-java-e`, language: "java", phase: "execute", command: ["/opt/toolchain/bin/java", "-Xmx256m", "-Djava.io.tmpdir=/sandbox/tmp", "-cp", "/sandbox/build", "Main"], srcDir: wsJ.srcDir, buildDir: wsJ.buildDir });
        if (je.exitCode !== 0 || je.stdout.trim() !== "JAVA_THREADS:4") throw new Error(`Java thread exec failed: rc=${je.exitCode} sig=${je.signal} out=${je.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-java`); }

      const jsCode = [
        "const { Worker, isMainThread, parentPort, workerData } = require(\"node:worker_threads\");",
        "if (isMainThread) {",
        "  const w = new Worker(__filename, { workerData: 21 });",
        "  w.on(\"message\", (msg) => console.log(\"JS_THREAD:\" + msg));",
        "  w.on(\"error\", (e) => { console.error(e); process.exit(1); });",
        "} else {",
        "  parentPort.postMessage(workerData * 2);",
        "}",
      ].join("\n") + "\n";

      const wsJs = await createJobWorkspace(`${base}-js`, { "threads.js": jsCode });
      try {
        const ne = await runSandboxedJob({ jobId: `${base}-js-e`, language: "javascript", phase: "execute", command: ["/opt/toolchain/bin/node", "/sandbox/src/threads.js"], srcDir: wsJs.srcDir, buildMode: "none" });
        if (ne.exitCode !== 0 || ne.stdout.trim() !== "JS_THREAD:42") throw new Error(`JS worker_threads failed: rc=${ne.exitCode} sig=${ne.signal} out=${ne.stdout} err=${ne.stderr}`);
      } finally { await cleanupJobWorkspace(`${base}-js`); }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 6 & 7. Restricted syscalls, namespace creation, and external network syscalls are killed by seccomp
test_blocked_syscalls_and_cleanup() {
  local job_id="seccomp-block-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Restricted syscalls (mount, ptrace, bpf, perf_event_open, init_module, reboot, unshare, clone_ns, AF_INET socket) killed by seccomp and cleaned up" -e '
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { prepareJobsCgroupParent } = require(process.argv[2]);
    const { runSandboxedJob } = require(process.argv[3]);
    (async () => {
      const base = process.argv[4];
      const probeSrc = [
        "#include <string.h>",
        "#include <sys/socket.h>",
        "#include <sys/syscall.h>",
        "#include <unistd.h>",
        "#include <signal.h>",
        "int main(int argc, char **argv) {",
        "  if (argc < 2) return 2;",
        "  const char *op = argv[1];",
        "  if (strcmp(op, \"mount\") == 0) return (int)syscall(SYS_mount, \"none\", \"/sandbox/tmp\", \"tmpfs\", 0, NULL);",
        "  if (strcmp(op, \"ptrace\") == 0) return (int)syscall(SYS_ptrace, 0, 1, 0, 0);",
        "  if (strcmp(op, \"bpf\") == 0) return (int)syscall(SYS_bpf, 0, NULL, 0);",
        "  if (strcmp(op, \"perf\") == 0) return (int)syscall(SYS_perf_event_open, NULL, 0, -1, -1, 0);",
        "  if (strcmp(op, \"module\") == 0) return (int)syscall(SYS_init_module, NULL, 0, \"\");",
        "  if (strcmp(op, \"reboot\") == 0) return (int)syscall(SYS_reboot, 0, 0, 0, NULL);",
        "  if (strcmp(op, \"unshare\") == 0) return (int)syscall(SYS_unshare, 0x10000000);",
        "  if (strcmp(op, \"clone_ns\") == 0) return (int)syscall(SYS_clone, 0x40000000 | SIGCHLD, 0, 0, 0, 0);",
        "  if (strcmp(op, \"socket_inet\") == 0) return (int)syscall(SYS_socket, AF_INET, SOCK_STREAM, 0);",
        "  return 3;",
        "}",
      ].join("\n") + "\n";

      const ws = await createJobWorkspace(base, { "probe.c": probeSrc });
      try {
        const comp = await runSandboxedJob({
          jobId: `${base}-comp`,
          language: "c",
          phase: "compile",
          command: ["/opt/toolchain/bin/gcc", "/sandbox/src/probe.c", "-o", "/sandbox/build/probe"],
          srcDir: ws.srcDir,
          buildDir: ws.buildDir,
        });
        if (comp.exitCode !== 0) throw new Error(`Probe compile failed: ${comp.stderr}`);

        const ops = ["mount", "ptrace", "bpf", "perf", "module", "reboot", "unshare", "clone_ns", "socket_inet"];
        const { jobsParent } = await prepareJobsCgroupParent();

        for (const op of ops) {
          const opJobId = `${base}-${op}`;
          const res = await runSandboxedJob({
            jobId: opJobId,
            language: "c",
            phase: "execute",
            command: ["/sandbox/build/probe", op],
            srcDir: ws.srcDir,
            buildDir: ws.buildDir,
            quiet: false,
          });
          const killedBySigsys = res.exitCode === 159 || res.signal === "SIGSYS" || /SIGSYS/.test(res.stderr);
          if (!killedBySigsys) {
            throw new Error(`Op "${op}" was NOT killed by seccomp SIGSYS (rc=${res.exitCode} sig=${res.signal} stderr=${res.stderr})`);
          }

          let cgroupExists = true;
          try { await fs.access(path.join(jobsParent, opJobId)); } catch (e) { if (e.code === "ENOENT") cgroupExists = false; }
          if (cgroupExists) {
            throw new Error(`Cgroup directory still exists after violation for op "${op}"`);
          }
        }
      } finally {
        await cleanupJobWorkspace(base);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/cgroups.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 8. Missing or invalid seccomp policies fail closed and prevent execution
test_fail_closed_policies() {
  local job_id="seccomp-failclosed-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Missing or invalid seccomp policies fail closed without execution" -e '
    const fs = require("node:fs/promises");
    const os = require("node:os");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const jobId = process.argv[3];
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oj-bad-seccomp-"));
      const ws = await createJobWorkspace(jobId, { "ok.py": "print(\"SHOULD_NOT_RUN\")\n" });

      try {
        // Missing policy file
        let missingRejected = false;
        try {
          await runSandboxedJob({
            jobId: `${jobId}-miss`,
            language: "python",
            phase: "execute",
            command: ["/opt/toolchain/bin/python3", "/sandbox/src/ok.py"],
            srcDir: ws.srcDir,
            buildMode: "none",
            seccompPolicyPath: path.join(tmpDir, "missing.kafel"),
          });
        } catch (err) {
          if (err.code === "SECCOMP_POLICY_MISSING") missingRejected = true;
        }
        if (!missingRejected) throw new Error("Missing seccomp policy did not fail closed");

        // Invalid Kafel syntax (passes basic header check, must be rejected by nsjail Kafel compiler)
        const badSyntaxPolicy = path.join(tmpDir, "bad_syntax.kafel");
        await fs.writeFile(badSyntaxPolicy, "POLICY bad { ALLOW { nonexistent_syscall_xyz } }\nUSE bad DEFAULT KILL\n", "utf8");
        const badRes = await runSandboxedJob({
          jobId: `${jobId}-bad`,
          language: "python",
          phase: "execute",
          command: ["/opt/toolchain/bin/python3", "/sandbox/src/ok.py"],
          srcDir: ws.srcDir,
          buildMode: "none",
          seccompPolicyPath: badSyntaxPolicy,
        });
        if (badRes.exitCode === 0 || badRes.stdout.includes("SHOULD_NOT_RUN")) {
          throw new Error(`Invalid seccomp policy allowed execution: rc=${badRes.exitCode} out=${badRes.stdout}`);
        }
      } finally {
        await cleanupJobWorkspace(jobId);
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

test_seccomp_active
test_compile_and_execute_all_languages
test_legitimate_runtime_operations
test_java_and_js_threads
test_blocked_syscalls_and_cleanup
test_fail_closed_policies

exit "$FAILED"
