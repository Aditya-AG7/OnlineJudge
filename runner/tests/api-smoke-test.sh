#!/usr/bin/env bash
set -uo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
RUNNER_DIR="$BASE_DIR/runner"
JOBS_DIR="$BASE_DIR/jobs"
FAILED=0
SERVER_PID=""
NOSEC_PID=""

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1${2:+ ($2)}"
  FAILED=1
}

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill -TERM "$SERVER_PID" >/dev/null 2>&1 || true
    wait "$SERVER_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "$NOSEC_PID" ]; then
    kill -TERM "$NOSEC_PID" >/dev/null 2>&1 || true
    wait "$NOSEC_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

TEST_PORT=18082
NOSEC_PORT=18083
TEST_SECRET="smoke-secret-$$-$(date +%s)"

# Start ephemeral runner HTTP server with test-only secret and concurrency=2
PORT="$TEST_PORT" \
RUNNER_API_SECRET="$TEST_SECRET" \
RUNNER_MAX_CONCURRENT_JOBS=2 \
JOBS_DIR="$JOBS_DIR" \
ONLINEJUDGE_BASE_DIR="$BASE_DIR" \
node "$RUNNER_DIR/server.js" >/tmp/api-smoke-server.log 2>&1 &
SERVER_PID=$!

# Start ephemeral runner HTTP server WITHOUT RUNNER_API_SECRET to verify fail-closed auth
PORT="$NOSEC_PORT" \
RUNNER_API_SECRET="" \
JOBS_DIR="$JOBS_DIR" \
ONLINEJUDGE_BASE_DIR="$BASE_DIR" \
node "$RUNNER_DIR/server.js" >/tmp/api-smoke-nosec.log 2>&1 &
NOSEC_PID=$!

# Wait for both servers to respond on /health
if ! node -e '
  const ports = [process.argv[1], process.argv[2]];
  (async () => {
    for (const p of ports) {
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${p}/health`);
          if (r.status === 200) { ready = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!ready) throw new Error(`Server on port ${p} failed to become ready`);
    }
  })().catch((e) => { console.error(e); process.exit(1); });
' "$TEST_PORT" "$NOSEC_PORT"; then
  echo "FAIL: Could not start ephemeral API servers for smoke tests"
  cat /tmp/api-smoke-server.log /tmp/api-smoke-nosec.log 2>/dev/null || true
  exit 1
fi

run_api_check() {
  local label="$1"
  shift
  local out
  if ! out="$(BASE_URL="http://127.0.0.1:$TEST_PORT" NOSEC_URL="http://127.0.0.1:$NOSEC_PORT" TEST_SECRET="$TEST_SECRET" JOBS_DIR="$JOBS_DIR" node "$@" 2>&1)"; then
    fail "$label" "$out"
    return 1
  fi
  pass "$label"
  return 0
}

# 1. Health endpoint
run_api_check "Health endpoint returns 200 without auth and leaks no config" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const res = await fetch(`${process.env.BASE_URL}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: "ok", service: "runner" });
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 2. Authentication (missing, invalid, and missing server secret fail-closed)
run_api_check "Authentication enforces Bearer token and fails closed without secret" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const rMissing = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "python", source_code: "print(1)" }),
    });
    assert.equal(rMissing.status, 401);

    const rBad = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
      body: JSON.stringify({ language: "python", source_code: "print(1)", test_cases: [{ id: "1", input: "", expected_output: "1" }] }),
    });
    assert.equal(rBad.status, 401);

    const rNoSec = await fetch(`${process.env.NOSEC_URL}/api/v1/run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer anything" },
      body: JSON.stringify({ language: "python", source_code: "print(1)" }),
    });
    assert.equal(rNoSec.status, 401);
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 3. Successful /run requests for all five languages
run_api_check "POST /api/v1/run succeeds for C, C++, Python, Java, and JavaScript" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const cases = [
      { language: "c", source_code: "#include <stdio.h>\nint main(void){int a,b;scanf(\"%d %d\",&a,&b);printf(\"%d\\n\",a+b);return 0;}\n", stdin: "4 9\n", expected: "13" },
      { language: "cpp", source_code: "#include <iostream>\nint main(){int a,b;std::cin>>a>>b;std::cout<<(a*b)<<\"\\n\";}\n", stdin: "6 7\n", expected: "42" },
      { language: "python", source_code: "a,b=map(int,input().split())\nprint(a-b)\n", stdin: "10 3\n", expected: "7" },
      { language: "java", source_code: "import java.util.*;public class Main{public static void main(String[] args){Scanner s=new Scanner(System.in);System.out.println(s.nextInt()+s.nextInt());}}\n", stdin: "15 27\n", expected: "42" },
      { language: "javascript", source_code: "const fs=require(\"fs\");const [a,b]=fs.readFileSync(0,\"utf8\").trim().split(/\\s+/).map(Number);console.log(a+b);\n", stdin: "100 23\n", expected: "123" },
    ];
    for (const c of cases) {
      const res = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` },
        body: JSON.stringify({ language: c.language, source_code: c.source_code, stdin: c.stdin }),
      });
      assert.equal(res.status, 200, `${c.language} status=${res.status}`);
      const body = await res.json();
      assert.equal(body.status, "Success", `${c.language} body=${JSON.stringify(body)}`);
      assert.equal(body.stdout.trim(), c.expected);
      assert.equal(body.compile_error, null);
      assert.equal(typeof body.execution_time_ms, "number");
    }
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 4. Successful multi-test-case evaluation with single compilation & output normalization
run_api_check "POST /api/v1/evaluate compiles once and accepts normalized multi-test-case output" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const res = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` },
      body: JSON.stringify({
        job_id: "../../malicious-client-id",
        language: "cpp",
        source_code: "#include <iostream>\nint main(){long long a,b;if(std::cin>>a>>b)std::cout<<(a+b)<<\"  \\n\\n\";return 0;}\n",
        test_cases: [
          { id: "t1", input: "2 3", expected_output: "5\r\n" },
          { id: "t2", input: "10 20", expected_output: "30" },
          { id: "t3", input: "-7 7", expected_output: "0   \n\n" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verdict, "Accepted");
    assert.equal(body.compile.status, "Success");
    assert.deepEqual(body.summary, { total: 3, passed: 3 });
    assert.equal(body.results.length, 3);
    assert.ok(body.results.every((r) => r.status === "Accepted" && r.passed === true));
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 5 & 6. WrongAnswer, CompileError, and empty input/expected_output
run_api_check "WrongAnswer, CompileError, and empty input/expected_output verdicts" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` };

    const wa = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        language: "python",
        source_code: "print(\"hello\")\n",
        test_cases: [{ id: "wa-1", input: "", expected_output: "world" }],
      }),
    });
    assert.equal(wa.status, 200);
    const waBody = await wa.json();
    assert.equal(waBody.verdict, "WrongAnswer");
    assert.equal(waBody.summary.passed, 0);

    const ce = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        language: "c",
        source_code: "int main(void){ return nope; }\n",
        test_cases: [{ id: "ce-1", input: "", expected_output: "" }],
      }),
    });
    assert.equal(ce.status, 200);
    const ceBody = await ce.json();
    assert.equal(ceBody.verdict, "CompileError");
    assert.ok(ceBody.compile.compile_error && ceBody.compile.compile_error.length > 0);
    assert.equal(ceBody.results.length, 0);

    const emptyOk = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        language: "python",
        source_code: "import sys\nsys.stdin.read()\n",
        test_cases: [{ id: "empty-1", input: "", expected_output: "" }],
      }),
    });
    assert.equal(emptyOk.status, 200);
    const emptyBody = await emptyOk.json();
    assert.equal(emptyBody.verdict, "Accepted");
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 7, 8, 9. Validation errors (zero test cases, unsupported lang, malformed, size limits)
run_api_check "Request validation (400) and size limits (413) enforced" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` };

    // Zero test cases -> 400
    const zeroTc = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "print(1)", test_cases: [] }),
    });
    assert.equal(zeroTc.status, 400);

    // Unsupported language -> 400
    const badLang = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "rust", source_code: "fn main(){}" }),
    });
    assert.equal(badLang.status, 400);

    // Duplicate test case IDs -> 400
    const dupId = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST", headers,
      body: JSON.stringify({
        language: "python", source_code: "print(1)",
        test_cases: [
          { id: "same", input: "", expected_output: "1" },
          { id: "same", input: "", expected_output: "1" },
        ],
      }),
    });
    assert.equal(dupId.status, 400);

    // Malformed JSON -> 400
    const badJson = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers, body: "{broken",
    });
    assert.equal(badJson.status, 400);

    // Oversized source_code (> 256 KiB) -> 413
    const bigSrc = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "a".repeat(256 * 1024 + 1) }),
    });
    assert.equal(bigSrc.status, 413);

    // Oversized stdin (> 2 MiB) -> 413
    const bigStdin = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "print(1)", stdin: "b".repeat(2 * 1024 * 1024 + 1) }),
    });
    assert.equal(bigStdin.status, 413);

    // Combined test cases > 10 MiB -> 413
    const bigCases = Array.from({ length: 6 }, (_, i) => ({
      id: `big-${i}`,
      input: "x".repeat(1024 * 1024),
      expected_output: "y".repeat(1024 * 1024),
    }));
    const bigEval = await fetch(`${process.env.BASE_URL}/api/v1/evaluate`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "print(1)", test_cases: bigCases }),
    });
    assert.equal(bigEval.status, 413);
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 10. Prevention of client-controlled resource-limit escalation
run_api_check "Client limits cannot escalate server-side language memory/timeout ceilings" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` };
    const code = [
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

    const res = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        language: "c",
        source_code: code,
        limits: { timeout_ms: 9999, memory_limit_kb: 524288 },
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "MemoryLimitExceeded", `Escalation allowed? body=${JSON.stringify(body)}`);
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 11 & 12. Concurrency saturation (503), slot recovery, and concurrent workspace isolation
run_api_check "Concurrency saturation returns 503, recovers slots, and isolates concurrent jobs" -e '
  const assert = require("node:assert/strict");
  (async () => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${process.env.TEST_SECRET}` };

    const slow1 = fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "import time\ntime.sleep(0.8)\nprint(\"S1\")\n" }),
    });
    const slow2 = fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "import time\ntime.sleep(0.8)\nprint(\"S2\")\n" }),
    });

    await new Promise((r) => setTimeout(r, 150));

    const over = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "print(\"OVER\")\n" }),
    });
    assert.equal(over.status, 503);

    const [r1, r2] = await Promise.all([slow1, slow2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal((await r1.json()).stdout.trim(), "S1");
    assert.equal((await r2.json()).stdout.trim(), "S2");

    const recovered = await fetch(`${process.env.BASE_URL}/api/v1/run`, {
      method: "POST", headers,
      body: JSON.stringify({ language: "python", source_code: "print(\"RECOVERED\")\n" }),
    });
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).stdout.trim(), "RECOVERED");
  })().catch((e) => { console.error(e); process.exit(1); });
'

# 13. Cleanup verification across workspaces and cgroups
run_api_check "Workspace and cgroup cleanup verified after API requests" -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs/promises");
  const { prepareJobsCgroupParent } = require(process.argv[1]);
  (async () => {
    const wsEntries = await fs.readdir(process.env.JOBS_DIR);
    assert.deepEqual(wsEntries.filter((n) => n.startsWith("job-")), []);

    const { jobsParent } = await prepareJobsCgroupParent();
    const cgEntries = await fs.readdir(jobsParent);
    assert.deepEqual(cgEntries.filter((n) => n.startsWith("job-")), []);
  })().catch((e) => { console.error(e); process.exit(1); });
' "$RUNNER_DIR/src/cgroups.js"

exit "$FAILED"
