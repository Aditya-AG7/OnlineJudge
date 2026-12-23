#!/usr/bin/env bash
set -euo pipefail

# Regression tests for deploy/scripts/run-host-native-compat.sh (Phase 11.1.7E.4.1).
# Exercises broker binary ownership checks, false-positive process conflict detection,
# fail-closed unit inspection, early broker startup failure cleanup, and dirty-state
# preservation in a completely isolated sandbox (no real locks, systemd, or cgroups touched).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REAL_LAUNCHER="${REPO_ROOT}/deploy/scripts/run-host-native-compat.sh"
REAL_BROKER_BIN="${REPO_ROOT}/runner/broker/build/release/oj-broker"

if [ "$(uname -s)" != "Linux" ] || [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "SKIP: test-diagnostic-launcher.sh requires Linux root"
  exit 0
fi

[ -x "$REAL_BROKER_BIN" ] || {
  echo "ERROR: Missing built oj-broker at ${REAL_BROKER_BIN}" >&2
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

DIAG_FIX=""
for parent in /run /var/cache /mnt /srv; do
  [ -d "$parent" ] && [ ! -L "$parent" ] || continue
  cand="$(mktemp -d "${parent}/oj-diag-fix-XXXXXX" 2>/dev/null || true)"
  [ -n "$cand" ] || continue
  chown root:root "$cand"
  chmod 0755 "$cand"
  probe="${cand}/.probe"
  printf '#!/bin/sh\nexit 0\n' > "$probe"
  chmod 0755 "$probe"
  if "$probe" >/dev/null 2>&1; then
    rm -f "$probe"
    DIAG_FIX="$cand"
    break
  fi
  rm -rf -- "$cand"
done
[ -n "$DIAG_FIX" ] || { echo "ERROR: No executable sandbox parent found" >&2; exit 1; }
trap 'rm -rf -- "$DIAG_FIX"' EXIT

TRUSTED_NODE="${DIAG_FIX}/trusted-node"

install -o root -g root -m 0755 \
  "$REAL_NODE" "$TRUSTED_NODE"

[ "$(stat -c '%u:%g:%a' "$TRUSTED_NODE")" = "0:0:755" ] || {
  echo "ERROR: Trusted fixture Node.js permissions are invalid" >&2
  exit 1
}

"$TRUSTED_NODE" --version >/dev/null

STUB_BIN="${DIAG_FIX}/stub-bin"
BASE_DIR="${DIAG_FIX}/opt/onlinejudge"
REL_DIR="${BASE_DIR}/releases/rel-diag-1"
STUB_LOG="${DIAG_FIX}/stub-invocations.log"
mkdir -p "$STUB_BIN" "${BASE_DIR}/jobs" "${BASE_DIR}/state" "${BASE_DIR}/deploy/scripts" "${BASE_DIR}/deploy/tests" \
         "${REL_DIR}/bin" "${REL_DIR}/runner/src" "${DIAG_FIX}/run-systemd" "${DIAG_FIX}/cg/system.slice"
chown -R root:root "$DIAG_FIX"
chmod 0755 "$DIAG_FIX" "$BASE_DIR" "${BASE_DIR}/releases" "$REL_DIR" "${BASE_DIR}/jobs" "${BASE_DIR}/state" \
           "${BASE_DIR}/deploy" "${BASE_DIR}/deploy/scripts" "${BASE_DIR}/deploy/tests" "${REL_DIR}/runner" "${REL_DIR}/runner/src" \
           "${DIAG_FIX}/run-systemd"
chmod 0750 "${REL_DIR}/bin"

cp "$REAL_LAUNCHER" "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh"
chmod 0755 "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh"
echo "// compat stub" > "${BASE_DIR}/deploy/tests/host-native-compat.js"
chmod 0644 "${BASE_DIR}/deploy/tests/host-native-compat.js"
printf '#!/bin/sh\nexit 0\n' > "${REL_DIR}/bin/nsjail"
chmod 0750 "${REL_DIR}/bin/nsjail"
cp "$REAL_BROKER_BIN" "${REL_DIR}/bin/oj-broker"
chmod 0750 "${REL_DIR}/bin/oj-broker"
ln -sfn "$REL_DIR" "${BASE_DIR}/current"

cat > "${STUB_BIN}/id" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "-u" ] && [ "$2" = "oj-runner" ]; then echo "998"; exit 0; fi
if [ "$1" = "-u" ] && [ "$2" = "oj-broker" ]; then echo "0"; exit 0; fi
if [ "$1" = "-g" ] && [ "$2" = "oj-runner" ]; then echo "998"; exit 0; fi
if [ "$1" = "-g" ] && [ "$2" = "oj-broker" ]; then echo "0"; exit 0; fi
exec /usr/bin/id "$@"
EOF

cat > "${STUB_BIN}/runuser" <<'EOF'
#!/usr/bin/env bash
user=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-u" ]; then user="$2"; shift 2; continue; fi
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
if [[ "$user" == "oj-runner" && "$1" == "test" && "$2" == "!" ]]; then
  # Simulated unprivileged oj-runner cannot traverse 0750 root:oj-broker bin/
  exit 0
fi
if [ "$user" = "oj-runner" ] && [ "$1" = "test" ] && [ "$2" = "-x" ]; then
  exit 1
fi
if [ "$1" = "${BASE_DIR}/current/bin/oj-broker" ]; then
  echo "runuser:${1} ${2:-}" >> "$STUB_LOG"
  if [ "${STUB_DIRTY_VERIFY_FAIL:-0}" = "1" ] && [ "${2:-}" = "--verify-clean-state" ]; then
    exit 1
  fi
  exec "$@" --use-current-euid --allow-test-tmp
fi
exec "$@"
EOF

cat > "${STUB_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl:$1" >> "$STUB_LOG"
case "$1" in
  show)
    case "$*" in
      *LoadState*) echo "${STUB_UNIT_LOAD_STATE:-not-found}" ;;
      *ActiveState*) echo "inactive" ;;
      *SubState*) echo "dead" ;;
    esac
    exit 0
    ;;
  list-units)
    if [ "${STUB_FAIL_LIST_UNITS:-0}" = "1" ]; then
      exit 1
    fi
    exit 0
    ;;
  daemon-reload|stop) exit 0 ;;
esac
exit 0
EOF

cat > "${STUB_BIN}/systemd-run" <<'EOF'
#!/usr/bin/env bash
echo "systemd-run:$*" >> "$STUB_LOG"
if [ "${STUB_BROKER_START_FAIL:-0}" = "1" ]; then
  if [ "${STUB_TOUCH_DIRTY_ON_START_FAIL:-0}" = "1" ]; then
    printf '{"version":1,"cleanup_failed":true}\n' > "${DIAG_RUNTIME_ROOT}/state/cleanup-failure.json"
  fi
  exit 1
fi
exit 0
EOF

cat > "${STUB_BIN}/chown" <<'EOF'
#!/usr/bin/env bash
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

chmod +x "${STUB_BIN}"/*
export PATH="${STUB_BIN}:${PATH}"
export BASE_DIR
export JOBS_DIR="${BASE_DIR}/jobs"
export RUNNER_STATE_DIR="${BASE_DIR}/state"
export COMPAT_SCRIPT="${BASE_DIR}/deploy/tests/host-native-compat.js"
export COMPAT_NODE_BIN="$TRUSTED_NODE"
export DIAG_LOCK_FILE="${DIAG_FIX}/diag.lock"
export CGROUP_ROOT="${DIAG_FIX}/cg"
export DIAG_RUNTIME_SYSTEMD_DIR="${DIAG_FIX}/run-systemd"
export DIAG_RUNTIME_ROOT="${DIAG_FIX}/run-oj-compat"
export STUB_LOG

run_launcher_capture() {
  : > "$STUB_LOG"
  set +e
  LAST_OUT="$("$@" 2>&1)"
  LAST_RC=$?
  set -e
}

# 1. Fail-closed unit inspection: systemctl list-units failure must abort launcher with exact error
STUB_FAIL_LIST_UNITS=1 run_launcher_capture bash "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh" --broker-mode
[ "$LAST_RC" -ne 0 ] || { echo "FAIL: launcher did not abort on systemctl list-units failure" >&2; exit 1; }
grep -q 'systemctl:list-units' "$STUB_LOG" || { echo "FAIL: systemctl list-units stub not invoked" >&2; exit 1; }
printf '%s\n' "$LAST_OUT" | grep -q 'Failed querying systemd units for conflicting diagnostic units' || {
  echo "FAIL: unexpected error for diag_1: ${LAST_OUT}" >&2; exit 1;
}
echo "PASS diag_1_unit_inspection_failure_fails_closed"

# 2. Broker-specific binary ownership/mode check: 0755 on bin/oj-broker must be rejected with exact error
chmod 0755 "${REL_DIR}/bin/oj-broker"
run_launcher_capture bash "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh" --broker-mode
chmod 0750 "${REL_DIR}/bin/oj-broker"
[ "$LAST_RC" -ne 0 ] || { echo "FAIL: launcher accepted 0755 on bin/oj-broker" >&2; exit 1; }
printf '%s\n' "$LAST_OUT" | grep -q 'Untrusted mode on .*oj-broker: expected 0750, got 755' || {
  echo "FAIL: unexpected error for diag_2: ${LAST_OUT}" >&2; exit 1;
}
echo "PASS diag_2_broker_binary_permissions_enforced"

# 3. False-positive process conflict detection + early broker startup failure cleanup
cat > "${STUB_BIN}/pgrep" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "-af" ]; then
  echo "99999 sudo env COMPAT_SCRIPT=/opt/onlinejudge/deploy/tests/host-native-compat.js bash"
  exit 0
fi
exit 1
EOF
cat > "${STUB_BIN}/ps" <<'EOF'
#!/usr/bin/env bash
echo "sudo"
EOF
chmod +x "${STUB_BIN}/pgrep" "${STUB_BIN}/ps"

STUB_BROKER_START_FAIL=1 run_launcher_capture bash "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh" --broker-mode
[ "$LAST_RC" -ne 0 ] || { echo "FAIL: broker startup failure returned 0" >&2; exit 1; }
if printf '%s\n' "$LAST_OUT" | grep -q "Conflicting host-native-compat.js process"; then
  echo "FAIL: false-positive conflict on sudo env COMPAT_SCRIPT" >&2
  exit 1
fi
grep -q 'systemd-run:' "$STUB_LOG" || {
  echo "FAIL: systemd-run stub was never reached in diag_3" >&2
  printf 'LAST_OUT:\n%s\n' "$LAST_OUT" >&2
  exit 1
}
grep -q -- '--verify-clean-state' "$STUB_LOG" || { echo "FAIL: cleanup verification was not reached after broker start fail" >&2; exit 1; }
printf '%s\n' "$LAST_OUT" | grep -q 'failed to start' || { echo "FAIL: missing start failure message: ${LAST_OUT}" >&2; exit 1; }
echo "PASS diag_3_no_false_positive_and_broker_start_fail_cleanup"

# 4. Failed cleanup after broker startup failure preserves diagnostic state
DIAG_RUNTIME_ROOT="${DIAG_FIX}/run-oj-compat-dirty"
STUB_BROKER_START_FAIL=1 STUB_TOUCH_DIRTY_ON_START_FAIL=1 STUB_DIRTY_VERIFY_FAIL=1 \
  run_launcher_capture bash "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh" --broker-mode
[ "$LAST_RC" -ne 0 ] || { echo "FAIL: dirty cleanup after start failure returned 0" >&2; exit 1; }
printf '%s\n' "$LAST_OUT" | grep -q "preserving ${DIAG_RUNTIME_ROOT}" || {
  echo "FAIL: dirty diagnostic root preservation message missing: ${LAST_OUT}" >&2; exit 1;
}
[ -f "${DIAG_RUNTIME_ROOT}/state/cleanup-failure.json" ] || {
  echo "FAIL: dirty diagnostic state was deleted instead of preserved" >&2; exit 1;
}
rm -rf -- "$DIAG_RUNTIME_ROOT"
echo "PASS diag_4_failed_cleanup_preserves_diagnostic_state"

# 5. Real node host-native-compat.js process MUST trigger explicit conflict error
cat > "${STUB_BIN}/ps" <<'EOF'
#!/usr/bin/env bash
echo "node"
EOF
chmod +x "${STUB_BIN}/ps"
run_launcher_capture bash "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh" --broker-mode
[ "$LAST_RC" -ne 0 ] || { echo "FAIL: real node host-native-compat.js process was not detected as conflict" >&2; exit 1; }
printf '%s\n' "$LAST_OUT" | grep -q 'Conflicting host-native-compat.js process already running' || {
  echo "FAIL: unexpected error for diag_5: ${LAST_OUT}" >&2; exit 1;
}
echo "PASS diag_5_real_node_compat_conflict_detected"
