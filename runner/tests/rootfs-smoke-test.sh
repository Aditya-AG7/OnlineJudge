#!/usr/bin/env bash
set -uo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
RUNNER_DIR="$BASE_DIR/runner"
ROOTFS_DIR="$BASE_DIR/rootfs"
TOOLCHAINS_DIR="$BASE_DIR/toolchains"
JOBS_DIR="$BASE_DIR/jobs"
NSJAIL_BIN="${NSJAIL_BIN:-nsjail}"

FAILED=0
CREATED_JOBS=()

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1${2:+ ($2)}"
  FAILED=1
}

create_job() {
  local job_id="$1"
  local files_json="$2"
  CREATED_JOBS+=("$job_id")
  JOBS_DIR="$JOBS_DIR" node -e '
    const { createJobWorkspace } = require(process.argv[1]);
    (async () => {
      const files = JSON.parse(process.argv[3]);
      await createJobWorkspace(process.argv[2], files);
    })().catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/workspace.js" "$job_id" "$files_json"
}

cleanup_job() {
  local job_id="$1"
  JOBS_DIR="$JOBS_DIR" node -e '
    const { cleanupJobWorkspace } = require(process.argv[1]);
    cleanupJobWorkspace(process.argv[2]).catch((err) => { console.error(err); process.exit(1); });
  ' "$RUNNER_DIR/src/workspace.js" "$job_id"
}

cleanup_all() {
  local j
  for j in "${CREATED_JOBS[@]:-}"; do
    [ -n "$j" ] && cleanup_job "$j" >/dev/null 2>&1 || true
  done
}
trap cleanup_all EXIT

# Integration smoke test (Linux + nsjail + production rootfs/toolchains required).
if [ "$(uname -s)" != "Linux" ]; then
  echo "UNSUPPORTED_ENVIRONMENT: rootfs-smoke-test.sh requires Linux" >&2
  exit 1
fi

run_in_sandbox() {
  local lang="$1"
  local build_mode="$2" # "rw", "ro", or "none"
  local job_id="$3"
  shift 3

  local rootfs="$ROOTFS_DIR/$lang"
  local tc="$TOOLCHAINS_DIR/$lang"
  local src_dir="$JOBS_DIR/$job_id/src"
  local build_dir="$JOBS_DIR/$job_id/build"

  local args=(
    --really_quiet
    --mode o
    --disable_proc
    --user 65534:65534:1
    --group 65534:65534:1
    --chroot "$rootfs"
    --cwd /sandbox
    --time_limit 15
    --rlimit_as 4096
    --rlimit_fsize 64
    --rlimit_nofile 256
    --rlimit_nproc 64
    --env PATH=/opt/toolchain/bin:/usr/bin:/bin
    --env TMPDIR=/sandbox/tmp
    --env TEMP=/sandbox/tmp
    --env TMP=/sandbox/tmp
    --env HOME=/sandbox/tmp
    --bindmount /dev/null:/dev/null
    --bindmount /dev/zero:/dev/zero
    --bindmount_ro /dev/urandom:/dev/urandom
    --bindmount_ro "$tc:/opt/toolchain"
    --bindmount_ro "$src_dir:/sandbox/src"
    --tmpfsmount /sandbox/tmp
  )

  if [ "$lang" = "java" ]; then
    args+=(--env LD_LIBRARY_PATH=/opt/toolchain/lib)
  fi

  if [ "$build_mode" = "rw" ]; then
    args+=(--bindmount "$build_dir:/sandbox/build")
  elif [ "$build_mode" = "ro" ]; then
    args+=(--bindmount_ro "$build_dir:/sandbox/build")
  fi

  "$NSJAIL_BIN" "${args[@]}" -- "$@"
}

# 1. Verify directory layout, ownership, read-only permissions, and mount points
test_layout_and_mount_points() {
  local name="Directory layout, permissions, and mount points"
  local lang d mp

  for d in "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR" "$JOBS_DIR"; do
    if [ ! -d "$d" ]; then
      fail "$name" "missing directory $d"
      return
    fi
  done

  for lang in c cpp python java javascript; do
    if [ ! -d "$ROOTFS_DIR/$lang" ] || [ ! -d "$TOOLCHAINS_DIR/$lang" ]; then
      fail "$name" "missing rootfs or toolchain for $lang"
      return
    fi

    for mp in /dev/null /dev/zero /dev/urandom; do
      if [ ! -e "$ROOTFS_DIR/$lang$mp" ]; then
        fail "$name" "missing file mount point $ROOTFS_DIR/$lang$mp"
        return
      fi
    done

    for mp in /proc /opt/toolchain /sandbox/src /sandbox/build /sandbox/tmp /sandbox/app; do
      if [ ! -d "$ROOTFS_DIR/$lang$mp" ]; then
        fail "$name" "missing directory mount point $ROOTFS_DIR/$lang$mp"
        return
      fi
    done
  done

  if find "$ROOTFS_DIR" "$TOOLCHAINS_DIR" \( -type d -o -type f \) -perm /0222 | grep -q .; then
    fail "$name" "found writable file or directory inside rootfs or toolchains"
    return
  fi

  if find "$ROOTFS_DIR" "$TOOLCHAINS_DIR" ! -user root -o ! -group root | grep -q .; then
    fail "$name" "found non-root owned entry inside rootfs or toolchains"
    return
  fi

  pass "$name"
}

# 2. Verify per-job workspace permissions
test_workspace_permissions() {
  local name="Per-job workspace permissions"
  local job_id="smoke-perm-$$"
  local m_job m_src m_file m_build m_meta

  if ! create_job "$job_id" '{"hello.txt":"ok\n"}'; then
    fail "$name" "failed to create job workspace"
    return
  fi

  m_job="$(stat -c '%a' "$JOBS_DIR/$job_id")"
  m_src="$(stat -c '%a' "$JOBS_DIR/$job_id/src")"
  m_file="$(stat -c '%a' "$JOBS_DIR/$job_id/src/hello.txt")"
  m_build="$(stat -c '%a' "$JOBS_DIR/$job_id/build")"
  m_meta="$(stat -c '%a' "$JOBS_DIR/$job_id/meta")"

  if [ "$m_job" != "711" ] || [ "$m_src" != "755" ] || [ "$m_file" != "644" ] || [ "$m_build" != "733" ] || [ "$m_meta" != "700" ]; then
    fail "$name" "unexpected modes job=$m_job src=$m_src file=$m_file build=$m_build meta=$m_meta"
    return
  fi

  pass "$name"
}

# 3. C compile & execute
test_c() {
  local name="C compile and execute via nsjail rootfs"
  local job_id="smoke-c-$$"
  local out

  create_job "$job_id" '{"main.c":"#include <stdio.h>\nint main(void) { printf(\"Hello, C!\\n\"); return 0; }\n"}'

  if ! out="$(run_in_sandbox c rw "$job_id" /opt/toolchain/bin/gcc -O2 -Wall /sandbox/src/main.c -o /sandbox/build/main 2>&1)"; then
    fail "$name" "compile failed: $out"
    return
  fi

  if ! out="$(run_in_sandbox c ro "$job_id" /sandbox/build/main 2>&1)"; then
    fail "$name" "execution failed: $out"
    return
  fi

  if [ "$out" != "Hello, C!" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 4. C++ compile & execute
test_cpp() {
  local name="C++ compile and execute via nsjail rootfs"
  local job_id="smoke-cpp-$$"
  local out

  create_job "$job_id" '{"main.cpp":"#include <iostream>\nint main() { std::cout << \"Hello, C++!\" << std::endl; return 0; }\n"}'

  if ! out="$(run_in_sandbox cpp rw "$job_id" /opt/toolchain/bin/g++ -O2 -std=c++17 /sandbox/src/main.cpp -o /sandbox/build/main 2>&1)"; then
    fail "$name" "compile failed: $out"
    return
  fi

  if ! out="$(run_in_sandbox cpp ro "$job_id" /sandbox/build/main 2>&1)"; then
    fail "$name" "execution failed: $out"
    return
  fi

  if [ "$out" != "Hello, C++!" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 5. Java compile & execute
test_java() {
  local name="Java compile and execute via nsjail rootfs"
  local job_id="smoke-java-$$"
  local out

  create_job "$job_id" '{"Main.java":"public class Main {\n  public static void main(String[] args) {\n    System.out.println(\"Hello, Java!\");\n  }\n}\n"}'

  if ! out="$(run_in_sandbox java rw "$job_id" /opt/toolchain/bin/javac -J-Xmx256m -d /sandbox/build /sandbox/src/Main.java 2>&1)"; then
    fail "$name" "compile failed: $out"
    return
  fi

  if ! out="$(run_in_sandbox java ro "$job_id" /opt/toolchain/bin/java -Xmx256m -Djava.io.tmpdir=/sandbox/tmp -cp /sandbox/build Main 2>&1)"; then
    fail "$name" "execution failed: $out"
    return
  fi

  if [ "$out" != "Hello, Java!" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 6. Python execute
test_python() {
  local name="Python execute via nsjail rootfs"
  local job_id="smoke-python-$$"
  local out

  create_job "$job_id" '{"main.py":"print(\"Hello, Python!\")\n"}'

  if ! out="$(run_in_sandbox python none "$job_id" /opt/toolchain/bin/python3 /sandbox/src/main.py 2>&1)"; then
    fail "$name" "execution failed: $out"
    return
  fi

  if [ "$out" != "Hello, Python!" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 7. JavaScript execute
test_javascript() {
  local name="JavaScript execute via nsjail rootfs"
  local job_id="smoke-js-$$"
  local out

  create_job "$job_id" '{"main.js":"console.log(\"Hello, JavaScript!\");\n"}'

  if ! out="$(run_in_sandbox javascript none "$job_id" /opt/toolchain/bin/node /sandbox/src/main.js 2>&1)"; then
    fail "$name" "execution failed: $out"
    return
  fi

  if [ "$out" != "Hello, JavaScript!" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 8. Root filesystem, toolchain, source, and read-only build write restrictions
test_write_restrictions() {
  local name="Rootfs, toolchain, source, and RO build write restrictions"
  local job_id="smoke-ro-$$"
  local out

  create_job "$job_id" '{"check_ro.py":"import sys\npaths = [\"/probe\", \"/etc/probe\", \"/usr/probe\", \"/opt/toolchain/probe\", \"/sandbox/src/probe\", \"/sandbox/build/probe\", \"/sandbox/app/probe\"]\nfor p in paths:\n    try:\n        with open(p, \"w\") as f:\n            f.write(\"bad\")\n        print(f\"WRITABLE:{p}\")\n        sys.exit(1)\n    except OSError:\n        pass\nwith open(\"/sandbox/tmp/ok.txt\", \"w\") as f:\n    f.write(\"ok\")\nprint(\"RO_OK\")\n"}'

  if ! out="$(run_in_sandbox python ro "$job_id" /opt/toolchain/bin/python3 /sandbox/src/check_ro.py 2>&1)"; then
    fail "$name" "write restriction check failed: $out"
    return
  fi

  if [ "$out" != "RO_OK" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 9. Inaccessibility of runner application files, metadata dirs, and other jobs
test_isolation_boundaries() {
  local name="Inaccessibility of runner app, metadata, and other job directories"
  local job_id="smoke-iso-$$"
  local other_job="smoke-other-$$"
  local out

  create_job "$other_job" '{"secret.txt":"top-secret\n"}'
  printf 'other-meta\n' > "$JOBS_DIR/$other_job/meta/secret-meta.txt"
  chmod 0644 "$JOBS_DIR/$other_job/meta/secret-meta.txt"

  create_job "$job_id" "{\"check_iso.py\":\"import os, sys\\nblocked = [\\n  '$RUNNER_DIR/server.js',\\n  '/sandbox/app/server.js',\\n  '$JOBS_DIR',\\n  '$JOBS_DIR/$other_job/src/secret.txt',\\n  '$JOBS_DIR/$other_job/meta/secret-meta.txt',\\n  '$JOBS_DIR/$job_id/meta/self-meta.txt',\\n  '/sandbox/meta/self-meta.txt',\\n]\\nfor p in blocked:\\n    if os.path.exists(p):\\n        print(f'ACCESSIBLE:{p}')\\n        sys.exit(1)\\napp_entries = os.listdir('/sandbox/app')\\nif app_entries:\\n    print(f'APP_NOT_EMPTY:{app_entries}')\\n    sys.exit(1)\\nprint('ISO_OK')\\n\"}"
  printf 'self-meta\n' > "$JOBS_DIR/$job_id/meta/self-meta.txt"
  chmod 0644 "$JOBS_DIR/$job_id/meta/self-meta.txt"

  if ! out="$(run_in_sandbox python ro "$job_id" /opt/toolchain/bin/python3 /sandbox/src/check_iso.py 2>&1)"; then
    fail "$name" "isolation check failed: $out"
    return
  fi

  if [ "$out" != "ISO_OK" ]; then
    fail "$name" "unexpected output: '$out'"
    return
  fi

  pass "$name"
}

# 10. Workspace cleanup
test_workspace_cleanup() {
  local name="Workspace cleanup"
  local j

  for j in "${CREATED_JOBS[@]}"; do
    if ! cleanup_job "$j"; then
      fail "$name" "cleanup failed for $j"
      return
    fi
    if [ -e "$JOBS_DIR/$j" ]; then
      fail "$name" "job directory still exists after cleanup: $JOBS_DIR/$j"
      return
    fi
  done

  CREATED_JOBS=()
  pass "$name"
}

test_layout_and_mount_points
test_workspace_permissions
test_c
test_cpp
test_java
test_python
test_javascript
test_write_restrictions
test_isolation_boundaries
test_workspace_cleanup

exit "$FAILED"
