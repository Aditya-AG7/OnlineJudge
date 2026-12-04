#!/usr/bin/env bash
set -uo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
RUNNER_DIR="$BASE_DIR/runner"
JOBS_DIR="$BASE_DIR/jobs"
FAILED=0

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1${2:+ ($2)}"
  FAILED=1
}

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

# 1. Successful execution in all five languages
test_all_languages_success() {
  run_node_check "Successful execution in C, C++, Python, Java, and JavaScript" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const programs = {
        c: "#include <stdio.h>\nint main(void){printf(\"ENG_C\\n\");return 0;}\n",
        cpp: "#include <iostream>\nint main(){std::cout<<\"ENG_CPP\\n\";return 0;}\n",
        python: "print(\"ENG_PY\")\n",
        java: "public class Main{public static void main(String[] a){System.out.println(\"ENG_JAVA\");}}\n",
        javascript: "console.log(\"ENG_JS\");\n",
      };
      const expected = { c: "ENG_C", cpp: "ENG_CPP", python: "ENG_PY", java: "ENG_JAVA", javascript: "ENG_JS" };
      for (const [lang, code] of Object.entries(programs)) {
        const res = await executeJob({
          jobId: `eng-ok-${lang}-${process.pid}`,
          language: lang,
          sourceCode: code,
          testCases: [{ id: "tc0", stdin: "" }],
        });
        if (res.status !== RESULT_STATUS.SUCCESS) {
          throw new Error(`${lang} failed: status=${res.status} compile=${JSON.stringify(res.compile)} exec=${JSON.stringify(res.executions)} err=${JSON.stringify(res.error)}`);
        }
        if (res.executions[0].stdout.trim() !== expected[lang]) {
          throw new Error(`${lang} unexpected stdout: ${JSON.stringify(res.executions[0].stdout)}`);
        }
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 2. Compilation errors in C, C++, and Java
test_compile_errors() {
  run_node_check "Compilation errors in C, C++, and Java skip execution and return diagnostics" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const bad = {
        c: "int main(void){ return undeclared_var; }\n",
        cpp: "int main(){ std::nope x; return 0; }\n",
        java: "public class Main { public static void main(String[] a) { broken_symbol(); } }\n",
      };
      for (const [lang, code] of Object.entries(bad)) {
        const res = await executeJob({
          jobId: `eng-ce-${lang}-${process.pid}`,
          language: lang,
          sourceCode: code,
          testCases: [{ id: "tc0", stdin: "" }],
        });
        if (res.status !== RESULT_STATUS.COMPILE_ERROR) {
          throw new Error(`${lang} expected CompileError, got ${res.status}`);
        }
        if (!res.compile || res.compile.exitCode === 0 || !res.compile.stderr.trim()) {
          throw new Error(`${lang} missing compile diagnostics: ${JSON.stringify(res.compile)}`);
        }
        if (res.executions.length !== 0) {
          throw new Error(`${lang} should not run testCases after CompileError`);
        }
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 3. Empty and multiline stdin
test_stdin_empty_and_multiline() {
  run_node_check "Empty and multiline stdin handling" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const py = [
        "import sys",
        "data = sys.stdin.read()",
        "lines = data.splitlines()",
        "print(f\"{len(lines)}:{sum(int(x) for x in lines if x.strip())}\")",
      ].join("\n") + "\n";

      const res = await executeJob({
        jobId: `eng-stdin-${process.pid}`,
        language: "python",
        sourceCode: py,
        testCases: [
          { id: "empty", stdin: "" },
          { id: "multi", stdin: "10\n20\n30\n" },
        ],
      });
      if (res.status !== RESULT_STATUS.SUCCESS) {
        throw new Error(`Unexpected status: ${res.status} ${JSON.stringify(res.executions)}`);
      }
      if (res.executions[0].stdout.trim() !== "0:0") {
        throw new Error(`Empty stdin mismatch: ${res.executions[0].stdout}`);
      }
      if (res.executions[1].stdout.trim() !== "3:60") {
        throw new Error(`Multiline stdin mismatch: ${res.executions[1].stdout}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 4. Runtime errors (including non-OOM SIGKILL classification check)
test_runtime_errors() {
  run_node_check "RuntimeError classification for non-zero exit and non-OOM SIGKILL" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const pyRes = await executeJob({
        jobId: `eng-re-py-${process.pid}`,
        language: "python",
        sourceCode: "raise ValueError(\"boom\")\n",
        testCases: [{ id: "tc0", stdin: "" }],
      });
      if (pyRes.status !== RESULT_STATUS.RUNTIME_ERROR || pyRes.executions[0].status !== RESULT_STATUS.RUNTIME_ERROR) {
        throw new Error(`Expected RuntimeError for python, got ${pyRes.status}`);
      }

      const sigkillC = [
        "#include <signal.h>",
        "#include <unistd.h>",
        "int main(void) { kill(getpid(), SIGKILL); return 0; }",
      ].join("\n") + "\n";
      const cRes = await executeJob({
        jobId: `eng-re-sig-${process.pid}`,
        language: "c",
        sourceCode: sigkillC,
        testCases: [{ id: "tc0", stdin: "" }],
      });
      if (cRes.status !== RESULT_STATUS.RUNTIME_ERROR || cRes.executions[0].oomKilled) {
        throw new Error(`Ordinary SIGKILL misclassified: ${JSON.stringify(cRes.executions[0])}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 5. Execution timeout
test_execution_timeout() {
  run_node_check "Execution timeout (TimeLimitExceeded)" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const res = await executeJob({
        jobId: `eng-tle-${process.pid}`,
        language: "python",
        sourceCode: "import time\ntime.sleep(10)\n",
        testCases: [{ id: "tc0", stdin: "" }],
        executionLimitsOverride: { deadlineMs: 1000 },
      });
      if (res.status !== RESULT_STATUS.TIME_LIMIT_EXCEEDED || !res.executions[0].timedOut) {
        throw new Error(`Expected TimeLimitExceeded, got ${JSON.stringify(res)}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 6. Memory limit enforcement
test_memory_limit() {
  run_node_check "Memory limit enforcement (MemoryLimitExceeded)" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const cCode = [
        "#include <stdio.h>",
        "#include <stdlib.h>",
        "int main(void) {",
        "  size_t total = 192ULL * 1024ULL * 1024ULL;",
        "  volatile char *p = malloc(total);",
        "  if (!p) return 2;",
        "  for (size_t i = 0; i < total; i += 4096) p[i] = 1;",
        "  printf(\"%d\\n\", (int)p[total - 4096]);",
        "  return 0;",
        "}",
      ].join("\n") + "\n";
      const res = await executeJob({
        jobId: `eng-mle-${process.pid}`,
        language: "c",
        sourceCode: cCode,
        testCases: [{ id: "tc0", stdin: "" }],
        executionLimitsOverride: { rlimitAsMb: 512 },
      });
      if (res.status !== RESULT_STATUS.MEMORY_LIMIT_EXCEEDED || !res.executions[0].oomKilled) {
        throw new Error(`Expected MemoryLimitExceeded, got ${JSON.stringify(res)}`);
      }
      if (!res.executions[0].memoryPeakBytes || res.executions[0].memoryPeakBytes <= 0) {
        throw new Error(`Expected memoryPeakBytes > 0, got ${res.executions[0].memoryPeakBytes}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 7. Output limit enforcement (2 MiB combined stdout + stderr)
test_output_limit() {
  run_node_check "Combined 2 MiB output limit enforcement (OutputLimitExceeded)" -e '
    const { executeJob, RESULT_STATUS, DEFAULT_MAX_OUTPUT_BYTES } = require(process.argv[1]);
    (async () => {
      const pyCode = [
        "import sys",
        "chunk = \"A\" * 65536",
        "for _ in range(64):",
        "    sys.stdout.write(chunk)",
        "    sys.stderr.write(chunk)",
      ].join("\n") + "\n";
      const res = await executeJob({
        jobId: `eng-ole-${process.pid}`,
        language: "python",
        sourceCode: pyCode,
        testCases: [{ id: "tc0", stdin: "" }],
      });
      if (res.status !== RESULT_STATUS.OUTPUT_LIMIT_EXCEEDED || !res.executions[0].outputTruncated) {
        throw new Error(`Expected OutputLimitExceeded, got ${JSON.stringify(res.executions[0])}`);
      }
      if (res.executions[0].outputBytes > DEFAULT_MAX_OUTPUT_BYTES) {
        throw new Error(`outputBytes ${res.executions[0].outputBytes} exceeded ${DEFAULT_MAX_OUTPUT_BYTES}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 8. Early process termination while stdin is being written
test_early_exit_stdin_epipe() {
  run_node_check "Early process exit during large stdin write (EPIPE safe)" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const largeStdin = "X\n".repeat(256 * 1024);
      const res = await executeJob({
        jobId: `eng-epipe-${process.pid}`,
        language: "c",
        sourceCode: "#include <stdio.h>\nint main(void){printf(\"EARLY_DONE\\n\");return 0;}\n",
        testCases: [{ id: "tc0", stdin: largeStdin }],
      });
      if (res.status !== RESULT_STATUS.SUCCESS || res.executions[0].stdout.trim() !== "EARLY_DONE") {
        throw new Error(`Unexpected result on early exit: ${JSON.stringify(res)}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 9. Multiple test cases using a single compilation and fresh /sandbox/tmp per test case
test_multi_testcase_single_compile() {
  run_node_check "Multiple test cases reuse single compilation with fresh /sandbox/tmp" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const cppCode = [
        "#include <fstream>",
        "#include <iostream>",
        "#include <string>",
        "int main() {",
        "  std::ifstream check(\"/sandbox/tmp/marker.txt\");",
        "  bool leaked = check.good();",
        "  std::ofstream out(\"/sandbox/tmp/marker.txt\");",
        "  out << \"used\";",
        "  long long a, b;",
        "  if (!(std::cin >> a >> b)) return 2;",
        "  std::cout << (leaked ? \"LEAK:\" : \"\") << (a + b) << \"\\n\";",
        "  return 0;",
        "}",
      ].join("\n") + "\n";

      const res = await executeJob({
        jobId: `eng-multi-${process.pid}`,
        language: "cpp",
        sourceCode: cppCode,
        testCases: [
          { id: "t1", stdin: "2 3\n" },
          { id: "t2", stdin: "100 250\n" },
          { id: "t3", stdin: "-5 12\n" },
        ],
      });
      if (res.status !== RESULT_STATUS.SUCCESS || !res.compile || res.executions.length !== 3) {
        throw new Error(`Unexpected multi-tc result: ${JSON.stringify(res)}`);
      }
      if (
        res.executions[0].stdout.trim() !== "5" ||
        res.executions[1].stdout.trim() !== "350" ||
        res.executions[2].stdout.trim() !== "7"
      ) {
        throw new Error(`Unexpected outputs: ${JSON.stringify(res.executions.map(e => e.stdout))}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 10. Concurrent job isolation
test_concurrent_jobs() {
  run_node_check "Concurrent job execution isolation" -e '
    const { executeJob, RESULT_STATUS } = require(process.argv[1]);
    (async () => {
      const jobs = [
        executeJob({ jobId: `eng-conc-c-${process.pid}`, language: "c", sourceCode: "#include <stdio.h>\nint main(void){int x;scanf(\"%d\",&x);printf(\"C:%d\\n\",x*2);return 0;}\n", testCases: [{ stdin: "7\n" }] }),
        executeJob({ jobId: `eng-conc-py-${process.pid}`, language: "python", sourceCode: "x=int(input())\nprint(f\"PY:{x*3}\")\n", testCases: [{ stdin: "9\n" }] }),
        executeJob({ jobId: `eng-conc-js-${process.pid}`, language: "javascript", sourceCode: "const fs=require(\"fs\");const x=Number(fs.readFileSync(0,\"utf8\").trim());console.log(\"JS:\"+(x*4));\n", testCases: [{ stdin: "11\n" }] }),
        executeJob({ jobId: `eng-conc-cpp-${process.pid}`, language: "cpp", sourceCode: "#include <iostream>\nint main(){int x;std::cin>>x;std::cout<<\"CPP:\"<<x*5<<\"\\n\";}\n", testCases: [{ stdin: "13\n" }] }),
      ];
      const results = await Promise.all(jobs);
      const outs = results.map((r) => {
        if (r.status !== RESULT_STATUS.SUCCESS) throw new Error(`Concurrent job failed: ${JSON.stringify(r)}`);
        return r.executions[0].stdout.trim();
      });
      if (outs.join(",") !== "C:14,PY:27,JS:44,CPP:65") {
        throw new Error(`Concurrent output mismatch: ${outs.join(",")}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/executionEngine.js"
}

# 11. Cleanup verification across workspaces and cgroups
test_cleanup_verified() {
  run_node_check "Workspace and cgroup cleanup verified after all jobs" -e '
    const fs = require("node:fs/promises");
    const { prepareJobsCgroupParent } = require(process.argv[1]);
    (async () => {
      const jobsDirEntries = await fs.readdir(process.env.JOBS_DIR);
      const leftoverWorkspaces = jobsDirEntries.filter((n) => n.startsWith("eng-"));
      if (leftoverWorkspaces.length > 0) {
        throw new Error(`Leftover workspaces: ${leftoverWorkspaces.join(", ")}`);
      }
      const { jobsParent } = await prepareJobsCgroupParent();
      const cgEntries = await fs.readdir(jobsParent);
      const leftoverCgroups = cgEntries.filter((n) => n.startsWith("eng-"));
      if (leftoverCgroups.length > 0) {
        throw new Error(`Leftover cgroups: ${leftoverCgroups.join(", ")}`);
      }
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/cgroups.js"
}

test_all_languages_success
test_compile_errors
test_stdin_empty_and_multiline
test_runtime_errors
test_execution_timeout
test_memory_limit
test_output_limit
test_early_exit_stdin_epipe
test_multi_testcase_single_compile
test_concurrent_jobs
test_cleanup_verified

exit "$FAILED"
