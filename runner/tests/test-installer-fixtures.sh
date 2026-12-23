#!/usr/bin/env bash
set -euo pipefail

# Executable fixture tests for deploy/scripts/install-runner.sh (Phase 11.1.7D.2.1).
# Runs in an isolated /tmp sandbox with stubbed docker/systemctl/account tools and
# invokes the real compiled oj-broker binary for --init-state and --verify-clean-state.
# Never mutates /opt/onlinejudge, /etc/systemd/system, host accounts, or /run/lock.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REAL_INSTALLER="${REPO_ROOT}/deploy/scripts/install-runner.sh"
REAL_BROKER_BIN="${REPO_ROOT}/runner/broker/build/release/oj-broker"

if [ "$(uname -s)" != "Linux" ] || [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "SKIP: test-installer-fixtures.sh requires Linux root (isolated /tmp sandbox)"
  exit 0
fi

[ -x "$REAL_BROKER_BIN" ] || {
  echo "ERROR: Missing built oj-broker at ${REAL_BROKER_BIN}; run 'make -C runner/broker release' first" >&2
  exit 1
}

REAL_NODE="${OJ_FIXTURE_REAL_NODE:-}"
if [ -z "$REAL_NODE" ]; then
  REAL_NODE="$(command -v node || true)"
fi
if [ -z "$REAL_NODE" ] || [[ "$REAL_NODE" != /* ]] || [ ! -f "$REAL_NODE" ] || [ ! -x "$REAL_NODE" ]; then
  echo "ERROR: Invalid or missing Node.js executable (OJ_FIXTURE_REAL_NODE='${REAL_NODE:-}')" >&2
  exit 1
fi
export OJ_FIXTURE_REAL_NODE="$REAL_NODE"

probe_dir_executable() {
  local dir="$1"
  local probe_file
  probe_file="$(mktemp "${dir}/.oj-exec-probe-XXXXXX" 2>/dev/null || true)"
  [ -n "$probe_file" ] || return 1
  printf '#!/usr/bin/env bash\nexit 0\n' > "$probe_file"
  chmod 0755 "$probe_file"
  if "$probe_file" >/dev/null 2>&1; then
    rm -f "$probe_file"
    return 0
  fi
  rm -f "$probe_file"
  return 1
}

describe_mount_options() {
  local target="$1"
  if command -v findmnt >/dev/null 2>&1; then
    findmnt -T "$target" -no TARGET,FSTYPE,OPTIONS 2>/dev/null || printf 'unknown'
  else
    df -P "$target" 2>/dev/null | tail -n 1 || printf 'unknown'
  fi
}

FIX_ROOT=""
STUB_ROOT=""
cleanup_fixtures() {
  local rc=$?
  if [ -n "$FIX_ROOT" ] && [ -d "$FIX_ROOT" ]; then
    rm -rf -- "$FIX_ROOT"
  fi
  if [ -n "$STUB_ROOT" ] && [ -d "$STUB_ROOT" ]; then
    rm -rf -- "$STUB_ROOT"
  fi
  exit "$rc"
}
trap cleanup_fixtures EXIT

select_executable_fix_root() {
  local candidate_parent cand
  for candidate_parent in /run /var/cache /mnt /srv; do
    if [ "${OJ_FIXTURE_FORCE_PRIMARY_NOEXEC:-0}" = "1" ] && [ "$candidate_parent" = "/run" ]; then
      continue
    fi
    [ -d "$candidate_parent" ] && [ ! -L "$candidate_parent" ] || continue
    cand="$(mktemp -d "${candidate_parent}/oj-inst-fix-XXXXXX" 2>/dev/null || true)"
    [ -n "$cand" ] || continue
    chown root:root "$cand"
    chmod 0755 "$cand"
    if probe_dir_executable "$cand"; then
      FIX_ROOT="$cand"
      return 0
    fi
    rm -rf -- "$cand"
  done
  return 1
}

select_executable_fix_root || {
  echo "ERROR: Unable to create an executable root-owned fixture directory under /run, /var/cache, /mnt, or /srv" >&2
  exit 1
}

STUB_BIN="${FIX_ROOT}/stub-bin"
BASE_DIR="${FIX_ROOT}/opt/onlinejudge"
SYS_DIR="${FIX_ROOT}/etc/systemd/system"
TMPF_DEST="${FIX_ROOT}/etc/tmpfiles.d/onlinejudge-broker.conf"
CG_ROOT="${FIX_ROOT}/sys/fs/cgroup"
LOCK_DIR="${FIX_ROOT}/lock"
TPL_DIR="${FIX_ROOT}/templates"
IMG_PAYLOAD="${FIX_ROOT}/image-payload"

mkdir -p "$STUB_BIN" "$BASE_DIR" "$SYS_DIR" "$(dirname "$TMPF_DEST")" "$CG_ROOT" "$LOCK_DIR" "$TPL_DIR"
chown -R root:root "$FIX_ROOT"
chmod 0755 "$FIX_ROOT" "${FIX_ROOT}/opt" "$BASE_DIR"

cp "$REAL_INSTALLER" "${FIX_ROOT}/install-runner.sh"
chown root:root "${FIX_ROOT}/install-runner.sh"
chmod 0755 "${FIX_ROOT}/install-runner.sh"

cp "${REPO_ROOT}/deploy/systemd/onlinejudge-runner.service" "${TPL_DIR}/onlinejudge-runner.service"
cp "${REPO_ROOT}/deploy/systemd/onlinejudge-broker.service" "${TPL_DIR}/onlinejudge-broker.service"
cp "${REPO_ROOT}/deploy/systemd/onlinejudge.slice" "${TPL_DIR}/onlinejudge.slice"
cp "${REPO_ROOT}/deploy/tmpfiles/onlinejudge-broker.conf" "${TPL_DIR}/onlinejudge-broker.conf"

# Legacy unit template for downgrade fixture
cat > "${TPL_DIR}/onlinejudge-runner.legacy.service" <<'EOF'
[Unit]
Description=OnlineJudge Legacy Runne
[Service]
User=oj-runne
Delegate=cpu memory pids
ExecStart=/usr/bin/node /opt/onlinejudge/current/runner/server.js
EOF

# Build synthetic image payload matching verify_release_tree
mkdir -p "${IMG_PAYLOAD}/opt/onlinejudge/runner/src" \
         "${IMG_PAYLOAD}/opt/onlinejudge/runner/config/seccomp" \
         "${IMG_PAYLOAD}/opt/onlinejudge/runner/node_modules/express" \
         "${IMG_PAYLOAD}/usr/local/bin"

for lang in c cpp python java javascript; do
  rfs="${IMG_PAYLOAD}/opt/onlinejudge/rootfs/${lang}"
  tc="${IMG_PAYLOAD}/opt/onlinejudge/toolchains/${lang}"
  mkdir -p "${rfs}/etc" "${rfs}/usr/bin" "${rfs}/usr/lib/x86_64-linux-gnu" "${rfs}/usr/lib64" "${tc}/bin"
  touch "${rfs}/etc/passwd" "${rfs}/usr/lib/x86_64-linux-gnu/libc.so.6"
  ln -sfn "usr/bin" "${rfs}/bin"
  ln -sfn "usr/lib" "${rfs}/lib"
  ln -sfn "usr/lib64" "${rfs}/lib64"
  ln -sfn "sandbox/tmp" "${rfs}/tmp"
  case "$lang" in
    c) b=gcc ;; cpp) b=g++ ;; python) b=python3 ;; java) b=javac ;; javascript) b=node ;;
  esac
  printf '#!/bin/sh\nexit 0\n' > "${tc}/bin/${b}"
  chmod 0755 "${tc}/bin/${b}"
  ln -sfn "/opt/toolchain/bin/${b}" "${rfs}/usr/bin/${b}"
done
for extra_c in as ld; do
  printf '#!/bin/sh\nexit 0\n' > "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/c/bin/${extra_c}"
  chmod 0755 "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/c/bin/${extra_c}"
done
for extra_cpp in gcc as ld; do
  printf '#!/bin/sh\nexit 0\n' > "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/cpp/bin/${extra_cpp}"
  chmod 0755 "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/cpp/bin/${extra_cpp}"
done
printf '#!/bin/sh\nexit 0\n' > "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/java/bin/java"
chmod 0755 "${IMG_PAYLOAD}/opt/onlinejudge/toolchains/java/bin/java"
mkdir -p "${IMG_PAYLOAD}/opt/onlinejudge/rootfs/java/etc/java-17-openjdk"

for p in compile.kafel c.kafel cpp.kafel python.kafel java.kafel javascript.kafel; do
  echo "ALLOW { EXIT }" > "${IMG_PAYLOAD}/opt/onlinejudge/runner/config/seccomp/${p}"
done
for js in server.js src/app.js src/brokerClient.js src/brokerExecutionEngine.js src/healthcheck.js src/verdict.js; do
  echo "module.exports = {};" > "${IMG_PAYLOAD}/opt/onlinejudge/runner/${js}"
done
echo "module.exports = {};" > "${IMG_PAYLOAD}/opt/onlinejudge/runner/node_modules/express/index.js"

cat > "${IMG_PAYLOAD}/usr/local/bin/nsjail" <<'EOF'
#!/bin/sh
echo "--use_cgroupv2 --cgroupv2_mount --chroot --seccomp_policy --user --broker_sync_fds"
exit 0
EOF
chmod 0755 "${IMG_PAYLOAD}/usr/local/bin/nsjail"

cat > "${IMG_PAYLOAD}/usr/local/bin/oj-broker" <<EOF
#!/bin/sh
case " \$* " in
  *" --init-state "*|*" --verify-clean-state "*)
    exec "${REAL_BROKER_BIN}" "\$@" --use-current-euid --allow-test-tmp
    ;;
  *)
    exec "${REAL_BROKER_BIN}" "\$@"
    ;;
esac
EOF
chmod 0755 "${IMG_PAYLOAD}/usr/local/bin/oj-broker"

# Stubs in STUB_BIN
cat > "${STUB_BIN}/docker" <<EOF
#!/usr/bin/env bash
case "\$1" in
  ps) exit 0 ;;
  image)
    if [ "\$2" = "inspect" ]; then
      case "\$*" in
        *Os*Architecture*) echo "linux/amd64" ;;
        *revision*) echo "deadbeef1234" ;;
      esac
      exit 0
    fi
    ;;
  create) echo "stub-cid-1"; exit 0 ;;
  cp)
    src="\${2#stub-cid-1:}"
    dst="\$3"
    cp -a "${IMG_PAYLOAD}\${src}" "\$dst"
    exit 0
    ;;
  rm) exit 0 ;;
  pull) exit 0 ;;
esac
exit 0
EOF

cat > "${STUB_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  show)
    case "$*" in
      *LoadState*) echo "loaded" ;;
      *ActiveState*) echo "inactive" ;;
      *SubState*) echo "dead" ;;
    esac
    exit 0
    ;;
  list-units|daemon-reload) exit 0 ;;
esac
exit 0
EOF

cat > "${STUB_BIN}/systemd-tmpfiles" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

cat > "${STUB_BIN}/ldconfig" <<'EOF'
#!/usr/bin/env bash
echo "libprotobuf.so.32 (libc6,x86-64) => /lib/x86_64-linux-gnu/libprotobuf.so.32"
echo "libnl-route-3.so.200 (libc6,x86-64) => /lib/x86_64-linux-gnu/libnl-route-3.so.200"
EOF

cat > "${STUB_BIN}/ldd" <<'EOF'
#!/usr/bin/env bash
echo "linux-vdso.so.1 (0x00007fff00000000)"
EOF

cat > "${STUB_BIN}/df" <<'EOF'
#!/usr/bin/env bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "overlay 104857600 10485760 94371840 10% /"
EOF

cat > "${STUB_BIN}/id" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "-u" ] && [ "$2" = "oj-runner" ]; then echo "998"; exit 0; fi
if [ "$1" = "-u" ] && [ "$2" = "oj-broker" ]; then echo "997"; exit 0; fi
if [ "$1" = "-g" ] && [ "$2" = "oj-runner" ]; then echo "998"; exit 0; fi
if [ "$1" = "-g" ] && [ "$2" = "oj-broker" ]; then echo "997"; exit 0; fi
if [ "$1" = "-nG" ] && [ "$2" = "oj-runner" ]; then echo "oj-runner"; exit 0; fi
if [ "$1" = "-nG" ] && [ "$2" = "oj-broker" ]; then echo "oj-broker"; exit 0; fi
exec /usr/bin/id "$@"
EOF

cat > "${STUB_BIN}/getent" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "group" ] && [ "$2" = "oj-runner" ]; then echo "oj-runner:x:998:"; exit 0; fi
if [ "$1" = "group" ] && [ "$2" = "oj-broker" ]; then echo "oj-broker:x:997:"; exit 0; fi
if [ "$1" = "passwd" ] && [ "$2" = "oj-runner" ]; then echo "oj-runner:x:998:998::/nonexistent:/usr/sbin/nologin"; exit 0; fi
if [ "$1" = "passwd" ] && [ "$2" = "oj-broker" ]; then echo "oj-broker:x:997:997::/nonexistent:/usr/sbin/nologin"; exit 0; fi
exec /usr/bin/getent "$@"
EOF

cat > "${STUB_BIN}/chown" <<'EOF'
#!/usr/bin/env bash
# Keep root:root ownership in isolated sandbox so real oj-broker --use-current-euid validates uid 0
exit 0
EOF

cat > "${STUB_BIN}/install" <<'EOF'
#!/usr/bin/env bash
args=()
for a in "$@"; do
  if [ "$a" = "oj-broker" ] || [ "$a" = "oj-runner" ]; then
    args+=("root")
  else
    args+=("$a")
  fi
done
exec /usr/bin/install "${args[@]}"
EOF

cat > "${STUB_BIN}/runuser" <<'EOF'
#!/usr/bin/env bash
while [ "$1" != "--" ]; do shift; done
shift
exec "$@"
EOF

cat > "${STUB_BIN}/node" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "-v" ]; then
  echo "v22.14.0"
  exit 0
fi
if [ -z "${OJ_FIXTURE_REAL_NODE:-}" ] || [ ! -x "$OJ_FIXTURE_REAL_NODE" ]; then
  echo "ERROR: OJ_FIXTURE_REAL_NODE is unset or not executable: ${OJ_FIXTURE_REAL_NODE:-}" >&2
  exit 1
fi
exec "$OJ_FIXTURE_REAL_NODE" "$@"
EOF

chmod +x "${STUB_BIN}"/*
export PATH="${STUB_BIN}:${PATH}"
export HOST_NODE_BIN="${STUB_BIN}/node"
export SYSTEMD_DIR="$SYS_DIR"
export TMPFILES_DEST="$TMPF_DEST"
export CGROUP_ROOT="$CG_ROOT"
export DEPLOY_LOCK_FILE="${LOCK_DIR}/deploy.lock"
export DIAG_LOCK_FILE="${LOCK_DIR}/diag.lock"

verify_node_stub_preflight() {
  local resolved child_resolved sim_ver exec_out
  if [ ! -f "${STUB_BIN}/node" ] || [ ! -x "${STUB_BIN}/node" ]; then
    echo "ERROR: Node stub missing or not executable at ${STUB_BIN}/node" >&2
    ls -ld "$STUB_BIN" "${STUB_BIN}/node" >&2 || true
    echo "Mount options: $(describe_mount_options "$STUB_BIN")" >&2
    exit 1
  fi
  hash -r
  resolved="$(command -v node || true)"
  if [ "$resolved" != "${STUB_BIN}/node" ]; then
    echo "ERROR: Expected 'command -v node' to resolve to ${STUB_BIN}/node, got '${resolved}'" >&2
    ls -ld "$STUB_BIN" "${STUB_BIN}/node" >&2 || true
    echo "Mount options: $(describe_mount_options "$STUB_BIN")" >&2
    exit 1
  fi
  sim_ver="$("${STUB_BIN}/node" -v 2>&1 || true)"
  if [ "$sim_ver" != "v22.14.0" ]; then
    echo "ERROR: Expected simulated Node.js version 'v22.14.0', got '${sim_ver}'" >&2
    ls -ld "$STUB_BIN" "${STUB_BIN}/node" >&2 || true
    echo "Mount options: $(describe_mount_options "$STUB_BIN")" >&2
    exit 1
  fi
  exec_out="$(node -e 'process.stdout.write("NODE_EXEC_OK")' 2>&1 || true)"
  if [ "$exec_out" != "NODE_EXEC_OK" ]; then
    echo "ERROR: Non-version Node.js execution failed through stub (got '${exec_out}', real='${OJ_FIXTURE_REAL_NODE}')" >&2
    ls -ld "$STUB_BIN" "${STUB_BIN}/node" "$OJ_FIXTURE_REAL_NODE" >&2 || true
    echo "Mount options: $(describe_mount_options "$STUB_BIN")" >&2
    exit 1
  fi
  child_resolved="$(bash -c 'hash -r; command -v node' || true)"
  if [ "$child_resolved" != "${STUB_BIN}/node" ]; then
    echo "ERROR: Child bash shell resolved 'command -v node' to '${child_resolved}' instead of ${STUB_BIN}/node" >&2
    ls -ld "$STUB_BIN" "${STUB_BIN}/node" >&2 || true
    echo "Mount options: $(describe_mount_options "$STUB_BIN")" >&2
    exit 1
  fi
}

verify_node_stub_preflight

IMG1="ghcr.io/example/onlinejudge-runner@sha256:$(printf '1%.0s' {1..64})"
IMG2="ghcr.io/example/onlinejudge-runner@sha256:$(printf '2%.0s' {1..64})"

run_inst() {
  bash "${FIX_ROOT}/install-runner.sh" \
    --base-dir "$BASE_DIR" \
    --unit-src "${TPL_DIR}/onlinejudge-runner.service" \
    --broker-unit-src "${TPL_DIR}/onlinejudge-broker.service" \
    --slice-src "${TPL_DIR}/onlinejudge.slice" \
    --tmpfiles-src "${TPL_DIR}/onlinejudge-broker.conf" \
    "$@"
}

# 1. Fresh install
run_inst --image "$IMG1" --source-revision deadbeef1234
grep -q 'state=COMPLETED' "${BASE_DIR}/state-migration.journal"
[ -f "${BASE_DIR}/state/initialized.json" ]
[ -f "${BASE_DIR}/state/session.json" ]
echo "PASS fixture_1_fresh_install"

# 2. Second install (upgrade) after completed journal
sleep 1
run_inst --image "$IMG2" --source-revision deadbeef1234
[ "$(grep -c 'state=COMPLETED' "${BASE_DIR}/state-migration.journal")" -eq 2 ]
echo "PASS fixture_2_upgrade_after_completed_journal"

# 3. Valid broker-to-broker rollback
run_inst --rollback
[ "$(grep -c 'state=COMPLETED' "${BASE_DIR}/state-migration.journal")" -eq 3 ]
echo "PASS fixture_3_broker_rollback"

# 4. Incomplete migration journal must be rejected
cp "${BASE_DIR}/state-migration.journal" "${FIX_ROOT}/journal.bak"
echo "TX_BEGIN tx=tx-broken mode=install ts=2026-12-22T00:00:00Z" >> "${BASE_DIR}/state-migration.journal"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: incomplete journal was accepted" >&2
  exit 1
fi
echo "PASS fixture_4_incomplete_journal_rejected"

# 5. Malformed journal must be rejected
echo "NOT_A_VALID_JOURNAL_LINE" > "${BASE_DIR}/state-migration.journal"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: malformed journal was accepted" >&2
  exit 1
fi
cp "${FIX_ROOT}/journal.bak" "${BASE_DIR}/state-migration.journal"
echo "PASS fixture_5_malformed_journal_rejected"

# 6. Dirty-state refusal (residual job workspace & cleanup-failure.json)
mkdir -p "${BASE_DIR}/jobs/job-leftover"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: dirty jobs directory was accepted" >&2
  exit 1
fi
rmdir "${BASE_DIR}/jobs/job-leftover"

echo '{"version":1}' > "${BASE_DIR}/state/cleanup-failure.json"
chmod 0600 "${BASE_DIR}/state/cleanup-failure.json"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: cleanup-failure.json was accepted" >&2
  exit 1
fi
rm -f "${BASE_DIR}/state/cleanup-failure.json"
echo "PASS fixture_6_dirty_state_rejected"

# 7. Mandatory inspection failure and backup failure must fail closed before journal mutation
JOURNAL_BEFORE_FAIL="$(cat "${BASE_DIR}/state-migration.journal")"
export STUB_SYSTEMCTL_FAIL_LIST=1
cat > "${STUB_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  show)
    case "$*" in
      *LoadState*) echo "loaded" ;;
      *ActiveState*) echo "inactive" ;;
      *SubState*) echo "dead" ;;
    esac
    exit 0
    ;;
  list-units)
    if [ "${STUB_SYSTEMCTL_FAIL_LIST:-0}" = "1" ]; then
      exit 1
    fi
    exit 0
    ;;
  daemon-reload) exit 0 ;;
esac
exit 0
EOF
chmod +x "${STUB_BIN}/systemctl"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: systemctl list-units failure did not fail closed" >&2
  exit 1
fi
unset STUB_SYSTEMCTL_FAIL_LIST
[ "$(cat "${BASE_DIR}/state-migration.journal")" = "$JOURNAL_BEFORE_FAIL" ]
echo "PASS fixture_7_mandatory_inspection_failure_fails_closed"

# Backup failure (unreadable state file causing cp -a failure) must abort before TX_BEGIN
chmod 0000 "${BASE_DIR}/state/session.json"
# Wait: as root, chmod 0000 is still readable; simulate backup failure via stub cp failing on state/ copy
cat > "${STUB_BIN}/cp" <<'EOF'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    */state/.) exit 1 ;;
  esac
done
exec /bin/cp "$@"
EOF
chmod +x "${STUB_BIN}/cp"
chmod 0600 "${BASE_DIR}/state/session.json"
if run_inst --image "$IMG1" >/dev/null 2>&1; then
  echo "FAIL: backup copy failure did not fail closed" >&2
  exit 1
fi
rm -f "${STUB_BIN}/cp"
[ "$(cat "${BASE_DIR}/state-migration.journal")" = "$JOURNAL_BEFORE_FAIL" ]
echo "PASS fixture_8_backup_failure_fails_closed"

# 9. Genuine legacy downgrade fixture:
#    - Reject broker release downgrade
#    - Construct genuine legacy release (no oj-broker, no brokerClient/brokerExecutionEngine,
#      no --broker_sync_fds, all original legacy runtime modules, consistent manifest + metadata)
if bash "${FIX_ROOT}/install-runner.sh" --base-dir "$BASE_DIR" --downgrade-legacy --unit-src "${TPL_DIR}/onlinejudge-runner.legacy.service" >/dev/null 2>&1; then
  echo "FAIL: --downgrade-legacy accepted a broker target" >&2
  exit 1
fi

LEGACY_REL="${BASE_DIR}/releases/runner-legacy-0001"
cp -a "$(readlink -f "${BASE_DIR}/previous")" "$LEGACY_REL"
rm -f "${LEGACY_REL}/bin/oj-broker" \
      "${LEGACY_REL}/runner/src/brokerClient.js" \
      "${LEGACY_REL}/runner/src/brokerExecutionEngine.js"

for mod in \
  src/executionEngine.js \
  src/cgroups.js \
  src/cleanupState.js \
  src/sandboxRunner.js \
  src/seccomp.js \
  src/startupCleanup.js \
  src/workspace.js; do
  echo "module.exports = {};" > "${LEGACY_REL}/runner/${mod}"
done

cat > "${LEGACY_REL}/bin/nsjail" <<'EOF'
#!/bin/sh
echo "--use_cgroupv2 --cgroupv2_mount --chroot --seccomp_policy --user"
exit 0
EOF
chmod 0755 "${LEGACY_REL}/bin/nsjail"

LEG_NSJAIL_SHA="$(sha256sum "${LEGACY_REL}/bin/nsjail" | awk '{print $1}')"
LEG_UNIT_SHA="$(sha256sum "${TPL_DIR}/onlinejudge-runner.legacy.service" | awk '{print $1}')"

write_legacy_provenance() {
  local nj_sha="$1"
  local un_sha="$2"
  local man_nj_sha="${3:-$nj_sha}"
  cat > "${LEGACY_REL}/RELEASE_METADATA" <<EOF
RUNNER_IMAGE=${IMG1}
INSTALL_DIR=${LEGACY_REL}
ARCHITECTURE=linux/amd64
NSJAIL_SHA256=${nj_sha}
SYSTEMD_UNIT_SHA256=${un_sha}
EOF
  node -e '
    const fs = require("node:fs");
    const [outPath, img, dir, nj, un] = process.argv.slice(1);
    fs.writeFileSync(outPath, JSON.stringify({
      runner_image: img,
      install_dir: dir,
      architecture: "linux/amd64",
      nsjail_sha256: nj,
      systemd_unit_sha256: un,
    }, null, 2) + "\n");
  ' "${LEGACY_REL}/manifest.json" "$IMG1" "$LEGACY_REL" "$man_nj_sha" "$un_sha"
}

ln -sfnT "$LEGACY_REL" "${BASE_DIR}/previous"

# 9a. Separated broker unit selection must be rejected
write_legacy_provenance "$LEG_NSJAIL_SHA" "$LEG_UNIT_SHA"
if bash "${FIX_ROOT}/install-runner.sh" --base-dir "$BASE_DIR" --downgrade-legacy --unit-src "${TPL_DIR}/onlinejudge-runner.service" >/dev/null 2>&1; then
  echo "FAIL: --downgrade-legacy accepted separated broker runner unit" >&2
  exit 1
fi

# 9b. Mismatched legacy unit checksum must be rejected
write_legacy_provenance "$LEG_NSJAIL_SHA" "$(printf 'f%.0s' {1..64})"
if bash "${FIX_ROOT}/install-runner.sh" --base-dir "$BASE_DIR" --downgrade-legacy --unit-src "${TPL_DIR}/onlinejudge-runner.legacy.service" >/dev/null 2>&1; then
  echo "FAIL: --downgrade-legacy accepted mismatched legacy unit checksum" >&2
  exit 1
fi

# 9c. Altered binary hash or inconsistent manifest must be rejected
write_legacy_provenance "$(printf 'e%.0s' {1..64})" "$LEG_UNIT_SHA" "$LEG_NSJAIL_SHA"
if bash "${FIX_ROOT}/install-runner.sh" --base-dir "$BASE_DIR" --downgrade-legacy --unit-src "${TPL_DIR}/onlinejudge-runner.legacy.service" >/dev/null 2>&1; then
  echo "FAIL: --downgrade-legacy accepted inconsistent manifest/binary hash" >&2
  exit 1
fi

# 9d. Valid legacy downgrade succeeds
write_legacy_provenance "$LEG_NSJAIL_SHA" "$LEG_UNIT_SHA"
bash "${FIX_ROOT}/install-runner.sh" --base-dir "$BASE_DIR" --downgrade-legacy --unit-src "${TPL_DIR}/onlinejudge-runner.legacy.service"
[ "$(readlink -f "${BASE_DIR}/current")" = "$LEGACY_REL" ]
[ ! -e "${SYS_DIR}/onlinejudge-broker.service" ]
grep -q 'Delegate=cpu memory pids' "${SYS_DIR}/onlinejudge-runner.service"
echo "PASS fixture_9_genuine_legacy_downgrade_and_guards"

# 10. Malformed staged release must be rejected by native --verify-release before TX_BEGIN,
#     leaving pointers, state, journal, and units completely unchanged, and allowing subsequent valid install
run_inst --image "$IMG1" --source-revision deadbeef1234

CUR_BEFORE="$(readlink -f "${BASE_DIR}/current")"
PREV_BEFORE="$(readlink -f "${BASE_DIR}/previous")"
JOURNAL_BEFORE="$(cat "${BASE_DIR}/state-migration.journal")"
INIT_BEFORE="$(cat "${BASE_DIR}/state/initialized.json")"
SESS_BEFORE="$(cat "${BASE_DIR}/state/session.json")"
UNIT_HASHES_BEFORE="$(sha256sum "${SYS_DIR}/onlinejudge-runner.service" "${SYS_DIR}/onlinejudge-broker.service" "${SYS_DIR}/onlinejudge.slice" "${TMPF_DEST}")"

ln -sfn "nonexistent_target.so.1" "${IMG_PAYLOAD}/opt/onlinejudge/rootfs/c/usr/lib/x86_64-linux-gnu/libmvec.so.1"
set +e
FIX10_OUT="$(run_inst --image "$IMG2" --source-revision deadbeef1234 2>&1)"
FIX10_RC=$?
set -e
rm -f "${IMG_PAYLOAD}/opt/onlinejudge/rootfs/c/usr/lib/x86_64-linux-gnu/libmvec.so.1"

[ "$FIX10_RC" -ne 0 ] || { echo "FAIL: installer accepted malformed staged release" >&2; exit 1; }
printf '%s\n' "$FIX10_OUT" | grep -qE 'ERR_SYMLINK_DETECTED|DANGLING_TARGET' || {
  echo "FAIL: fixture 10 did not reach native symlink rejection:" >&2
  printf '%s\n' "$FIX10_OUT" >&2
  exit 1
}
printf '%s\n' "$FIX10_OUT" | grep -q 'Native offline release verification failed' || {
  echo "FAIL: fixture 10 did not fail at native offline release verification:" >&2
  printf '%s\n' "$FIX10_OUT" >&2
  exit 1
}
[ "$(readlink -f "${BASE_DIR}/current")" = "$CUR_BEFORE" ]
[ "$(readlink -f "${BASE_DIR}/previous")" = "$PREV_BEFORE" ]
[ "$(cat "${BASE_DIR}/state-migration.journal")" = "$JOURNAL_BEFORE" ]
[ "$(cat "${BASE_DIR}/state/initialized.json")" = "$INIT_BEFORE" ]
[ "$(cat "${BASE_DIR}/state/session.json")" = "$SESS_BEFORE" ]
[ "$(sha256sum "${SYS_DIR}/onlinejudge-runner.service" "${SYS_DIR}/onlinejudge-broker.service" "${SYS_DIR}/onlinejudge.slice" "${TMPF_DEST}")" = "$UNIT_HASHES_BEFORE" ]

# Subsequent valid installation must succeed cleanly
sleep 1
run_inst --image "$IMG2" --source-revision deadbeef1234
[ "$(readlink -f "${BASE_DIR}/current")" != "$CUR_BEFORE" ]
[ "$(readlink -f "${BASE_DIR}/previous")" = "$CUR_BEFORE" ]
echo "PASS fixture_10_malformed_staged_release_rejected_by_native_verify"
