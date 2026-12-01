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

# 1. Verify required cgroups v2 controllers and writable cgroups v2 subtree
test_cgroups_available() {
  run_node_check "Required cgroups v2 controllers (cpu, memory, pids) available and writable" -e '
    const { prepareJobsCgroupParent } = require(process.argv[1]);
    (async () => {
      const info = await prepareJobsCgroupParent();
      console.log("CGROUP_READY", info.jobsParent);
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/cgroups.js"
}

# 2. Verify per-job cgroup creation and cleanup
test_per_job_cgroup_lifecycle() {
  run_node_check "Per-job cgroup creation and cleanup" -e '
    const fs = require("node:fs/promises");
    const { createJobCgroup, cleanupJobCgroup } = require(process.argv[1]);
    (async () => {
      const { jobCgroupDir } = await createJobCgroup("cg-smoke-lifecycle");
      await fs.access(jobCgroupDir);
      await cleanupJobCgroup(jobCgroupDir);
      let removed = false;
      try { await fs.access(jobCgroupDir); } catch (e) { if (e.code === "ENOENT") removed = true; }
      if (!removed) throw new Error(`Job cgroup not removed: ${jobCgroupDir}`);
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/cgroups.js"
}

# 3. Verify configured memory, PID, and CPU limits are visible in active child cgroup
test_active_child_cgroup_limits() {
  local job_id="cg-smoke-inspect-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Configured memory, PID, and CPU limits visible in active NSJAIL child cgroup" -e '
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { createJobCgroup, cleanupJobCgroup } = require(process.argv[2]);
    const { getExecutionLimits } = require(process.argv[3]);
    const { buildNsjailArgs, runWithMonotonicDeadline } = require(process.argv[4]);
    (async () => {
      const jobId = process.argv[5];
      const ws = await createJobWorkspace(jobId, { "wait.py": "import time\ntime.sleep(1.5)\n" });
      const { jobCgroupDir } = await createJobCgroup(jobId);
      const limits = getExecutionLimits("python", { deadlineMs: 4000 });
      const args = buildNsjailArgs({
        language: "python",
        command: ["/opt/toolchain/bin/python3", "/sandbox/src/wait.py"],
        srcDir: ws.srcDir,
        buildMode: "none",
        jobCgroupDir,
        limits,
      });

      const runPromise = runWithMonotonicDeadline({ args, deadlineMs: limits.deadlineMs, jobCgroupDir });
      let observed = null;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 3000) {
        const entries = await fs.readdir(jobCgroupDir, { withFileTypes: true }).catch(() => []);
        const child = entries.find((e) => e.isDirectory() && e.name.startsWith("NSJAIL."));
        if (child) {
          const childDir = path.join(jobCgroupDir, child.name);
          const memMax = (await fs.readFile(path.join(childDir, "memory.max"), "utf8")).trim();
          const pidsMax = (await fs.readFile(path.join(childDir, "pids.max"), "utf8")).trim();
          const cpuMax = (await fs.readFile(path.join(childDir, "cpu.max"), "utf8")).trim();
          observed = { memMax, pidsMax, cpuMax };
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const res = await runPromise;
      await cleanupJobCgroup(jobCgroupDir);
      await cleanupJobWorkspace(jobId);

      if (!observed) throw new Error("Did not observe active NSJAIL.<PID> child cgroup");
      if (observed.memMax !== "268435456") throw new Error(`Expected memory.max=268435456, got ${observed.memMax}`);
      if (observed.pidsMax !== "5") throw new Error(`Expected pids.max=5, got ${observed.pidsMax}`);
      if (observed.cpuMax !== "1000000 1000000") throw new Error(`Expected cpu.max=1000000 1000000, got ${observed.cpuMax}`);
      if (res.exitCode !== 0) throw new Error(`Expected exitCode=0, got ${res.exitCode}`);
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/cgroups.js" "$RUNNER_DIR/src/resourceLimits.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 4. Verify memory limits are enforced (C 128 MiB limit vs 192 MiB allocation)
test_memory_limit_enforced() {
  local job_id="cg-smoke-mem-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Memory limit enforcement (C 128 MiB)" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const jobId = process.argv[3];
      const code = [
        "#include <stdlib.h>",
        "#include <string.h>",
        "int main(void) {",
        "  size_t total = 192ULL * 1024ULL * 1024ULL;",
        "  char *p = malloc(total);",
        "  if (!p) return 2;",
        "  for (size_t i = 0; i < total; i += 4096) p[i] = (char)1;",
        "  return 0;",
        "}",
      ].join("\n") + "\n";
      const ws = await createJobWorkspace(jobId, { "mem.c": code });
      try {
        const comp = await runSandboxedJob({
          jobId: `${jobId}-c`,
          language: "c",
          phase: "compile",
          command: ["/opt/toolchain/bin/gcc", "-O0", "/sandbox/src/mem.c", "-o", "/sandbox/build/mem"],
          srcDir: ws.srcDir,
          buildDir: ws.buildDir,
        });
        if (comp.exitCode !== 0) throw new Error(`Compile failed: ${comp.stderr}`);

        const exec = await runSandboxedJob({
          jobId: `${jobId}-r`,
          language: "c",
          phase: "execute",
          command: ["/sandbox/build/mem"],
          srcDir: ws.srcDir,
          buildDir: ws.buildDir,
          limitsOverride: { rlimitAsMb: 512 },
        });
        if (exec.exitCode === 0) throw new Error("Program exceeding 128 MiB memory.max unexpectedly succeeded");
      } finally {
        await cleanupJobWorkspace(jobId);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 5. Verify PID limits are enforced (Python 5 PIDs limit vs bounded fork attempt)
test_pids_limit_enforced() {
  local job_id="cg-smoke-pids-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "PID limit enforcement (Python max 5 PIDs)" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const jobId = process.argv[3];
      const code = [
        "import os, sys, time",
        "children = []",
        "blocked = False",
        "for _ in range(15):",
        "    try:",
        "        pid = os.fork()",
        "        if pid == 0:",
        "            time.sleep(0.5)",
        "            os._exit(0)",
        "        children.append(pid)",
        "    except BlockingIOError:",
        "        blocked = True",
        "        break",
        "for pid in children:",
        "    os.waitpid(pid, 0)",
        "if not blocked:",
        "    print(f\"UNEXPECTED_FORKS:{len(children)}\")",
        "    sys.exit(1)",
        "print(\"PIDS_BLOCKED\")",
      ].join("\n") + "\n";
      const ws = await createJobWorkspace(jobId, { "pids.py": code });
      try {
        const res = await runSandboxedJob({
          jobId,
          language: "python",
          phase: "execute",
          command: ["/opt/toolchain/bin/python3", "/sandbox/src/pids.py"],
          srcDir: ws.srcDir,
          buildMode: "none",
        });
        if (res.exitCode !== 0 || res.stdout.trim() !== "PIDS_BLOCKED") {
          throw new Error(`Unexpected result: rc=${res.exitCode} out=${res.stdout} err=${res.stderr}`);
        }
      } finally {
        await cleanupJobWorkspace(jobId);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 6. Verify CPU quota is enforced (1000 ms/sec across 2 busy worker processes)
test_cpu_quota_enforced() {
  local job_id="cg-smoke-cpu-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "CPU quota enforcement (1000 ms/sec)" -e '
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { createJobCgroup, cleanupJobCgroup } = require(process.argv[2]);
    const { getExecutionLimits } = require(process.argv[3]);
    const { buildNsjailArgs, runWithMonotonicDeadline } = require(process.argv[4]);
    (async () => {
      const jobId = process.argv[5];
      const code = [
        "import os, time",
        "def burn():",
        "    end = time.monotonic() + 2.2",
        "    x = 0",
        "    while time.monotonic() < end:",
        "        x = (x + 1) & 0xFFFF",
        "pid = os.fork()",
        "if pid == 0:",
        "    burn()",
        "    os._exit(0)",
        "burn()",
        "os.waitpid(pid, 0)",
      ].join("\n") + "\n";
      const ws = await createJobWorkspace(jobId, { "cpu.py": code });
      const { jobCgroupDir } = await createJobCgroup(jobId);
      const limits = getExecutionLimits("python", { deadlineMs: 6000 });
      const args = buildNsjailArgs({
        language: "python",
        command: ["/opt/toolchain/bin/python3", "/sandbox/src/cpu.py"],
        srcDir: ws.srcDir,
        buildMode: "none",
        jobCgroupDir,
        limits,
      });

      const runPromise = runWithMonotonicDeadline({ args, deadlineMs: limits.deadlineMs, jobCgroupDir });
      let usageUsec = null;
      let nrThrottled = 0;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 4000) {
        const entries = await fs.readdir(jobCgroupDir, { withFileTypes: true }).catch(() => []);
        const child = entries.find((e) => e.isDirectory() && e.name.startsWith("NSJAIL."));
        if (child) {
          const statRaw = await fs.readFile(path.join(jobCgroupDir, child.name, "cpu.stat"), "utf8").catch(() => "");
          const m = statRaw.match(/usage_usec\s+(\d+)/);
          const t = statRaw.match(/nr_throttled\s+(\d+)/);
          if (m) usageUsec = Number(m[1]);
          if (t) nrThrottled = Number(t[1]);
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      const res = await runPromise;
      await cleanupJobCgroup(jobCgroupDir);
      await cleanupJobWorkspace(jobId);

      if (res.exitCode !== 0) throw new Error(`CPU test failed: rc=${res.exitCode} err=${res.stderr}`);
      if (usageUsec === null) throw new Error("Could not read cpu.stat usage_usec");
      if (nrThrottled <= 0) throw new Error(`Expected cpu.stat nr_throttled > 0, got ${nrThrottled}`);
      // Allow up to 1 extra period edge (1000ms) over elapsed wall time; 2 workers without quota would consume ~2x elapsed
      const maxAllowedUsec = (res.durationMs + 1000) * 1000;
      if (usageUsec > maxAllowedUsec) {
        throw new Error(`CPU usage ${usageUsec}us exceeded 1-CPU quota bound ${maxAllowedUsec}us`);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/cgroups.js" "$RUNNER_DIR/src/resourceLimits.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 7. Verify execution deadlines and forced termination cleanup
test_deadline_and_cleanup() {
  local job_id="cg-smoke-deadline-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "Execution deadline enforcement and forced termination cgroup cleanup" -e '
    const fs = require("node:fs/promises");
    const path = require("node:path");
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { prepareJobsCgroupParent } = require(process.argv[2]);
    const { runSandboxedJob } = require(process.argv[3]);
    (async () => {
      const jobId = process.argv[4];
      const ws = await createJobWorkspace(jobId, { "sleep.py": "import time\ntime.sleep(10)\n" });
      try {
        const res = await runSandboxedJob({
          jobId,
          language: "python",
          phase: "execute",
          command: ["/opt/toolchain/bin/python3", "/sandbox/src/sleep.py"],
          srcDir: ws.srcDir,
          buildMode: "none",
          limitsOverride: { deadlineMs: 1200 },
        });
        if (!res.timedOut) throw new Error("Expected timedOut=true");
        if (res.durationMs < 1000 || res.durationMs > 4000) {
          throw new Error(`Unexpected deadline durationMs=${res.durationMs}`);
        }
        const { jobsParent } = await prepareJobsCgroupParent();
        let exists = true;
        try { await fs.access(path.join(jobsParent, jobId)); } catch (e) { if (e.code === "ENOENT") exists = false; }
        if (exists) throw new Error("Per-job cgroup was not cleaned up after timeout");
      } finally {
        await cleanupJobWorkspace(jobId);
      }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/cgroups.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

# 8. Verify all 5 languages run trusted Hello World under configured cgroups v2 limits
test_all_languages_under_limits() {
  local job_id="cg-smoke-langs-$$"
  CREATED_JOBS+=("$job_id")
  run_node_check "All five languages execute Hello World within configured limits" -e '
    const { createJobWorkspace, cleanupJobWorkspace } = require(process.argv[1]);
    const { runSandboxedJob } = require(process.argv[2]);
    (async () => {
      const base = process.argv[3];

      // C
      const wsC = await createJobWorkspace(`${base}-c`, { "main.c": "#include <stdio.h>\nint main(void){printf(\"Hello, C!\\n\");return 0;}\n" });
      try {
        const c1 = await runSandboxedJob({ jobId: `${base}-c-comp`, language: "c", phase: "compile", command: ["/opt/toolchain/bin/gcc", "/sandbox/src/main.c", "-o", "/sandbox/build/main"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (c1.exitCode !== 0) throw new Error(`C compile failed: ${c1.stderr}`);
        const c2 = await runSandboxedJob({ jobId: `${base}-c-exec`, language: "c", phase: "execute", command: ["/sandbox/build/main"], srcDir: wsC.srcDir, buildDir: wsC.buildDir });
        if (c2.exitCode !== 0 || c2.stdout.trim() !== "Hello, C!") throw new Error(`C exec failed: rc=${c2.exitCode} out=${c2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-c`); }

      // C++
      const wsCpp = await createJobWorkspace(`${base}-cpp`, { "main.cpp": "#include <iostream>\nint main(){std::cout<<\"Hello, C++!\"<<std::endl;return 0;}\n" });
      try {
        const x1 = await runSandboxedJob({ jobId: `${base}-cpp-comp`, language: "cpp", phase: "compile", command: ["/opt/toolchain/bin/g++", "/sandbox/src/main.cpp", "-o", "/sandbox/build/main"], srcDir: wsCpp.srcDir, buildDir: wsCpp.buildDir });
        if (x1.exitCode !== 0) throw new Error(`C++ compile failed: ${x1.stderr}`);
        const x2 = await runSandboxedJob({ jobId: `${base}-cpp-exec`, language: "cpp", phase: "execute", command: ["/sandbox/build/main"], srcDir: wsCpp.srcDir, buildDir: wsCpp.buildDir });
        if (x2.exitCode !== 0 || x2.stdout.trim() !== "Hello, C++!") throw new Error(`C++ exec failed: rc=${x2.exitCode} out=${x2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-cpp`); }

      // Java
      const wsJava = await createJobWorkspace(`${base}-java`, { "Main.java": "public class Main{public static void main(String[] a){System.out.println(\"Hello, Java!\");}}\n" });
      try {
        const j1 = await runSandboxedJob({ jobId: `${base}-java-comp`, language: "java", phase: "compile", command: ["/opt/toolchain/bin/javac", "-J-Xmx256m", "-d", "/sandbox/build", "/sandbox/src/Main.java"], srcDir: wsJava.srcDir, buildDir: wsJava.buildDir });
        if (j1.exitCode !== 0) throw new Error(`Java compile failed: ${j1.stderr}`);
        const j2 = await runSandboxedJob({ jobId: `${base}-java-exec`, language: "java", phase: "execute", command: ["/opt/toolchain/bin/java", "-Xmx256m", "-Djava.io.tmpdir=/sandbox/tmp", "-cp", "/sandbox/build", "Main"], srcDir: wsJava.srcDir, buildDir: wsJava.buildDir });
        if (j2.exitCode !== 0 || j2.stdout.trim() !== "Hello, Java!") throw new Error(`Java exec failed: rc=${j2.exitCode} out=${j2.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-java`); }

      // Python
      const wsPy = await createJobWorkspace(`${base}-py`, { "main.py": "print(\"Hello, Python!\")\n" });
      try {
        const p1 = await runSandboxedJob({ jobId: `${base}-py-exec`, language: "python", phase: "execute", command: ["/opt/toolchain/bin/python3", "/sandbox/src/main.py"], srcDir: wsPy.srcDir, buildMode: "none" });
        if (p1.exitCode !== 0 || p1.stdout.trim() !== "Hello, Python!") throw new Error(`Python exec failed: rc=${p1.exitCode} out=${p1.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-py`); }

      // JavaScript
      const wsJs = await createJobWorkspace(`${base}-js`, { "main.js": "console.log(\"Hello, JavaScript!\");\n" });
      try {
        const n1 = await runSandboxedJob({ jobId: `${base}-js-exec`, language: "javascript", phase: "execute", command: ["/opt/toolchain/bin/node", "/sandbox/src/main.js"], srcDir: wsJs.srcDir, buildMode: "none" });
        if (n1.exitCode !== 0 || n1.stdout.trim() !== "Hello, JavaScript!") throw new Error(`JS exec failed: rc=${n1.exitCode} out=${n1.stdout}`);
      } finally { await cleanupJobWorkspace(`${base}-js`); }
    })().catch((err) => {
      console.error(`${err.code || "ERROR"}: ${err.message}`);
      process.exit(1);
    });
  ' "$RUNNER_DIR/src/workspace.js" "$RUNNER_DIR/src/sandboxRunner.js" "$job_id"
}

test_cgroups_available
test_per_job_cgroup_lifecycle
test_active_child_cgroup_limits
test_memory_limit_enforced
test_pids_limit_enforced
test_cpu_quota_enforced
test_deadline_and_cleanup
test_all_languages_under_limits

exit "$FAILED"
