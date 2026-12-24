#!/usr/bin/env bash
set -euo pipefail

# Executable fixture tests for Phase 12.3 deploy-release.sh and install-stack.sh.
# Uses stateful stubs in an isolated temporary directory and asserts exact failure
# messages, transaction state, and call sequences.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REAL_DEPLOY="${REPO_ROOT}/deploy/scripts/deploy-release.sh"
REAL_INSTALL_STACK="${REPO_ROOT}/deploy/scripts/install-stack.sh"

if [ "$(uname -s)" != "Linux" ] || [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "SKIP: test-deploy-fixtures.sh requires Linux root (isolated sandbox)"
  exit 0
fi

REAL_NODE="$(command -v node || true)"
[ -n "$REAL_NODE" ] && [ -x "$REAL_NODE" ] || { echo "ERROR: Missing node" >&2; exit 1; }

FIX_ROOT=""
cleanup() {
  local rc=$?
  if [ -n "$FIX_ROOT" ] && [ -d "$FIX_ROOT" ]; then
    rm -rf -- "$FIX_ROOT"
  fi
  exit "$rc"
}
trap cleanup EXIT

FIX_ROOT="$(mktemp -d /tmp/oj-deploy-fix-XXXXXX)"
STUB_BIN="${FIX_ROOT}/stub-bin"
STATE_DIR="${FIX_ROOT}/stub-state"
BASE_DIR="${FIX_ROOT}/opt/onlinejudge"
SYS_DIR="${FIX_ROOT}/etc/systemd/system"
TMPF_DEST="${FIX_ROOT}/etc/tmpfiles.d/onlinejudge-broker.conf"
CG_ROOT="${FIX_ROOT}/sys/fs/cgroup"
STAGED_DIR="${FIX_ROOT}/staged"
LOG_FILE="${FIX_ROOT}/deploy-calls.log"
LOCK_FILE="${FIX_ROOT}/deploy.lock"

REV_OLD="$(printf '1%.0s' {1..40})"
REV_NEW="$(printf '2%.0s' {1..40})"
OLD_B="ghcr.io/aditya-ag7/onlinejudge-backend@sha256:$(printf 'a%.0s' {1..64})"
OLD_R="ghcr.io/aditya-ag7/onlinejudge-runner@sha256:$(printf 'b%.0s' {1..64})"
NEW_B="ghcr.io/aditya-ag7/onlinejudge-backend@sha256:$(printf 'c%.0s' {1..64})"
NEW_R="ghcr.io/aditya-ag7/onlinejudge-runner@sha256:$(printf 'd%.0s' {1..64})"

mkdir -p "$STAGED_DIR" "$STUB_BIN" "$STATE_DIR" "$SYS_DIR" "$(dirname "$TMPF_DEST")" "$CG_ROOT" \
  "${SYS_DIR}/onlinejudge-broker.service.d" \
  "${SYS_DIR}/onlinejudge-runner.service.d" \
  "${SYS_DIR}/onlinejudge-caddy.service.d" \
  "${BASE_DIR}/releases/rel-old/bin" \
  "${BASE_DIR}/releases/rel-new/bin" \
  "${BASE_DIR}/jobs" \
  "${BASE_DIR}/state" \
  "${BASE_DIR}/env" \
  "${BASE_DIR}/deploy/scripts" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-broker.service.d" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-runner.service.d" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-caddy.service.d"

# Prepare trusted root-owned staged directory copying real repo deploy templates
cp -r "${REPO_ROOT}/deploy" "${STAGED_DIR}/deploy"
cp "${REPO_ROOT}/docker-compose.prod.yml" "${STAGED_DIR}/docker-compose.prod.yml"
# Point Caddy guard drop-in in fixture to isolated BASE_DIR
cat > "${STAGED_DIR}/deploy/systemd/onlinejudge-caddy.service.d/10-public-activation-guard.conf" <<EOF
[Service]
ExecStartPre=/bin/sh -c 'if [ -e ${BASE_DIR}/deployments/public-activation.blocked ]; then echo "ERROR: Public Caddy startup blocked while unapproved candidate marker exists" >&2; exit 1; fi'
EOF

# Install initial stack and scripts into BASE_DIR
cp "${STAGED_DIR}/docker-compose.prod.yml" "${BASE_DIR}/docker-compose.prod.yml"
cp "${STAGED_DIR}/deploy/docker-compose.verify.yml" "${BASE_DIR}/deploy/docker-compose.verify.yml"
cp "${STAGED_DIR}/deploy/scripts/oj-stack-ctl.sh" "${BASE_DIR}/deploy/scripts/oj-stack-ctl.sh"
cp "${STAGED_DIR}/deploy/scripts/oj-stack-check.js" "${BASE_DIR}/deploy/scripts/oj-stack-check.js"
cp "${STAGED_DIR}/deploy/scripts/install-stack.sh" "${BASE_DIR}/deploy/scripts/install-stack.sh"
cp "${STAGED_DIR}/deploy/scripts/deploy-release.sh" "${BASE_DIR}/deploy/scripts/deploy-release.sh"
printf '#!/usr/bin/env bash\nexit 0\n' > "${BASE_DIR}/deploy/scripts/run-host-native-compat.sh"
printf 'd /run/onlinejudge-broker 0750 oj-broker oj-runner -\n' > "$TMPF_DEST"

for u in onlinejudge-broker.service onlinejudge-runner.service onlinejudge.slice onlinejudge-stack.target onlinejudge-preflight.service onlinejudge-backend.service onlinejudge-caddy.service; do
  cp "${STAGED_DIR}/deploy/systemd/${u}" "${SYS_DIR}/${u}"
done
cp "${STAGED_DIR}/deploy/systemd/onlinejudge-broker.service.d/10-onlinejudge-stack.conf" "${SYS_DIR}/onlinejudge-broker.service.d/10-onlinejudge-stack.conf"
cp "${STAGED_DIR}/deploy/systemd/onlinejudge-runner.service.d/10-onlinejudge-stack.conf" "${SYS_DIR}/onlinejudge-runner.service.d/10-onlinejudge-stack.conf"

# Stub install-runner.sh inside staged & base
cat > "${STAGED_DIR}/deploy/scripts/install-runner.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "install-runner $*" >> "$STUB_LOG"
if [[ "$*" == *"--validate-only"* ]]; then exit 0; fi
if [[ "$*" == *"--rollback"* ]]; then
  grep -q "OnlineJudge Privileged Native Execution Broker" "${SYS_DIR}/onlinejudge-broker.service" || { echo "old unit must be restored before native rollback" >&2; exit 1; }
  ln -sfn "${OJ_BASE_DIR}/releases/rel-old" "${OJ_BASE_DIR}/current"
  exit 0
fi
[ "${STUB_INSTALL_RUNNER_FAIL:-0}" = "1" ] && exit 1
ln -sfn "${OJ_BASE_DIR}/releases/rel-old" "${OJ_BASE_DIR}/previous"
ln -sfn "${OJ_BASE_DIR}/releases/rel-new" "${OJ_BASE_DIR}/current"
printf "[Unit]\nDescription=Candidate broker fixture\n" > "${SYS_DIR}/onlinejudge-broker.service"
exit 0
EOF
cp "${STAGED_DIR}/deploy/scripts/install-runner.sh" "${BASE_DIR}/deploy/scripts/install-runner.sh"

# Baseline files & permissions
ln -sfn "${BASE_DIR}/releases/rel-old" "${BASE_DIR}/current"
printf 'RUNNER_IMAGE=%s\nEXPECTED_BACKEND_IMAGE=%s\n' "$OLD_R" "$OLD_B" > "${BASE_DIR}/releases/rel-old/RELEASE_METADATA"
printf '{"runner_image":"%s"}\n' "$OLD_R" > "${BASE_DIR}/releases/rel-old/manifest.json"
printf 'RUNNER_IMAGE=%s\nEXPECTED_BACKEND_IMAGE=%s\nRUNNER_SOURCE_REVISION=%s\n' "$NEW_R" "$NEW_B" "$REV_NEW" > "${BASE_DIR}/releases/rel-new/RELEASE_METADATA"
printf '{"runner_image":"%s"}\n' "$NEW_R" > "${BASE_DIR}/releases/rel-new/manifest.json"

printf 'BACKEND_IMAGE=%s\nRUNNER_IMAGE=%s\nCUSTOM_KEEP=yes\n' "$OLD_B" "$OLD_R" > "${BASE_DIR}/env/compose.prod.env"
printf 'MONGO_URI=mongodb://secret\nRUNNER_API_SECRET=sec123\n' > "${BASE_DIR}/env/backend.prod.env"
printf 'RUNNER_API_SECRET=sec123\n' > "${BASE_DIR}/env/runner.prod.env"

chown -R root:root "$STAGED_DIR" "$BASE_DIR" "$SYS_DIR" "$TMPF_DEST"
chmod -R go-w "$STAGED_DIR" "$BASE_DIR" "$SYS_DIR" "$TMPF_DEST"
chmod 0600 "${BASE_DIR}/env/"*.prod.env
chmod 0750 "${BASE_DIR}/deploy/scripts/"*.sh "${STAGED_DIR}/deploy/scripts/"*.sh

# Stub oj-broker
cat > "${BASE_DIR}/releases/rel-old/bin/oj-broker" <<'EOF'
#!/usr/bin/env bash
echo "oj-broker $*" >> "$STUB_LOG"
[[ "$*" == *--verify-clean-state* ]] && [ "${STUB_DIRTY_BROKER:-0}" = "1" ] && exit 1
exit 0
EOF
cp "${BASE_DIR}/releases/rel-old/bin/oj-broker" "${BASE_DIR}/releases/rel-new/bin/oj-broker"
chmod 0755 "${BASE_DIR}/releases/rel-old/bin/oj-broker" "${BASE_DIR}/releases/rel-new/bin/oj-broker"

# Stub oj-stack-check.js
cat > "${BASE_DIR}/deploy/scripts/oj-stack-check.js" <<'EOF'
#!/usr/bin/env node
if (process.env.STUB_HEALTH_FAIL === '1') process.exit(1);
process.exit(0);
EOF
cp "${BASE_DIR}/deploy/scripts/oj-stack-check.js" "${STAGED_DIR}/deploy/scripts/oj-stack-check.js"
chmod 0750 "${BASE_DIR}/deploy/scripts/oj-stack-check.js" "${STAGED_DIR}/deploy/scripts/oj-stack-check.js"

# Initialize stateful stub files
reset_stub_state() {
  printf '%s' "$OLD_B" > "${STATE_DIR}/backend_image"
  printf 'running' > "${STATE_DIR}/backend_status"
  printf 'running' > "${STATE_DIR}/caddy_status"
  printf 'enabled' > "${STATE_DIR}/stack_enabled"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-stack.target"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-preflight.service"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-broker.service"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-runner.service"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-backend.service"
  printf 'active' > "${STATE_DIR}/unit_onlinejudge-caddy.service"
}
reset_stub_state

# Stateful docker stub
cat > "${STUB_BIN}/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "docker $*" >> "$STUB_LOG"
case "${1:-}" in
  pull)
    [ "${STUB_PULL_FAIL:-0}" = "1" ] && exit 1
    exit 0
    ;;
  image)
    shift 2
    img="$1"; shift
    fmt="${2:-}"
    case "$fmt" in
      '{{.Os}}/{{.Architecture}}') echo "linux/amd64" ;;
      *'org.opencontainers.image.revision'*) echo "${STUB_IMG_REV:-$REV_NEW}" ;;
      '{{.Size}}') echo "${STUB_IMG_SIZE_BYTES:-104857600}" ;;
    esac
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
    case "$fmt" in
      '{{.Config.Image}}') cat "${STATE_DIR}/backend_image" ;;
      '{{.HostConfig.RestartPolicy.Name}}') echo "no" ;;
      '{{.State.Status}}')
        if [ "$target" = "onlinejudge-backend-1" ]; then
          cat "${STATE_DIR}/backend_status"
        else
          cat "${STATE_DIR}/caddy_status"
        fi
        ;;
      '') echo "{\"Id\":\"${target}\",\"Config\":{\"Image\":\"$(cat "${STATE_DIR}/backend_image")\"}}" ;;
    esac
    ;;
  compose)
    shift
    env_f=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --env-file) env_f="$2"; shift 2 ;;
        -f) shift 2 ;;
        config)
          img="$(awk -F= '/^BACKEND_IMAGE=/{print substr($0,index($0,"=")+1)}' "$env_f")"
          printf '{"services":{"backend":{"image":"%s","restart":"no","ports":[{"host_ip":"%s","target":5000,"published":"5000","protocol":"tcp"}]}}}\n' "$img" "${STUB_BACKEND_HOST_IP:-127.0.0.1}"
          exit 0
          ;;
        up)
          img="$(awk -F= '/^BACKEND_IMAGE=/{print substr($0,index($0,"=")+1)}' "$env_f")"
          if [ "${STUB_COMPOSE_UP_FAIL:-0}" = "1" ] && [ "$img" = "$NEW_B" ]; then exit 1; fi
          printf '%s' "$img" > "${STATE_DIR}/backend_image"
          exit 0
          ;;
        *) shift ;;
      esac
    done
    ;;
esac
EOF

cat > "${STUB_BIN}/df" <<'EOF'
#!/usr/bin/env bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/sda1 20000000 5000000 ${STUB_AVAIL_KB:-15000000} 25% /"
EOF

cat > "${STUB_BIN}/du" <<'EOF'
#!/usr/bin/env bash
echo "${STUB_CURRENT_KB:-100000} ${1:-/opt/onlinejudge/current}"
EOF

cat > "${STUB_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "systemctl $*" >> "$STUB_LOG"
cmd="${1:-}"
shift || true
case "$cmd" in
  daemon-reload) exit 0 ;;
  is-enabled)
    [ "$(cat "${STATE_DIR}/stack_enabled")" = "enabled" ] && { echo "enabled"; exit 0; }
    echo "disabled"; exit 1
    ;;
  enable)
    printf 'enabled' > "${STATE_DIR}/stack_enabled"
    exit 0
    ;;
  disable)
    printf 'disabled' > "${STATE_DIR}/stack_enabled"
    exit 0
    ;;
  is-active)
    unit="${@: -1}"
    [ "$(cat "${STATE_DIR}/unit_${unit}" 2>/dev/null || echo inactive)" = "active" ]
    ;;
  show)
    if [[ "$*" == *LoadState* ]]; then echo loaded; exit 0; fi
    unit="${@: -1}"
    cat "${STATE_DIR}/unit_${unit}" 2>/dev/null || echo "inactive"
    ;;
  start)
    for u in "$@"; do
      if [ "$u" = "onlinejudge-stack.target" ] || [ "$u" = "onlinejudge-caddy.service" ]; then
        if [ -f "${SYS_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf" ]; then
          guard_cmd="$(awk -F= '/^ExecStartPre=/{print substr($0,index($0,"=")+1)}' "${SYS_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf")"
          eval "$guard_cmd" || exit 1
        fi
      fi
      cur_img="$(cat "${STATE_DIR}/backend_image")"
      if [ "${STUB_FAIL_CANDIDATE_START:-0}" = "1" ] && [ "$cur_img" = "$NEW_B" ]; then
        exit 1
      fi
      if [ "$u" = "onlinejudge-stack.target" ]; then
        for s in onlinejudge-stack.target onlinejudge-preflight.service onlinejudge-broker.service onlinejudge-runner.service onlinejudge-backend.service onlinejudge-caddy.service; do
          printf 'active' > "${STATE_DIR}/unit_${s}"
        done
        printf 'running' > "${STATE_DIR}/backend_status"
        printf 'running' > "${STATE_DIR}/caddy_status"
      elif [ "$u" = "onlinejudge-backend.service" ]; then
        for s in onlinejudge-preflight.service onlinejudge-broker.service onlinejudge-runner.service onlinejudge-backend.service; do
          printf 'active' > "${STATE_DIR}/unit_${s}"
        done
        printf 'running' > "${STATE_DIR}/backend_status"
      else
        printf 'active' > "${STATE_DIR}/unit_${u}"
      fi
    done
    exit 0
    ;;
  stop)
    for u in "$@"; do
      if [ "$u" = "onlinejudge-stack.target" ]; then
        for s in onlinejudge-stack.target onlinejudge-preflight.service onlinejudge-broker.service onlinejudge-runner.service onlinejudge-backend.service onlinejudge-caddy.service; do
          printf 'inactive' > "${STATE_DIR}/unit_${s}"
        done
        printf 'exited' > "${STATE_DIR}/backend_status"
        printf 'exited' > "${STATE_DIR}/caddy_status"
      else
        printf 'inactive' > "${STATE_DIR}/unit_${u}"
        [ "$u" = "onlinejudge-backend.service" ] && printf 'exited' > "${STATE_DIR}/backend_status"
        [ "$u" = "onlinejudge-caddy.service" ] && printf 'exited' > "${STATE_DIR}/caddy_status"
      fi
    done
    exit 0
    ;;
esac
EOF

cat > "${STUB_BIN}/pgrep" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF

chmod 0755 "${STUB_BIN}/docker" "${STUB_BIN}/df" "${STUB_BIN}/du" "${STUB_BIN}/systemctl" "${STUB_BIN}/pgrep"

export PATH="${STUB_BIN}:$PATH"
export STUB_LOG="$LOG_FILE"
export STATE_DIR SYS_DIR REV_NEW NEW_B
export HOST_NODE_BIN="$REAL_NODE"
export OJ_BASE_DIR="$BASE_DIR"
export SYSTEMD_DIR="$SYS_DIR"
export TMPFILES_DEST="$TMPF_DEST"
export CGROUP_ROOT="$CG_ROOT"
export OJ_RELEASE_DEPLOY_LOCK="$LOCK_FILE"

assert_fails_with() {
  local expected_msg="$1"
  shift
  local out_file="${FIX_ROOT}/cmd.out"
  if "$@" >"$out_file" 2>&1; then
    echo "ERROR: Expected command to fail (expected pattern: $expected_msg): $*" >&2
    cat "$out_file" >&2
    exit 1
  fi
  if ! grep -qF "$expected_msg" "$out_file"; then
    echo "ERROR: Failure did not match expected pattern '$expected_msg'" >&2
    cat "$out_file" >&2
    exit 1
  fi
}

echo "1-3. Valid digest references, mutable/wrong-repo rejection, provenance mismatch"
"$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --validate-only
assert_fails_with "immutable SHA-256 digest" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "ghcr.io/aditya-ag7/onlinejudge-backend:latest" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --validate-only
assert_fails_with "Invalid --backend-image" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "ghcr.io/other/onlinejudge-backend@sha256:$(printf 'c%.0s' {1..64})" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --validate-only
assert_fails_with "Image provenance mismatch" env STUB_IMG_REV="$REV_OLD" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"

echo "4-6. Pull failure, lock contention, insufficient disk space before and after pulls"
: > "$LOG_FILE"
assert_fails_with "Pulling candidate image" env STUB_PULL_FAIL=1 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
if grep -q "systemctl stop" "$LOG_FILE"; then echo "ERROR: Pull failure stopped stack" >&2; exit 1; fi

(
  flock -x 8
  assert_fails_with "Another release deployment is currently in progress" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
) 8>"$LOCK_FILE"

assert_fails_with "Insufficient disk space before image pulls" env STUB_AVAIL_KB=500000 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
assert_fails_with "Insufficient disk space after image pulls" env STUB_AVAIL_KB=1700000 STUB_IMG_SIZE_BYTES=1073741824 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"

echo "7. Dirty broker state refusal before candidate install"
assert_fails_with "OPERATOR INTERVENTION REQUIRED" env STUB_DIRTY_BROKER=1 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
[ -f "${BASE_DIR}/deployments/public-activation.blocked" ]
rm -f "${BASE_DIR}/deployments/public-activation.blocked" "${BASE_DIR}/deployments/active-transaction.json"
reset_stub_state

echo "8-12, 20. verify-private, public guard + simulated reboot, loopback compose, evidence validation, second tx rejected, activate-public"
"$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
[ -f "${BASE_DIR}/deployments/public-activation.blocked" ]
[ "$(cat "${STATE_DIR}/stack_enabled")" = "disabled" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-caddy.service")" = "inactive" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-backend.service")" = "active" ]
grep -q -- "-f ${BASE_DIR}/deploy/docker-compose.verify.yml" "$LOG_FILE"

# Public startup blocked & simulated reboot keeps Caddy blocked while backend can start privately
assert_fails_with "Public Caddy startup blocked" systemctl start onlinejudge-stack.target
systemctl stop onlinejudge-backend.service
systemctl start onlinejudge-backend.service

# Second transaction rejected while pending
assert_fails_with "Unfinished deployment transaction detected" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"

# Missing/mismatched evidence rejected
EV_FILE="${FIX_ROOT}/evidence.json"
assert_fails_with "Missing candidate verification evidence" "$REAL_DEPLOY" --operation activate-public --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --evidence-file "$EV_FILE" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --approve-public
cat > "$EV_FILE" <<EOF
{"source_revision":"$REV_NEW","backend_image":"$NEW_B","runner_image":"$NEW_R","runtime_compat_verified":true,"runtime_compat_ref":"run-1","security_verified":false,"security_ref":"","backend_execution_verified":true,"backend_execution_ref":"e2e-1"}
EOF
chown root:root "$EV_FILE"; chmod 0600 "$EV_FILE"
assert_fails_with "Candidate verification evidence check failed" "$REAL_DEPLOY" --operation activate-public --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --evidence-file "$EV_FILE" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --approve-public

# Valid evidence -> activate-public succeeds
cat > "$EV_FILE" <<EOF
{"source_revision":"$REV_NEW","backend_image":"$NEW_B","runner_image":"$NEW_R","runtime_compat_verified":true,"runtime_compat_ref":"compat-ok","security_verified":true,"security_ref":"sec-ok","backend_execution_verified":true,"backend_execution_ref":"e2e-ok"}
EOF
chown root:root "$EV_FILE"; chmod 0600 "$EV_FILE"
cp "${BASE_DIR}/env/backend.prod.env" "${FIX_ROOT}/backend.env.saved"
printf 'DRIFT=yes\n' >> "${BASE_DIR}/env/backend.prod.env"
assert_fails_with "Candidate configuration checksum drift" "$REAL_DEPLOY" --operation activate-public --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --evidence-file "$EV_FILE" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --approve-public
cp "${FIX_ROOT}/backend.env.saved" "${BASE_DIR}/env/backend.prod.env"
"$REAL_DEPLOY" --operation activate-public --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --evidence-file "$EV_FILE" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --approve-public
[ ! -e "${BASE_DIR}/deployments/public-activation.blocked" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-caddy.service")" = "active" ]
[ "$(cat "${STATE_DIR}/stack_enabled")" = "enabled" ]

echo "13-16, 19. Failure rollbacks (native installer, backend recreation, candidate startup, config restoration)"
# Reset baseline to rel-old / OLD_B
cp "${STAGED_DIR}/deploy/systemd/onlinejudge-broker.service" "${SYS_DIR}/onlinejudge-broker.service"
ln -sfn "${BASE_DIR}/releases/rel-old" "${BASE_DIR}/current"
printf 'BACKEND_IMAGE=%s\nRUNNER_IMAGE=%s\nCUSTOM_KEEP=yes\n' "$OLD_B" "$OLD_R" > "${BASE_DIR}/env/compose.prod.env"
chmod 0600 "${BASE_DIR}/env/compose.prod.env"
reset_stub_state

assert_fails_with "Transaction failed at step 'install_runner'" env STUB_INSTALL_RUNNER_FAIL=1 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
[ "$(readlink -f "${BASE_DIR}/current")" = "${BASE_DIR}/releases/rel-old" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-caddy.service")" = "active" ]

# Management installer failure triggers rollback
cp "${STAGED_DIR}/deploy/scripts/install-stack.sh" "${FIX_ROOT}/install-stack.real.sh"
printf '#!/usr/bin/env bash\n[[ "$*" == *--validate-only* ]] && exit 0\nexit 1\n' > "${STAGED_DIR}/deploy/scripts/install-stack.sh"
chmod 0750 "${STAGED_DIR}/deploy/scripts/install-stack.sh"
assert_fails_with "Transaction failed at step 'install_stack'" "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
cp "${FIX_ROOT}/install-stack.real.sh" "${STAGED_DIR}/deploy/scripts/install-stack.sh"
chmod 0750 "${STAGED_DIR}/deploy/scripts/install-stack.sh"
[ "$(readlink -f "${BASE_DIR}/current")" = "${BASE_DIR}/releases/rel-old" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-caddy.service")" = "active" ]

assert_fails_with "Transaction failed at step 'recreate_backend'" env STUB_COMPOSE_UP_FAIL=1 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
[ "$(readlink -f "${BASE_DIR}/current")" = "${BASE_DIR}/releases/rel-old" ]
[ "$(cat "${STATE_DIR}/backend_image")" = "$OLD_B" ]
grep -q "BACKEND_IMAGE=${OLD_B}" "${BASE_DIR}/env/compose.prod.env"
grep -q "CUSTOM_KEEP=yes" "${BASE_DIR}/env/compose.prod.env"

assert_fails_with "Transaction failed at step 'private_start'" env STUB_FAIL_CANDIDATE_START=1 "$REAL_DEPLOY" --operation verify-private --source-revision "$REV_NEW" --backend-image "$NEW_B" --runner-image "$NEW_R" --staged-dir "$STAGED_DIR" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
[ "$(readlink -f "${BASE_DIR}/current")" = "${BASE_DIR}/releases/rel-old" ]
[ "$(cat "${STATE_DIR}/backend_image")" = "$OLD_B" ]
[ "$(cat "${STATE_DIR}/unit_onlinejudge-caddy.service")" = "active" ]

echo "17-18. Previous symlink mismatch & dirty state block rollback"
ln -sfn "${BASE_DIR}/releases/rel-new" "${BASE_DIR}/current"
ln -sfn "${BASE_DIR}/releases/rel-new" "${BASE_DIR}/previous"
: > "$LOG_FILE"
assert_fails_with "previous symlink" "$REAL_DEPLOY" --operation rollback --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"
if grep -q "install-runner --rollback" "$LOG_FILE"; then echo "ERROR: --rollback called on mismatched previous" >&2; exit 1; fi
[ -f "${BASE_DIR}/deployments/public-activation.blocked" ]
[ "$(cat "${STATE_DIR}/stack_enabled")" = "disabled" ]
assert_fails_with "OPERATOR INTERVENTION REQUIRED" env STUB_DIRTY_BROKER=1 "$REAL_DEPLOY" --operation rollback --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR"

rm -f "${BASE_DIR}/deployments/public-activation.blocked" "${BASE_DIR}/deployments/active-transaction.json"
echo "21-22. install-stack.sh installs deploy-release.sh, verify compose, guard, and respects --validate-only"
"$REAL_INSTALL_STACK" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --skip-daemon-reload --validate-only
"$REAL_INSTALL_STACK" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --skip-daemon-reload
[ "$(stat -c '%a' "${BASE_DIR}/deploy/scripts/deploy-release.sh")" = "750" ]
[ -f "${SYS_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf" ]
(
  flock -x 8
  assert_fails_with "Active release deployment holds" "$REAL_INSTALL_STACK" --base-dir "$BASE_DIR" --systemd-dir "$SYS_DIR" --skip-daemon-reload
) 8>"$LOCK_FILE"

echo "PASS: All Phase 12.3 deploy fixture tests succeeded"
