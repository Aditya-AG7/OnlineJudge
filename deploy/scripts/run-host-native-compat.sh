#!/usr/bin/env bash
set -euo pipefail

# Runs the 9-program host-native compatibility integration test inside an ephemeral
# transient systemd service matching onlinejudge-runner.service's identity,
# cgroup delegation, capabilities, and hardening without starting the production runner.
#
# CRITICAL OPERATOR RULE:
# Starting or restarting onlinejudge-runner.service is PROHIBITED while this
# diagnostic is running. The launcher requires an inactive/clean production service
# and holds an exclusive /run/lock diagnostic lock until post-execution cleanup
# verification completes.

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
RUNNER_SERVICE="${RUNNER_SERVICE:-onlinejudge-runner.service}"
COMPAT_SCRIPT="${COMPAT_SCRIPT:-${BASE_DIR}/deploy/tests/host-native-compat.js}"
JOBS_DIR="${JOBS_DIR:-${BASE_DIR}/jobs}"
STATE_DIR="${RUNNER_STATE_DIR:-${BASE_DIR}/state}"
STATE_FILE="${STATE_DIR}/cleanup-failure.json"
LOCK_FILE="${DIAG_LOCK_FILE:-/run/lock/onlinejudge-host-compat.lock}"
RUNNER_USER="oj-runner"
CGROUP_ROOT="/sys/fs/cgroup"

UNIT_NAME="oj-compat-$(date -u +%Y%m%dT%H%M%SZ)-$$"
SERVICE_SUBTREE="/system.slice/${UNIT_NAME}.service"
LOCK_ACQUIRED=0

die() {
  printf '[run-host-native-compat] ERROR: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf '[run-host-native-compat] WARN: %s\n' "$*" >&2
}

assert_root_owned_not_runner_writable() {
  local target="$1"
  local kind="${2:-any}"
  local allow_symlink="${3:-0}"

  [ -e "$target" ] || die "Missing required trusted path: ${target}"
  if [ "$allow_symlink" -eq 0 ] && [ -L "$target" ]; then
    die "Trusted path must not be a symbolic link: ${target}"
  fi
  if [ "$kind" = "dir" ] && [ ! -d "$target" ]; then
    die "Expected directory at trusted path: ${target}"
  elif [ "$kind" = "file" ] && [ ! -f "$target" ]; then
    die "Expected regular file at trusted path: ${target}"
  elif [ "$kind" = "exec" ] && [ ! -x "$target" ]; then
    die "Expected executable at trusted path: ${target}"
  fi

  local stat_path="$target"
  if [ -L "$target" ] && [ "$allow_symlink" -eq 1 ]; then
    local link_uid
    link_uid="$(stat -c '%u' "$target")" || die "Unable to stat symlink ${target}"
    [ "$link_uid" = "0" ] || die "Symlink ${target} must be owned by root (uid=${link_uid})"
    stat_path="$(readlink -f "$target")" || die "Unable to resolve symlink ${target}"
    [ -e "$stat_path" ] || die "Broken symlink target for ${target}"
  fi

  local uid gid perm
  uid="$(stat -c '%u' "$stat_path")" || die "Unable to stat uid for ${stat_path}"
  gid="$(stat -c '%g' "$stat_path")" || die "Unable to stat gid for ${stat_path}"
  perm="$(stat -c '%a' "$stat_path")" || die "Unable to stat mode for ${stat_path}"

  local runner_gid

  runner_gid="$(id -g "$RUNNER_USER")" \
    || die "Unable to resolve ${RUNNER_USER} group"

  [ "$uid" = "0" ] \
    || die "Untrusted ownership on ${stat_path}: expected uid 0, got ${uid}"

  if [ "$gid" != "0" ] && [ "$gid" != "$runner_gid" ]; then
    die "Untrusted group on ${stat_path}: expected root or ${RUNNER_USER}, got gid ${gid}"
  fi

  if (( (8#${perm} & 022) != 0 )); then
    die "Unsafe write permissions (${perm}) on ${stat_path}; must not be group/world writable (or writable by ${RUNNER_USER})"
  fi
}

check_production_service_inactive() {
  local load_state active_state sub_state

  load_state="$(systemctl show -p LoadState --value "$RUNNER_SERVICE")" \
    || die "Unable to determine production runner LoadState"

  active_state="$(systemctl show -p ActiveState --value "$RUNNER_SERVICE")" \
    || die "Unable to determine production runner ActiveState"

  sub_state="$(systemctl show -p SubState --value "$RUNNER_SERVICE")" \
    || die "Unable to determine production runner SubState"

  [ "$load_state" = "loaded" ] \
    || die "Unexpected production runner LoadState: ${load_state}"

  [ "$active_state" = "inactive" ] \
    || die "Production runner must be inactive: ${active_state}/${sub_state}"

  [ "$sub_state" = "dead" ] \
    || die "Unexpected production runner SubState: ${sub_state}"
}

check_no_conflicting_diagnostics() {
  local unit_lines
  unit_lines="$(systemctl list-units --all --no-legend --plain 'oj-*' 2>/dev/null || true)"
  if [ -n "$unit_lines" ]; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      local u_name u_load u_active u_sub
      read -r u_name u_load u_active u_sub _ <<< "$line"
      case "$u_name" in
        oj-compat-*.service|oj-priv-verify-*.service)
          if [ "$u_active" != "inactive" ] || [ "$u_sub" = "failed" ]; then
            die "Conflicting diagnostic unit already present: ${u_name} (${u_active}/${u_sub})"
          fi
          ;;
      esac
    done <<< "$unit_lines"
  fi

  local running_diag
  running_diag="$(pgrep -af 'host-native-compat\.js' 2>/dev/null | awk -v self="$$" '$1 != self {print}' || true)"
  if [ -n "$running_diag" ]; then
    die "Conflicting host-native-compat.js process already running: ${running_diag}"
  fi
}

check_clean_preconditions() {
  if [ -L "$STATE_DIR" ]; then
    die "Refusing diagnostic: state directory is an unexpected symlink (${STATE_DIR})"
  fi
  if [ -e "$STATE_FILE" ] || [ -L "$STATE_FILE" ]; then
    die "Refusing diagnostic: unresolved persistent cleanup-failure state exists at ${STATE_FILE}. Follow 8-step recovery procedure; do not clear automatically."
  fi

  if [ -L "$JOBS_DIR" ] || [ ! -d "$JOBS_DIR" ]; then
    die "Invalid JOBS_DIR (${JOBS_DIR}): must exist as a non-symlink directory"
  fi
  local leftover_ws
  leftover_ws="$(find "$JOBS_DIR" -mindepth 1 -maxdepth 1 -print -quit)" \
    || die "Unable to inspect job workspace directory"
  if [ -n "$leftover_ws" ]; then
    die "Refusing diagnostic: non-empty job workspace directory at ${JOBS_DIR} (found: ${leftover_ws})"
  fi

  if pgrep -x nsjail >/dev/null 2>&1; then
    die "Refusing diagnostic: residual nsjail process detected"
  fi

  local service_jobs_cg="${CGROUP_ROOT}/system.slice/${RUNNER_SERVICE}/oj-jobs"
  if [ -d "$service_jobs_cg" ]; then
    local leftover_cg
    leftover_cg="$(find "$service_jobs_cg" -mindepth 1 -maxdepth 1 -type d -print -quit)" \
      || die "Unable to inspect production job cgroups"
    if [ -n "$leftover_cg" ]; then
      die "Refusing diagnostic: residual job cgroup found under ${service_jobs_cg} (${leftover_cg})"
    fi
  fi

  local leftover_diag_cg
  leftover_diag_cg="$(find "${CGROUP_ROOT}/system.slice" -maxdepth 1 -type d \
    \( -name 'oj-compat-*.service' -o -name 'oj-priv-verify-*.service' \) \
    -print -quit)" \
    || die "Unable to inspect residual diagnostic cgroups"
  if [ -n "$leftover_diag_cg" ]; then
    die "Refusing diagnostic: residual diagnostic service cgroup exists (${leftover_diag_cg})"
  fi
}

verify_trusted_paths() {
  local self_path
  self_path="$(readlink -f "${BASH_SOURCE[0]}")" || die "Unable to resolve launcher script path"

  assert_root_owned_not_runner_writable "$BASE_DIR" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/releases" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/current" dir 1
  local resolved_current
  resolved_current="$(readlink -f "${BASE_DIR}/current")" || die "Unable to resolve ${BASE_DIR}/current"
  assert_root_owned_not_runner_writable "$resolved_current" dir 0
  assert_root_owned_not_runner_writable "${resolved_current}/runner" dir 0
  assert_root_owned_not_runner_writable "${resolved_current}/runner/src" dir 0
  assert_root_owned_not_runner_writable "${resolved_current}/bin" dir 0
  assert_root_owned_not_runner_writable "${resolved_current}/bin/nsjail" exec 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy/scripts" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy/tests" dir 0
  assert_root_owned_not_runner_writable "$self_path" file 0
  assert_root_owned_not_runner_writable "$COMPAT_SCRIPT" file 0
  assert_root_owned_not_runner_writable "/usr/bin/node" exec 0
}

verify_post_execution_cleanup() {
  local fail=0

  if pgrep -x nsjail >/dev/null 2>&1; then
    warn "Residual nsjail process detected after diagnostic execution"
    fail=1
  fi
  local running_diag
  running_diag="$(pgrep -af 'host-native-compat\.js' 2>/dev/null | awk -v self="$$" '$1 != self {print}' || true)"
  if [ -n "$running_diag" ]; then
    warn "Residual host-native-compat.js process detected after diagnostic execution: ${running_diag}"
    fail=1
  fi

  local post_ws
  if ! post_ws="$(find "$JOBS_DIR" -mindepth 1 -maxdepth 1 -print -quit)"; then
    warn "Unable to inspect job workspace directory after diagnostic execution"
    fail=1
  elif [ -n "$post_ws" ]; then
    warn "Residual workspace remains in ${JOBS_DIR} after diagnostic execution: ${post_ws}"
    fail=1
  fi

  local unit_cg="${CGROUP_ROOT}${SERVICE_SUBTREE}"

  if [ -d "$unit_cg" ]; then
    local rem_job_cgs

    if ! rem_job_cgs="$(find "$unit_cg" -mindepth 1 -maxdepth 3 -type d -print -quit)"; then
      warn "Unable to inspect diagnostic cgroup hierarchy at ${unit_cg}"
      fail=1
    elif [ -n "$rem_job_cgs" ]; then
      warn "Residual diagnostic cgroup hierarchy remains at ${unit_cg}: ${rem_job_cgs}"
      fail=1
    fi
  fi

  local service_jobs_cg="${CGROUP_ROOT}/system.slice/${RUNNER_SERVICE}/oj-jobs"

  if [ -d "$service_jobs_cg" ]; then
    local rem_service_cg

    if ! rem_service_cg="$(find "$service_jobs_cg" -mindepth 1 -maxdepth 1 -type d -print -quit)"; then
      warn "Unable to inspect production job cgroups after diagnostic execution"
      fail=1
    elif [ -n "$rem_service_cg" ]; then
      warn "Residual job cgroup found under ${service_jobs_cg}: ${rem_service_cg}"
      fail=1
    fi
  fi

  if [ -e "$STATE_FILE" ] || [ -L "$STATE_FILE" ]; then
    warn "Persistent cleanup-failure state file observed at ${STATE_FILE}"
    fail=1
  fi

  return "$fail"
}

cleanup_unit() {
  if systemctl is-active --quiet "${UNIT_NAME}.service" 2>/dev/null; then
    systemctl stop "${UNIT_NAME}.service" >/dev/null 2>&1 || true
  fi
  if [ "$LOCK_ACQUIRED" -eq 1 ]; then
    flock -u 9 >/dev/null 2>&1 || true
    exec 9>&- || true
    LOCK_ACQUIRED=0
  fi
}
trap cleanup_unit EXIT

[ "$(uname -s)" = "Linux" ] || die "UNSUPPORTED_ENVIRONMENT: Linux host required"
[ "${EUID:-$(id -u)}" -eq 0 ] || die "Must run as root to launch transient systemd verification unit"
id -u "$RUNNER_USER" >/dev/null 2>&1 || die "Missing ${RUNNER_USER} service user"
for cmd in systemctl systemd-run flock stat readlink find pgrep id; do
  command -v "$cmd" >/dev/null 2>&1 || die "Missing required system utility: ${cmd}"
done

mkdir -p /run/lock
exec 9>"$LOCK_FILE"
flock -n 9 || die "Another OnlineJudge diagnostic lock is active (${LOCK_FILE}); refusing concurrent run"
LOCK_ACQUIRED=1

check_production_service_inactive
check_no_conflicting_diagnostics
verify_trusted_paths
check_clean_preconditions

printf '[run-host-native-compat] Launching transient unit %s (production runner must remain stopped)...\n' "${UNIT_NAME}.service"
set +e
systemd-run --wait --pipe --collect \
  -u "${UNIT_NAME}.service" \
  -p User="$RUNNER_USER" \
  -p Group="$RUNNER_USER" \
  -p Delegate="cpu memory pids" \
  -p CPUAccounting=yes \
  -p CPUQuota=125% \
  -p CPUQuotaPeriodSec=100ms \
  -p MemoryAccounting=yes \
  -p MemoryHigh=384M \
  -p MemoryMax=448M \
  -p MemorySwapMax=0 \
  -p TasksAccounting=yes \
  -p TasksMax=128 \
  -p OOMPolicy=continue \
  -p RuntimeMaxSec=240s \
  -p TimeoutStopSec=30s \
  -p KillMode=mixed \
  -p WorkingDirectory="${BASE_DIR}/current/runner" \
  -p Environment="NODE_ENV=production" \
  -p Environment="CGROUP_PROFILE=ec2" \
  -p Environment="RUNNER_RESOURCE_PROFILE=azure-small" \
  -p Environment="RUNNER_MAX_CONCURRENT_JOBS=1" \
  -p Environment="EC2_CGROUP_SERVICE_PATH=${SERVICE_SUBTREE}" \
  -p Environment="ONLINEJUDGE_BASE_DIR=${BASE_DIR}/current" \
  -p Environment="NSJAIL_BIN=${BASE_DIR}/current/bin/nsjail" \
  -p Environment="JOBS_DIR=${JOBS_DIR}" \
  -p Environment="RUNNER_SRC_DIR=${BASE_DIR}/current/runner/src" \
  -p NoNewPrivileges=yes \
  -p RestrictSUIDSGID=yes \
  -p ProtectSystem=strict \
  -p ProtectHome=yes \
  -p PrivateTmp=yes \
  -p ProtectKernelTunables=yes \
  -p ProtectKernelModules=yes \
  -p ProtectKernelLogs=yes \
  -p ProtectControlGroups=no \
  -p LockPersonality=yes \
  -p RestrictRealtime=yes \
  -p ReadOnlyPaths="${BASE_DIR}/releases ${BASE_DIR}/current ${BASE_DIR}/deploy" \
  -p ReadWritePaths="${JOBS_DIR}" \
  -p InaccessiblePaths="-${BASE_DIR}/env/backend.prod.env -/run/docker.sock -/var/run/docker.sock -/var/lib/docker -/root -/home" \
  -p CapabilityBoundingSet="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
  -p AmbientCapabilities="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
  -p RestrictAddressFamilies="AF_UNIX AF_INET AF_INET6 AF_NETLINK" \
  /usr/bin/node "$COMPAT_SCRIPT"
RUN_RC=$?
set -e

set +e
verify_post_execution_cleanup
POST_CLEANUP_RC=$?
set -e

if [ "$POST_CLEANUP_RC" -ne 0 ]; then
  warn "Post-execution cleanup verification failed (diagnostic_rc=${RUN_RC})"
  if [ "$RUN_RC" -ne 0 ]; then
    exit "$RUN_RC"
  fi
  exit 1
fi

exit "$RUN_RC"
