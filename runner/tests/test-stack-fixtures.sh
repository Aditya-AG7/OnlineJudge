#!/usr/bin/env bash
set -euo pipefail

# Executable fixture tests for Phase 12.2 / 12.2.1 coordinated stack scripts and installer.
# Runs in an isolated temporary directory with stubbed docker, oj-broker, systemctl,
# pgrep, and systemd-notify. Never mutates /opt/onlinejudge or /etc/systemd/system.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REAL_CTL="${REPO_ROOT}/deploy/scripts/oj-stack-ctl.sh"
REAL_INSTALLER="${REPO_ROOT}/deploy/scripts/install-stack.sh"

if [ "$(uname -s)" != "Linux" ] || [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "SKIP: test-stack-fixtures.sh requires Linux root (isolated sandbox)"
  exit 0
fi

REAL_NODE="$(command -v node || true)"
[ -n "$REAL_NODE" ] && [ -x "$REAL_NODE" ] || {
  echo "ERROR: Missing node binary" >&2
  exit 1
}

FIX_ROOT=""
cleanup() {
  local rc=$?
  if [ -n "$FIX_ROOT" ] && [ -d "$FIX_ROOT" ]; then
    rm -rf -- "$FIX_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT

FIX_ROOT="$(mktemp -d /tmp/oj-stack-fix-XXXXXX)"
STUB_BIN="${FIX_ROOT}/stub-bin"
BASE_DIR="${FIX_ROOT}/opt/onlinejudge"
SYS_DIR="${FIX_ROOT}/etc/systemd/system"
CG_ROOT="${FIX_ROOT}/sys/fs/cgroup"
BACKEND_RT="${FIX_ROOT}/run/onlinejudge-backend"
CADDY_RT="${FIX_ROOT}/run/onlinejudge-caddy"
LOG_FILE="${FIX_ROOT}/stub-calls.log"
VALID_DIGEST="ghcr.io/example/backend@sha256:$(printf 'a%.0s' {1..64})"

mkdir -p "$STUB_BIN" "$SYS_DIR" "$CG_ROOT" "$BACKEND_RT" "$CADDY_RT" \
  "${BASE_DIR}/releases/runner-abc123/bin" \
  "${BASE_DIR}/releases/runner-prev" \
  "${BASE_DIR}/jobs" \
  "${BASE_DIR}/state" \
  "${BASE_DIR}/env"

ln -sfn "${BASE_DIR}/releases/runner-abc123" "${BASE_DIR}/current"
ln -sfn "${BASE_DIR}/releases/runner-prev" "${BASE_DIR}/previous"

printf 'BACKEND_IMAGE=%s\nRUNNER_DOCKER_NETWORK=onlinejudge-runner-net\nRUNNER_BRIDGE_SUBNET=172.30.241.0/29\nRUNNER_BRIDGE_GATEWAY=172.30.241.1\n' \
  "$VALID_DIGEST" > "${BASE_DIR}/env/compose.prod.env"
printf 'RUNNER_API_SECRET=fixture-super-secret-do-not-log\n' > "${BASE_DIR}/env/runner.prod.env"
chmod 0600 "${BASE_DIR}/env/compose.prod.env" "${BASE_DIR}/env/runner.prod.env"

# Existing native units to verify preservation
printf '[Unit]\nDescription=Existing Broker\n' > "${SYS_DIR}/onlinejudge-broker.service"
printf '[Unit]\nDescription=Existing Runner\n' > "${SYS_DIR}/onlinejudge-runner.service"
printf '[Slice]\nMemoryMax=448M\n' > "${SYS_DIR}/onlinejudge.slice"

# Stub oj-broker (Fix 1: prints realistic message to stdout on --verify-release)
cat > "${BASE_DIR}/releases/runner-abc123/bin/oj-broker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "oj-broker $*" >> "$STUB_LOG"
if [[ "$*" == *"--verify-release"* ]]; then
  if [ "${STUB_BROKER_VERIFY_RELEASE_FAIL:-0}" = "1" ]; then
    echo "Mock release verification failure" >&2
    exit 1
  fi
  echo "Verified immutable release: runner-abc123 (uid=0, strict)"
  exit 0
fi
if [[ "$*" == *"--verify-clean-state"* ]]; then
  if [ "${STUB_BROKER_DIRTY_STATE:-0}" = "1" ]; then
    echo "Mock dirty state failure" >&2
    exit 1
  fi
  exit 0
fi
exit 0
EOF
chmod 0755 "${BASE_DIR}/releases/runner-abc123/bin/oj-broker"

# Stub docker
cat > "${STUB_BIN}/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >> "$STUB_LOG"
case "${1:-}" in
  info)
    [ "${STUB_DOCKER_READY:-1}" = "1" ] || exit 1
    exit 0
    ;;
  network)
    if [ "${2:-}" = "inspect" ]; then
      [ "${STUB_NET_READY:-1}" = "1" ] || exit 1
      echo "bridge|172.30.241.0/29|172.30.241.1"
      exit 0
    fi
    ;;
  inspect)
    shift
    fmt=""
    target=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --format) fmt="$2"; shift 2 ;;
        *) target="$1"; shift ;;
      esac
    done
    if [ "${STUB_MISSING_CONTAINER:-}" = "$target" ]; then
      exit 1
    fi
    if [ "${STUB_STATE_INSPECT_FAIL:-0}" = "1" ] && [ "$fmt" = '{{.State.Status}}' ]; then
      exit 1
    fi
    case "$fmt" in
      '{{.Id}}')
        if [ "$target" = "onlinejudge-backend-1" ] || [ "$target" = "backend-cid-1111" ]; then
          echo "${STUB_BACKEND_ID:-backend-cid-1111}"
        else
          echo "${STUB_CADDY_ID:-caddy-cid-2222}"
        fi
        ;;
      '{{.State.Status}}')
        if [ "$target" = "onlinejudge-backend-1" ] || [ "$target" = "backend-cid-1111" ]; then
          echo "${STUB_BACKEND_STATUS:-exited}"
        else
          echo "${STUB_CADDY_STATUS:-exited}"
        fi
        ;;
      '{{.HostConfig.RestartPolicy.Name}}')
        if [ "$target" = "onlinejudge-backend-1" ] || [ "$target" = "backend-cid-1111" ]; then
          echo "${STUB_BACKEND_RESTART:-no}"
        else
          echo "${STUB_CADDY_RESTART:-no}"
        fi
        ;;
      '{{.Config.Image}}')
        echo "${STUB_BACKEND_IMAGE:-ghcr.io/example/backend@sha256:$(printf 'a%.0s' {1..64})}"
        ;;
      '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}')
        if [ "$target" = "onlinejudge-backend-1" ] || [ "$target" = "backend-cid-1111" ]; then
          echo "${STUB_BACKEND_HEALTH:-healthy}"
        else
          echo "${STUB_CADDY_HEALTH:-healthy}"
        fi
        ;;
    esac
    exit 0
    ;;
  start)
    exit 0
    ;;
  stop)
    exit 0
    ;;
  wait)
    echo "0"
    exit 0
    ;;
esac
exit 0
EOF

# Stub pgrep, systemctl, systemd-notify, ip
cat > "${STUB_BIN}/ip" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "${STUB_IP_MODE:-inactive_bridge}" in
  inactive_bridge)
    echo "4: br-runner0    inet 172.30.241.1/29 brd 172.30.241.7 scope global br-runner0\\       valid_lft forever preferred_lft forever"
    ;;
  wrong_gw)
    echo "4: br-runner0    inet 172.30.241.2/29 brd 172.30.241.7 scope global br-runner0\\       valid_lft forever preferred_lft forever"
    ;;
  missing)
    echo "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever"
    ;;
esac
EOF

cat > "${STUB_BIN}/pgrep" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF

cat > "${STUB_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$STUB_LOG"
exit 0
EOF

cat > "${STUB_BIN}/systemd-notify" <<'EOF'
#!/usr/bin/env bash
echo "systemd-notify $*" >> "$STUB_LOG"
[ "${STUB_NOTIFY_FAIL:-0}" = "1" ] && exit 1
exit 0
EOF

# Stub stack-check.js wrapper for shell fixture
cat > "${FIX_ROOT}/stub-stack-check.js" <<'EOF'
#!/usr/bin/env node
const cmd = process.argv[2];
if (cmd === 'check-host-ip') {
  process.exit(process.env.STUB_HOST_IP_READY === '0' ? 1 : 0);
}
if (cmd === 'runner-ready') {
  if (process.env.STUB_RUNNER_READY === '0') {
    console.error('[oj-stack-check] ERROR: Mock runner readiness failure');
    process.exit(1);
  }
  process.exit(0);
}
if (cmd === 'backend-health') {
  if (process.env.STUB_BACKEND_HTTP_READY === '0') {
    console.error('[oj-stack-check] ERROR: Mock backend health failure');
    process.exit(1);
  }
  process.exit(0);
}
process.exit(0);
EOF

chmod 0755 "${STUB_BIN}/docker" "${STUB_BIN}/ip" "${STUB_BIN}/pgrep" "${STUB_BIN}/systemctl" "${STUB_BIN}/systemd-notify" "${FIX_ROOT}/stub-stack-check.js"

export PATH="${STUB_BIN}:$PATH"
export STUB_LOG="$LOG_FILE"
export HOST_NODE_BIN="$REAL_NODE"
export STACK_CHECK_JS="${FIX_ROOT}/stub-stack-check.js"
export OJ_BASE_DIR="$BASE_DIR"
export CGROUP_ROOT="$CG_ROOT"
export COMPOSE_ENV_FILE="${BASE_DIR}/env/compose.prod.env"
export RUNNER_ENV_FILE="${BASE_DIR}/env/runner.prod.env"
export OJ_BACKEND_RUNTIME_DIR="$BACKEND_RT"
export OJ_CADDY_RUNTIME_DIR="$CADDY_RT"
export OJ_RELEASE_DEPLOY_LOCK="${FIX_ROOT}/release-deploy.lock"
export OJ_DOCKER_WAIT_ATTEMPTS=2
export OJ_DOCKER_WAIT_INTERVAL_SEC=0
export OJ_BACKEND_READY_ATTEMPTS=2
export OJ_CADDY_READY_ATTEMPTS=2

echo "1. Test install-stack.sh --validate-only, external install, and same-file install (Fix 2)"
"$REAL_INSTALLER" --validate-only --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
"$REAL_INSTALLER" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --skip-daemon-reload

# Copy install-stack.sh into target scripts dir and invoke from within target dir (same-file install)
# Mirror the documented staged source layout, including unit templates.
cp -a "${REPO_ROOT}/deploy/systemd/." "${BASE_DIR}/deploy/systemd/"
cp "$REAL_INSTALLER" "${BASE_DIR}/deploy/scripts/install-stack.sh"
chmod 0750 "${BASE_DIR}/deploy/scripts/install-stack.sh"
"${BASE_DIR}/deploy/scripts/install-stack.sh" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --skip-daemon-reload

[ "$(stat -c '%a' "${BASE_DIR}/deploy/scripts/oj-stack-ctl.sh")" = "750" ]
[ "$(stat -c '%a' "${BASE_DIR}/deploy/scripts/oj-stack-check.js")" = "750" ]
grep -q "Existing Broker" "${SYS_DIR}/onlinejudge-broker.service"
grep -q "Existing Runner" "${SYS_DIR}/onlinejudge-runner.service"
grep -q "MemoryMax=448M" "${SYS_DIR}/onlinejudge.slice"
grep -q "fixture-super-secret-do-not-log" "${BASE_DIR}/env/runner.prod.env"

echo "2. Test preflight happy path with inactive bridge & stdout-emitting --verify-release (Fix 1)"
: > "$LOG_FILE"
STUB_IP_MODE=inactive_bridge "$REAL_CTL" preflight
grep -q -- "--verify-clean-state" "$LOG_FILE"

echo "3. Test dirty broker state, Docker/network timeout, and missing/wrong gateway IP"
if STUB_BROKER_DIRTY_STATE=1 "$REAL_CTL" preflight 2>/dev/null; then
  echo "ERROR: Expected dirty broker state rejection" >&2; exit 1
fi
if STUB_DOCKER_READY=0 "$REAL_CTL" preflight 2>/dev/null; then
  echo "ERROR: Expected Docker readiness timeout" >&2; exit 1
fi
if STUB_NET_READY=0 "$REAL_CTL" preflight 2>/dev/null; then
  echo "ERROR: Expected network readiness timeout" >&2; exit 1
fi
if STUB_IP_MODE=missing "$REAL_CTL" preflight 2>/dev/null; then
  echo "ERROR: Expected missing gateway IP rejection" >&2; exit 1
fi
if STUB_IP_MODE=wrong_gw "$REAL_CTL" preflight 2>/dev/null; then
  echo "ERROR: Expected incorrect gateway IP rejection" >&2; exit 1
fi

echo "4. Test mandatory backend image & state verification (Fix 4)"
if COMPOSE_ENV_FILE="${FIX_ROOT}/missing.env" "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected missing compose env file rejection" >&2; exit 1
fi
printf 'RUNNER_DOCKER_NETWORK=onlinejudge-runner-net\n' > "${FIX_ROOT}/no-img.env"
chmod 0600 "${FIX_ROOT}/no-img.env"
if COMPOSE_ENV_FILE="${FIX_ROOT}/no-img.env" "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected missing BACKEND_IMAGE rejection" >&2; exit 1
fi
printf 'BACKEND_IMAGE=ghcr.io/example/backend:latest\n' > "${FIX_ROOT}/unpinned.env"
chmod 0600 "${FIX_ROOT}/unpinned.env"
if COMPOSE_ENV_FILE="${FIX_ROOT}/unpinned.env" "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected unpinned BACKEND_IMAGE rejection" >&2; exit 1
fi
if STUB_BACKEND_IMAGE="ghcr.io/example/backend@sha256:$(printf 'b%.0s' {1..64})" "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected mismatched BACKEND_IMAGE rejection" >&2; exit 1
fi
if STUB_BACKEND_STATUS=running "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected running backend state rejection" >&2; exit 1
fi
if STUB_CADDY_STATUS=running "$REAL_CTL" caddy-prestart 2>/dev/null; then
  echo "ERROR: Expected running caddy state rejection" >&2; exit 1
fi
if STUB_MISSING_CONTAINER=onlinejudge-backend-1 "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected missing container rejection" >&2; exit 1
fi
if STUB_RUNNER_READY=0 "$REAL_CTL" backend-prestart 2>/dev/null; then
  echo "ERROR: Expected runner readiness failure" >&2; exit 1
fi

echo "5. Test container failure cleanup & ownership semantics (Fix 3)"
# 5a. Prestart rejection leaves already-running container untouched
: > "$LOG_FILE"
rm -f "${BACKEND_RT}/owned-container.id"
STUB_BACKEND_STATUS=running "$REAL_CTL" backend-prestart 2>/dev/null || true
STUB_BACKEND_STATUS=running "$REAL_CTL" backend-cleanup
if grep -q "docker stop" "$LOG_FILE"; then
  echo "ERROR: Prestart rejection must not stop existing container" >&2; exit 1
fi

# 5b. Backend health failure stops managed container
: > "$LOG_FILE"
if STUB_BACKEND_STATUS=running STUB_BACKEND_HTTP_READY=0 "$REAL_CTL" backend-run 2>/dev/null; then
  echo "ERROR: Expected backend-run failure when backend health fails" >&2; exit 1
fi
grep -q "docker stop -t 20 backend-cid-1111" "$LOG_FILE"

# 5c. Caddy health failure stops managed container
: > "$LOG_FILE"
if STUB_CADDY_STATUS=running STUB_CADDY_HEALTH=unhealthy "$REAL_CTL" caddy-run 2>/dev/null; then
  echo "ERROR: Expected caddy-run failure when caddy health fails" >&2; exit 1
fi
grep -q "docker stop -t 15 caddy-cid-2222" "$LOG_FILE"

# 5d. Failed systemd-notify triggers cleanup
: > "$LOG_FILE"
if STUB_BACKEND_STATUS=running STUB_NOTIFY_FAIL=1 "$REAL_CTL" backend-run 2>/dev/null; then
  echo "ERROR: Expected backend-run failure when systemd-notify fails" >&2; exit 1
fi
grep -q "docker stop -t 20 backend-cid-1111" "$LOG_FILE"

# 5e. Cleanup refuses mismatched container identity
: > "$LOG_FILE"
printf 'other-cid-9999\n' > "${BACKEND_RT}/owned-container.id"
if STUB_BACKEND_STATUS=running STUB_BACKEND_ID=backend-cid-1111 "$REAL_CTL" backend-cleanup 2>/dev/null; then
  echo "ERROR: Expected cleanup to refuse mismatched container ID" >&2; exit 1
fi
if grep -q "docker stop" "$LOG_FILE"; then
  echo "ERROR: Cleanup must not stop container with mismatched ID" >&2; exit 1
fi
# Normal shutdown must also refuse an identity mismatch.
if STUB_BACKEND_STATUS=running STUB_BACKEND_ID=backend-cid-1111 "$REAL_CTL" backend-stop 2>/dev/null; then
  echo "ERROR: Expected normal stop to refuse mismatched container ID" >&2; exit 1
fi
if grep -q "docker stop" "$LOG_FILE"; then
  echo "ERROR: Normal stop must not stop container with mismatched ID" >&2; exit 1
fi
rm -f "${BACKEND_RT}/owned-container.id"

# A state-inspection failure must not clear the ownership marker.
printf 'backend-cid-1111\n' > "${BACKEND_RT}/owned-container.id"
if STUB_STATE_INSPECT_FAIL=1 "$REAL_CTL" backend-cleanup 2>/dev/null; then
  echo "ERROR: Expected cleanup to reject unreadable state" >&2; exit 1
fi
[ -f "${BACKEND_RT}/owned-container.id" ]
rm -f "${BACKEND_RT}/owned-container.id"

# 5f. Cleanup is idempotent when executed twice
: > "$LOG_FILE"
printf 'backend-cid-1111\n' > "${BACKEND_RT}/owned-container.id"
STUB_BACKEND_STATUS=running "$REAL_CTL" backend-cleanup
STUB_BACKEND_STATUS=exited "$REAL_CTL" backend-cleanup

echo "6. Test valid backend-run & caddy-run lifecycle"
: > "$LOG_FILE"
STUB_BACKEND_STATUS=running "$REAL_CTL" backend-run
STUB_CADDY_STATUS=running "$REAL_CTL" caddy-run
grep -q "systemd-notify --ready --status=Backend healthy" "$LOG_FILE"
grep -q "systemd-notify --ready --status=Caddy healthy" "$LOG_FILE"

echo "7. SKIP: systemd-analyze verify pending on Azure host (fixture stubs omit ExecStart and docker.service)"
echo "PASS: All stack fixture tests succeeded"
