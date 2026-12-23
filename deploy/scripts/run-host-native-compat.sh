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
BROKER_SERVICE="${BROKER_SERVICE:-onlinejudge-broker.service}"
BROKER_MODE=0
VALIDATE_ONLY=0
COMPAT_SCRIPT="${COMPAT_SCRIPT:-${BASE_DIR}/deploy/tests/host-native-compat.js}"
JOBS_DIR="${JOBS_DIR:-${BASE_DIR}/jobs}"
STATE_DIR="${RUNNER_STATE_DIR:-${BASE_DIR}/state}"
STATE_FILE="${STATE_DIR}/cleanup-failure.json"
LOCK_FILE="${DIAG_LOCK_FILE:-/run/lock/onlinejudge-host-compat.lock}"
RUNNER_USER="oj-runner"
BROKER_USER="oj-broker"
CGROUP_ROOT="${CGROUP_ROOT:-/sys/fs/cgroup}"
DIAG_RUNTIME_SYSTEMD_DIR="${DIAG_RUNTIME_SYSTEMD_DIR:-/run/systemd/system}"
NODE_BIN="${COMPAT_NODE_BIN:-/usr/bin/node}"

for arg in "$@"; do
  case "$arg" in
    --broker-mode) BROKER_MODE=1 ;;
    --validate-only) VALIDATE_ONLY=1 ;;
    -h|--help)
      printf 'Usage: run-host-native-compat.sh [--broker-mode] [--validate-only]\n'
      exit 0
      ;;
  esac
done

if [ "$VALIDATE_ONLY" -eq 1 ]; then
  printf '[run-host-native-compat] Syntax/CLI validation passed (broker_mode=%s)\n' "$BROKER_MODE"
  exit 0
fi

DIAG_ID="$(date -u +%Y%m%dT%H%M%SZ)_$$"
UNIT_NAME="oj_compat_${DIAG_ID}"
DIAG_SLICE="${UNIT_NAME}.slice"
DIAG_BROKER_UNIT="${UNIT_NAME}_broker.service"
DIAG_RUNNER_UNIT="${UNIT_NAME}_runner.service"
DIAG_SLICE_FILE="${DIAG_RUNTIME_SYSTEMD_DIR}/${DIAG_SLICE}"
SERVICE_SUBTREE="/system.slice/${UNIT_NAME}.service"
DIAG_ROOT=""
DIAG_STATE=""
DIAG_JOBS=""
DIAG_SOCK_DIR=""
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
  local svc load_state active_state sub_state
  for svc in "$RUNNER_SERVICE" "$BROKER_SERVICE"; do
    load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd LoadState for ${svc}"
    active_state="$(systemctl show -p ActiveState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd ActiveState for ${svc}"
    sub_state="$(systemctl show -p SubState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd SubState for ${svc}"
    if [ "$load_state" = "loaded" ]; then
      if [ "$active_state" != "inactive" ] || [ "$sub_state" = "failed" ]; then
        die "Production service ${svc} must be inactive and not failed (ActiveState=${active_state}, SubState=${sub_state})"
      fi
    elif [ "$load_state" != "not-found" ]; then
      die "Unexpected LoadState=${load_state} for production service ${svc}"
    fi
  done
  return 0
}

check_no_conflicting_diagnostics() {
  local unit_lines
  if ! unit_lines="$(systemctl list-units --all --no-legend --plain 'oj*' 2>/dev/null)"; then
    die "Failed querying systemd units for conflicting diagnostic units"
  fi
  if [ -n "$unit_lines" ]; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      local u_name u_load u_active u_sub
      read -r u_name u_load u_active u_sub _ <<< "$line"
      case "$u_name" in
        oj-compat-*.service|oj_compat_*.service|oj_compat_*.slice|oj-priv-verify-*.service)
          if [ "$u_active" != "inactive" ] || [ "$u_sub" = "failed" ]; then
            die "Conflicting diagnostic unit already present: ${u_name} (${u_active}/${u_sub})"
          fi
          ;;
      esac
    done <<< "$unit_lines"
  fi

  local pgrep_out="" pgrep_rc=0
  set +e
  pgrep_out="$(pgrep -af 'host-native-compat\.js' 2>/dev/null)"
  pgrep_rc=$?
  set -e
  if [ "$pgrep_rc" -gt 1 ]; then
    die "Failed inspecting running diagnostic processes (pgrep exit=${pgrep_rc})"
  fi

  local running_diag=""
  local cand_line cand_pid cand_comm ps_rc
  if [ -n "$pgrep_out" ]; then
    while IFS= read -r cand_line; do
      [ -z "$cand_line" ] && continue
      cand_pid="${cand_line%% *}"
      if [ "$cand_pid" = "$$" ] || [ "$cand_pid" = "$PPID" ]; then
        continue
      fi
      set +e
      cand_comm="$(ps -p "$cand_pid" -o comm= 2>/dev/null | tr -d '[:space:]')"
      ps_rc=$?
      set -e
      if [ "$ps_rc" -ne 0 ] || [ -z "$cand_comm" ]; then
        if [ -d "/proc/${cand_pid}" ]; then
          die "Unable to inspect still-existing candidate diagnostic process ${cand_pid}"
        fi
        continue
      fi
      case "$cand_comm" in
        node|nodejs)
          running_diag="${running_diag}${cand_line}"$'\n'
          ;;
      esac
    done <<< "$pgrep_out"
  fi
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
    \( -name 'oj-compat-*.service' -o -name 'oj_compat_*.service' -o -name 'oj-priv-verify-*.service' \) \
    -print -quit)" \
    || die "Unable to inspect residual diagnostic cgroups"
  if [ -n "$leftover_diag_cg" ]; then
    die "Refusing diagnostic: residual diagnostic service cgroup exists (${leftover_diag_cg})"
  fi

  local leftover_diag_slice
  leftover_diag_slice="$(find "${CGROUP_ROOT}" -maxdepth 1 -type d -name 'oj_compat_*.slice' -print -quit)" \
    || die "Unable to inspect residual diagnostic slice cgroups"
  if [ -n "$leftover_diag_slice" ]; then
    die "Refusing diagnostic: residual diagnostic slice cgroup exists (${leftover_diag_slice})"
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
  if [ "$BROKER_MODE" -eq 1 ]; then
    local broker_gid bin_dir bin_nsjail bin_broker bin_uid bin_g bin_perm f
    broker_gid="$(id -g "$BROKER_USER")" || die "Unable to resolve ${BROKER_USER} group"
    bin_dir="${resolved_current}/bin"
    bin_nsjail="${bin_dir}/nsjail"
    bin_broker="${bin_dir}/oj-broker"

    for f in "$bin_dir" "$bin_nsjail" "$bin_broker"; do
      [ -e "$f" ] || die "Missing required broker binary path: ${f}"
      [ ! -L "$f" ] || die "Broker binary path must not be a symbolic link: ${f}"
    done
    [ -d "$bin_dir" ] || die "Expected directory at ${bin_dir}"
    [ -f "$bin_nsjail" ] && [ -x "$bin_nsjail" ] || die "Expected executable regular file at ${bin_nsjail}"
    [ -f "$bin_broker" ] && [ -x "$bin_broker" ] || die "Expected executable regular file at ${bin_broker}"

    for f in "$bin_dir" "$bin_nsjail" "$bin_broker"; do
      bin_uid="$(stat -c '%u' "$f")" || die "Unable to stat uid for ${f}"
      bin_g="$(stat -c '%g' "$f")" || die "Unable to stat gid for ${f}"
      bin_perm="$(stat -c '%a' "$f")" || die "Unable to stat mode for ${f}"
      [ "$bin_uid" = "0" ] || die "Untrusted uid on ${f}: expected 0, got ${bin_uid}"
      [ "$bin_g" = "$broker_gid" ] || die "Untrusted gid on ${f}: expected ${BROKER_USER} (${broker_gid}), got ${bin_g}"
      [ "$bin_perm" = "750" ] || die "Untrusted mode on ${f}: expected 0750, got ${bin_perm}"
    done

    runuser -u "$BROKER_USER" -- test -x "$bin_nsjail" || die "${BROKER_USER} cannot execute ${bin_nsjail}"
    runuser -u "$BROKER_USER" -- test -x "$bin_broker" || die "${BROKER_USER} cannot execute ${bin_broker}"
    runuser -u "$RUNNER_USER" -- test ! -x "$bin_dir" \
      || die "Unable to verify runner isolation from broker binary directory"
  else
    assert_root_owned_not_runner_writable "${resolved_current}/bin" dir 0
    assert_root_owned_not_runner_writable "${resolved_current}/bin/nsjail" exec 0
  fi
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy/scripts" dir 0
  assert_root_owned_not_runner_writable "${BASE_DIR}/deploy/tests" dir 0
  assert_root_owned_not_runner_writable "$self_path" file 0
  assert_root_owned_not_runner_writable "$COMPAT_SCRIPT" file 0
  assert_root_owned_not_runner_writable "$NODE_BIN" exec 0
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
  local svc
  for svc in "$DIAG_RUNNER_UNIT" "$DIAG_BROKER_UNIT" "${UNIT_NAME}.service"; do
    if systemctl is-active --quiet "$svc" 2>/dev/null; then
      systemctl stop "$svc" >/dev/null 2>&1 || warn "Failed stopping diagnostic unit ${svc} in EXIT trap"
    fi
  done
  if [ "$LOCK_ACQUIRED" -eq 1 ]; then
    flock -u 9 >/dev/null 2>&1 || true
    exec 9>&- || true
    LOCK_ACQUIRED=0
  fi
}
trap cleanup_unit EXIT

verify_broker_diagnostic_cleanup() {
  local clean_ok=1
  local svc load_state active_state main_pid

  for svc in "$DIAG_RUNNER_UNIT" "$DIAG_BROKER_UNIT"; do
    if ! load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null)"; then
      warn "Failed querying LoadState for diagnostic unit ${svc}"
      clean_ok=0
      continue
    fi
    if [ "$load_state" = "not-found" ]; then
      continue
    elif [ "$load_state" = "loaded" ]; then
      if ! active_state="$(systemctl show -p ActiveState --value "$svc" 2>/dev/null)"; then
        warn "Failed querying ActiveState for diagnostic unit ${svc}"
        clean_ok=0
      elif [ "$active_state" != "inactive" ]; then
        warn "Diagnostic unit ${svc} not inactive after stop (ActiveState=${active_state})"
        clean_ok=0
      fi
      if ! main_pid="$(systemctl show -p MainPID --value "$svc" 2>/dev/null)"; then
        warn "Failed querying MainPID for diagnostic unit ${svc}"
        clean_ok=0
      elif [ -n "$main_pid" ] && [ "$main_pid" != "0" ] && kill -0 "$main_pid" 2>/dev/null; then
        warn "Diagnostic unit ${svc} process still alive (PID=${main_pid})"
        clean_ok=0
      fi
    else
      warn "Unexpected LoadState=${load_state} for diagnostic unit ${svc}"
      clean_ok=0
    fi
  done

  if pgrep -x nsjail >/dev/null 2>&1; then
    warn "Residual nsjail process detected after broker diagnostic"
    clean_ok=0
  fi
  if pgrep -af "oj-broker.*${DIAG_STATE}" >/dev/null 2>&1; then
    warn "Residual diagnostic oj-broker process detected"
    clean_ok=0
  fi

  if [ ! -d "$DIAG_SOCK_DIR" ] || [ -L "$DIAG_SOCK_DIR" ]; then
    warn "Diagnostic socket directory missing or became symlink: ${DIAG_SOCK_DIR}"
    clean_ok=0
  else
    local sock_uid sock_gid sock_mode
    sock_uid="$(stat -c '%u' "$DIAG_SOCK_DIR" 2>/dev/null || printf 'err')"
    sock_gid="$(stat -c '%g' "$DIAG_SOCK_DIR" 2>/dev/null || printf 'err')"
    sock_mode="$(stat -c '%a' "$DIAG_SOCK_DIR" 2>/dev/null || printf 'err')"
    if [ "$sock_uid" != "$(id -u "$BROKER_USER")" ] || [ "$sock_gid" != "$(id -g "$RUNNER_USER")" ] || [ "$sock_mode" != "750" ]; then
      warn "Diagnostic socket directory ownership/mode mismatch (${sock_uid}:${sock_gid} ${sock_mode})"
      clean_ok=0
    fi
  fi

  if [ -e "${DIAG_STATE}/cleanup-failure.json" ] || [ -L "${DIAG_STATE}/cleanup-failure.json" ]; then
    warn "Diagnostic cleanup-failure.json present at ${DIAG_STATE}/cleanup-failure.json"
    clean_ok=0
  fi

  if [ ! -d "$DIAG_JOBS" ] || [ -n "$(find "$DIAG_JOBS" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')" ]; then
    warn "Diagnostic workspace root ${DIAG_JOBS} is non-empty or unreadable"
    clean_ok=0
  fi

  if ! runuser -u "$BROKER_USER" -- "${BASE_DIR}/current/bin/oj-broker" \
    --verify-clean-state \
    --state-root "$DIAG_STATE" \
    --broker-user "$BROKER_USER" \
    --profile azure-small >/dev/null 2>&1; then
    warn "Native offline CLEAN-state verification failed for ${DIAG_STATE}"
    clean_ok=0
  fi

  local slice_cg="${CGROUP_ROOT}/${DIAG_SLICE}"
  if [ -d "$slice_cg" ]; then
    local rem_procs rem_dirs slice_pop
    if ! rem_procs="$(find "$slice_cg" -name 'cgroup.procs' -exec cat {} + 2>/dev/null)"; then
      warn "Failed inspecting cgroup.procs under ${slice_cg}"
      clean_ok=0
    elif [ -n "$rem_procs" ]; then
      warn "Residual diagnostic cgroup processes remain under ${slice_cg}"
      clean_ok=0
    fi
    if ! rem_dirs="$(find "$slice_cg" -mindepth 1 -type d -print -quit 2>/dev/null)"; then
      warn "Failed inspecting child cgroup directories under ${slice_cg}"
      clean_ok=0
    elif [ -n "$rem_dirs" ]; then
      warn "Residual diagnostic cgroup directories remain under ${slice_cg}: ${rem_dirs}"
      clean_ok=0
    fi
    if [ -e "${slice_cg}/cgroup.events" ]; then
      if ! slice_pop="$(awk '$1 == "populated" { print $2 }' "${slice_cg}/cgroup.events" 2>/dev/null)"; then
        warn "Failed reading ${slice_cg}/cgroup.events"
        clean_ok=0
      elif [ "$slice_pop" != "0" ]; then
        warn "Diagnostic slice cgroup ${slice_cg} still populated (populated=${slice_pop:-unknown})"
        clean_ok=0
      fi
    fi
  fi

  if [ "$clean_ok" -eq 1 ]; then
    return 0
  fi
  return 1
}

[ "$(uname -s)" = "Linux" ] || die "UNSUPPORTED_ENVIRONMENT: Linux host required"
[ "${EUID:-$(id -u)}" -eq 0 ] || die "Must run as root to launch transient systemd verification unit"
id -u "$RUNNER_USER" >/dev/null 2>&1 || die "Missing ${RUNNER_USER} service user"
for cmd in systemctl systemd-run flock stat readlink find pgrep ps id runuser tr awk; do
  command -v "$cmd" >/dev/null 2>&1 || die "Missing required system utility: ${cmd}"
done

mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock -n 9 || die "Another OnlineJudge diagnostic lock is active (${LOCK_FILE}); refusing concurrent run"
LOCK_ACQUIRED=1

check_production_service_inactive
check_no_conflicting_diagnostics
verify_trusted_paths
check_clean_preconditions

if [ "$BROKER_MODE" -eq 1 ]; then
  id -u "$BROKER_USER" >/dev/null 2>&1 || die "Missing ${BROKER_USER} service user"
  [ -x "${BASE_DIR}/current/bin/oj-broker" ] || die "Missing packaged native broker at ${BASE_DIR}/current/bin/oj-broker"

  DIAG_ROOT="${DIAG_RUNTIME_ROOT:-/run/oj-compat-$$}"
  DIAG_STATE="${DIAG_ROOT}/state"
  DIAG_JOBS="${DIAG_ROOT}/jobs"
  DIAG_SOCK_DIR="${DIAG_ROOT}/sock"

  install -d -o root -g root -m 0755 "$DIAG_ROOT"
  install -d -o "$BROKER_USER" -g "$BROKER_USER" -m 0700 "$DIAG_STATE"
  install -d -o "$BROKER_USER" -g "$BROKER_USER" -m 0711 "$DIAG_JOBS"
  install -d -o "$BROKER_USER" -g "$RUNNER_USER" -m 0750 "$DIAG_SOCK_DIR"

  cat > "$DIAG_SLICE_FILE" <<EOF
[Unit]
Description=OnlineJudge Diagnostic Shared Resource Budget (${UNIT_NAME})

[Slice]
CPUAccounting=yes
MemoryAccounting=yes
TasksAccounting=yes
CPUQuota=125%
CPUQuotaPeriodSec=100ms
MemoryHigh=384M
MemoryMax=448M
MemorySwapMax=0
TasksMax=128
EOF
  chmod 0644 "$DIAG_SLICE_FILE"
  systemctl daemon-reload

  runuser -u "$BROKER_USER" -- "${BASE_DIR}/current/bin/oj-broker" \
    --init-state \
    --state-root "$DIAG_STATE" \
    --broker-user "$BROKER_USER" \
    --profile azure-small

  printf '[run-host-native-compat] Launching isolated diagnostic broker unit %s in %s...\n' "$DIAG_BROKER_UNIT" "$DIAG_SLICE"
  set +e
  systemd-run --collect \
    -u "$DIAG_BROKER_UNIT" \
    -p Type=notify \
    -p NotifyAccess=main \
    -p Slice="$DIAG_SLICE" \
    -p User="$BROKER_USER" \
    -p Group="$BROKER_USER" \
    -p Delegate="cpu memory pids" \
    -p OOMPolicy=continue \
    -p KillMode=mixed \
    -p KillSignal=SIGTERM \
    -p TimeoutStopSec=30s \
    -p CapabilityBoundingSet="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
    -p AmbientCapabilities="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
    -p NoNewPrivileges=yes \
    -p RestrictSUIDSGID=no \
    -p ProtectSystem=strict \
    -p ProtectHome=yes \
    -p PrivateTmp=yes \
    -p ProtectControlGroups=no \
    -p RestrictAddressFamilies="AF_UNIX AF_NETLINK" \
    -p ReadOnlyPaths="${BASE_DIR}/releases ${BASE_DIR}/current" \
    -p ReadWritePaths="${DIAG_JOBS} ${DIAG_STATE} ${DIAG_SOCK_DIR}" \
    -p InaccessiblePaths="-${BASE_DIR}/env -/run/docker.sock -/var/run/docker.sock -/var/lib/docker -/root -/home" \
    "${BASE_DIR}/current/bin/oj-broker" \
    --release-symlink "${BASE_DIR}/current" \
    --state-root "$DIAG_STATE" \
    --jobs-root "$DIAG_JOBS" \
    --socket-dir "$DIAG_SOCK_DIR" \
    --socket-name broker.sock \
    --runner-user "$RUNNER_USER" \
    --broker-user "$BROKER_USER" \
    --profile azure-small \
    --diagnostic-cgroup-slice "$DIAG_SLICE" \
    --diagnostic-broker-service "$DIAG_BROKER_UNIT" \
    --diagnostic-runner-service "$DIAG_RUNNER_UNIT"
  BROKER_START_RC=$?
  set -e

  if [ "$BROKER_START_RC" -ne 0 ]; then
    warn "Diagnostic broker unit ${DIAG_BROKER_UNIT} failed to start (rc=${BROKER_START_RC}); running failure cleanup"
    RUN_RC="$BROKER_START_RC"
  else
    set +e
    systemd-run --wait --pipe --collect \
      -u "$DIAG_RUNNER_UNIT" \
      -p Slice="$DIAG_SLICE" \
      -p User="$RUNNER_USER" \
      -p Group="$RUNNER_USER" \
      -p Delegate=no \
      -p CapabilityBoundingSet="" \
      -p AmbientCapabilities="" \
      -p MemoryMax=128M \
      -p TasksMax=32 \
      -p RuntimeMaxSec=240s \
      -p NoNewPrivileges=yes \
      -p RestrictSUIDSGID=yes \
      -p ProtectSystem=strict \
      -p ProtectHome=yes \
      -p PrivateTmp=yes \
      -p ProtectControlGroups=yes \
      -p RestrictAddressFamilies="AF_UNIX AF_INET AF_INET6" \
      -p WorkingDirectory="${BASE_DIR}/current/runner" \
      -p Environment="NODE_ENV=production" \
      -p Environment="RUNNER_RESOURCE_PROFILE=azure-small" \
      -p Environment="RUNNER_SRC_DIR=${BASE_DIR}/current/runner/src" \
      -p Environment="COMPAT_BROKER_SOCKET=${DIAG_SOCK_DIR}/broker.sock" \
      -p ReadOnlyPaths="${BASE_DIR}/releases ${BASE_DIR}/current ${BASE_DIR}/deploy ${DIAG_SOCK_DIR}" \
      -p InaccessiblePaths="-${BASE_DIR}/jobs -${BASE_DIR}/state -${BASE_DIR}/env/backend.prod.env -/run/docker.sock -/var/run/docker.sock -/var/lib/docker -/root -/home" \
      "$NODE_BIN" "$COMPAT_SCRIPT" --broker-mode
    RUN_RC=$?
    set -e
  fi

  STOP_RC=0
  broker_load=""
  slice_load=""
  if ! broker_load="$(systemctl show -p LoadState --value "$DIAG_BROKER_UNIT" 2>/dev/null)"; then
    warn "Failed querying LoadState for ${DIAG_BROKER_UNIT}"
    STOP_RC=1
  elif [ "$broker_load" = "loaded" ]; then
    if ! systemctl stop "$DIAG_BROKER_UNIT"; then
      warn "Failed cleanly stopping diagnostic broker unit ${DIAG_BROKER_UNIT}"
      STOP_RC=1
    fi
  fi

  if ! slice_load="$(systemctl show -p LoadState --value "$DIAG_SLICE" 2>/dev/null)"; then
    warn "Failed querying LoadState for ${DIAG_SLICE}"
    STOP_RC=1
  elif [ "$slice_load" = "loaded" ]; then
    if ! systemctl stop "$DIAG_SLICE"; then
      warn "Failed cleanly stopping diagnostic slice ${DIAG_SLICE}"
      STOP_RC=1
    fi
  fi

  if [ "$STOP_RC" -eq 0 ] && verify_broker_diagnostic_cleanup; then
    rm -rf "$DIAG_ROOT"
    rm -f "$DIAG_SLICE_FILE"
    systemctl daemon-reload >/dev/null 2>&1 || true
    exit "$RUN_RC"
  else
    warn "Diagnostic broker shutdown/cleanup verification failed; preserving ${DIAG_ROOT} and ${DIAG_SLICE_FILE} for inspection"
    exit 1
  fi
fi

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
