#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STACK_CHECK_JS="${STACK_CHECK_JS:-${SCRIPT_DIR}/oj-stack-check.js}"
NODE_BIN="${HOST_NODE_BIN:-/usr/bin/node}"

BASE_DIR="${OJ_BASE_DIR:-/opt/onlinejudge}"
CGROUP_ROOT="${CGROUP_ROOT:-/sys/fs/cgroup}"
COMPOSE_ENV_FILE="${COMPOSE_ENV_FILE:-${BASE_DIR}/env/compose.prod.env}"
RUNNER_ENV_FILE="${RUNNER_ENV_FILE:-${BASE_DIR}/env/runner.prod.env}"

BROKER_USER="${OJ_BROKER_USER:-oj-broker}"
BROKER_PROFILE="${OJ_BROKER_PROFILE:-azure-small}"

BACKEND_CONTAINER="${OJ_BACKEND_CONTAINER:-onlinejudge-backend-1}"
CADDY_CONTAINER="${OJ_CADDY_CONTAINER:-onlinejudge-caddy-1}"
BACKEND_RUNTIME_DIR="${OJ_BACKEND_RUNTIME_DIR:-${RUNTIME_DIRECTORY:-/run/onlinejudge-backend}}"
CADDY_RUNTIME_DIR="${OJ_CADDY_RUNTIME_DIR:-${RUNTIME_DIRECTORY:-/run/onlinejudge-caddy}}"

RUNNER_DOCKER_NETWORK="${RUNNER_DOCKER_NETWORK:-onlinejudge-runner-net}"
RUNNER_BRIDGE_SUBNET="${RUNNER_BRIDGE_SUBNET:-172.30.241.0/29}"
RUNNER_BRIDGE_GATEWAY="${RUNNER_BRIDGE_GATEWAY:-172.30.241.1}"

DOCKER_WAIT_ATTEMPTS="${OJ_DOCKER_WAIT_ATTEMPTS:-30}"
DOCKER_WAIT_INTERVAL_SEC="${OJ_DOCKER_WAIT_INTERVAL_SEC:-1}"
BACKEND_HEALTH_ATTEMPTS="${OJ_BACKEND_READY_ATTEMPTS:-45}"
CADDY_HEALTH_ATTEMPTS="${OJ_CADDY_READY_ATTEMPTS:-30}"

log() {
  printf '[oj-stack-ctl] %s\n' "$*"
}

die() {
  printf '[oj-stack-ctl] ERROR: %s\n' "$*" >&2
  exit 1
}

read_env_var() {
  local file="$1"
  local key="$2"
  [ -f "$file" ] && [ ! -L "$file" ] || return 1
  awk -F= -v k="$key" '
    $0 ~ /^[[:space:]]*#/ || $0 ~ /^[[:space:]]*$/ { next }
    {
      lhs = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", lhs)
      if (lhs == k) {
        val = substr($0, index($0, "=") + 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        if ((val ~ /^".*"$/ || val ~ /^'\''.*'\''$/) && length(val) >= 2) {
          val = substr(val, 2, length(val) - 2)
        }
        print val
        found = 1
        exit 0
      }
    }
    END { if (!found) exit 1 }
  ' "$file"
}

verify_root_owned_nonwritable() {
  local target="$1"
  local label="$2"
  local allow_symlink="${3:-0}"
  if [ "$allow_symlink" -eq 0 ] && [ -L "$target" ]; then
    die "Security violation: ${label} must not be a symlink: ${target}"
  fi
  [ -e "$target" ] || die "Missing ${label}: ${target}"
  local uid perm
  uid="$(stat -c '%u' "$target")"
  perm="$(stat -c '%a' "$target")"
  [ "$uid" = "0" ] || die "${label} (${target}) must be owned by root (uid 0, found ${uid})"
  [ "$((8#$perm & 8#022))" -eq 0 ] || die "${label} (${target}) must not be group/world writable (mode ${perm})"
}

verify_current_release() {
  local current_link="${BASE_DIR}/current"
  local releases_dir="${BASE_DIR}/releases"
  [ -L "$current_link" ] || die "Missing release symlink: ${current_link}"
  local resolved
  resolved="$(readlink -f "$current_link" || true)"
  [ -n "$resolved" ] && [ -d "$resolved" ] || die "Dangling release symlink: ${current_link}"

  case "$resolved" in
    "${releases_dir}/"*) ;;
    *) die "Release target ${resolved} is outside ${releases_dir}" ;;
  esac
  local rel_id="${resolved#"${releases_dir}/"}"
  if [ -z "$rel_id" ] || [[ "$rel_id" == *"/"* ]]; then
    die "Invalid release directory under ${releases_dir}: ${resolved}"
  fi
  verify_root_owned_nonwritable "$resolved" "current release directory" 0

  local broker_bin="${resolved}/bin/oj-broker"
  [ -x "$broker_bin" ] || die "Missing executable oj-broker at ${broker_bin}"

  "$broker_bin" \
    --verify-release \
    --release-root "$releases_dir" \
    --release-id "$rel_id" \
    >&2 \
    || die "Native release verification failed for ${resolved}; operator intervention required"

  printf '%s\n' "$broker_bin"
}

verify_clean_execution_state() {
  local broker_bin="$1"
  local state_dir="${BASE_DIR}/state"
  local jobs_dir="${BASE_DIR}/jobs"

  if [ -L "$state_dir" ] || [ ! -d "$state_dir" ]; then
    die "Invalid broker state directory: ${state_dir}"
  fi
  if [ -e "${state_dir}/cleanup-failure.json" ] || [ -L "${state_dir}/cleanup-failure.json" ]; then
    die "Latched cleanup-failure.json detected at ${state_dir}/cleanup-failure.json; operator recovery required"
  fi

  "$broker_bin" \
    --verify-clean-state \
    --state-root "$state_dir" \
    --broker-user "$BROKER_USER" \
    --profile "$BROKER_PROFILE" \
    || die "Broker persistent CLEAN-state verification failed for ${state_dir}; operator inspection required"

  if [ -L "$jobs_dir" ] || [ ! -d "$jobs_dir" ]; then
    die "Invalid job workspace directory: ${jobs_dir}"
  fi
  local leftover_ws
  leftover_ws="$(find "$jobs_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')"
  if [ -n "$leftover_ws" ]; then
    die "Residual job workspace detected in ${jobs_dir} (${leftover_ws}); refusing automatic cleanup"
  fi

  if pgrep -x oj-broker >/dev/null 2>&1; then
    die "Stale oj-broker process detected on host; refusing startup"
  fi
  if pgrep -x nsjail >/dev/null 2>&1; then
    die "Stale nsjail process detected on host; refusing startup"
  fi

  if command -v systemctl >/dev/null 2>&1; then
    local diag_units
    diag_units="$(systemctl list-units --all --no-legend --plain 'oj*' 2>/dev/null || true)"
    if [ -n "$diag_units" ]; then
      while IFS= read -r line; do
        [ -z "$line" ] && continue
        local u_name u_load u_active u_sub
        read -r u_name u_load u_active u_sub _ <<< "$line"
        case "$u_name" in
          oj-compat-*|oj_compat_*|oj-priv-verify-*)
            if [ "$u_active" != "inactive" ] || [ "$u_sub" = "failed" ]; then
              die "Residual diagnostic unit ${u_name} is ${u_active}/${u_sub}; operator cleanup required"
            fi
            ;;
        esac
      done <<< "$diag_units"
    fi
  fi

  local diag_cg
  diag_cg="$(find "$CGROUP_ROOT" -maxdepth 1 -name 'oj_compat_*' -print -quit 2>/dev/null || true)"
  if [ -n "$diag_cg" ]; then
    die "Residual diagnostic cgroup detected: ${diag_cg}; operator cleanup required"
  fi

  local job_cg_root="${CGROUP_ROOT}/onlinejudge.slice/onlinejudge-broker.service/oj-jobs"
  if [ -d "$job_cg_root" ]; then
    local rem_cg
    rem_cg="$(find "$job_cg_root" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')"
    if [ -n "$rem_cg" ]; then
      die "Residual job cgroup detected under ${job_cg_root}: ${rem_cg}"
    fi
  fi
}

wait_for_docker_and_runner_network() {
  local net_name="$RUNNER_DOCKER_NETWORK"
  local expected_subnet="$RUNNER_BRIDGE_SUBNET"
  local expected_gw="$RUNNER_BRIDGE_GATEWAY"

  if [ -f "$COMPOSE_ENV_FILE" ]; then
    net_name="$(read_env_var "$COMPOSE_ENV_FILE" "RUNNER_DOCKER_NETWORK" || printf '%s' "$net_name")"
    expected_subnet="$(read_env_var "$COMPOSE_ENV_FILE" "RUNNER_BRIDGE_SUBNET" || printf '%s' "$expected_subnet")"
    expected_gw="$(read_env_var "$COMPOSE_ENV_FILE" "RUNNER_BRIDGE_GATEWAY" || printf '%s' "$expected_gw")"
  fi

  local attempt=1
  while [ "$attempt" -le "$DOCKER_WAIT_ATTEMPTS" ]; do
    if docker info >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq "$DOCKER_WAIT_ATTEMPTS" ]; then
      die "Docker daemon did not become ready within ${DOCKER_WAIT_ATTEMPTS} attempts"
    fi
    sleep "$DOCKER_WAIT_INTERVAL_SEC"
    attempt=$((attempt + 1))
  done

  attempt=1
  while [ "$attempt" -le "$DOCKER_WAIT_ATTEMPTS" ]; do
    local net_info
    if net_info="$(docker network inspect "$net_name" --format '{{.Driver}}|{{(index .IPAM.Config 0).Subnet}}|{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null)"; then
      local driver subnet gw
      IFS='|' read -r driver subnet gw <<< "$net_info"
      if [ "$driver" != "bridge" ] || [ "$subnet" != "$expected_subnet" ] || [ "$gw" != "$expected_gw" ]; then
        die "Docker network ${net_name} mismatch (got driver=${driver} subnet=${subnet} gw=${gw}, expected bridge ${expected_subnet} ${expected_gw})"
      fi
      if ip -o -4 addr show | awk -v gw="$expected_gw" '$3 == "inet" { split($4, a, "/"); if (a[1] == gw) found=1 } END { exit !found }'; then
        log "Docker and private runner network ${net_name} (${expected_gw}) verified"
        return 0
      fi
    fi
    if [ "$attempt" -eq "$DOCKER_WAIT_ATTEMPTS" ]; then
      die "Private runner network ${net_name} or bridge gateway ${expected_gw} did not become ready within ${DOCKER_WAIT_ATTEMPTS} attempts"
    fi
    sleep "$DOCKER_WAIT_INTERVAL_SEC"
    attempt=$((attempt + 1))
  done
}

cmd_preflight() {
  log "Running production preflight checks..."
  local broker_bin
  broker_bin="$(verify_current_release)"
  verify_clean_execution_state "$broker_bin"
  wait_for_docker_and_runner_network
  log "Production preflight passed"
}

inspect_container_or_die() {
  local container="$1"
  local fmt="$2"
  docker inspect --format "$fmt" "$container" 2>/dev/null \
    || die "Required container ${container} is missing or cannot be inspected; refusing to recreate"
}

require_stopped_container_state() {
  local container="$1"
  local state
  state="$(inspect_container_or_die "$container" '{{.State.Status}}')"
  case "$state" in
    exited|created) return 0 ;;
    *) die "Container ${container} must be in a stopped state (exited/created), found '${state}'" ;;
  esac
}

validate_digest_pinned_image() {
  local ref="$1"
  [ -n "$ref" ] || die "BACKEND_IMAGE must not be empty in ${COMPOSE_ENV_FILE}"
  if [[ "$ref" =~ [[:space:]] ]] || [[ "$ref" == *":latest" ]] || [[ ! "$ref" =~ ^[^[:space:]]+@sha256:[a-f0-9]{64}$ ]]; then
    die "BACKEND_IMAGE must be pinned by immutable @sha256:<64-hex> digest (got: ${ref})"
  fi
}

cmd_backend_prestart() {
  require_stopped_container_state "$BACKEND_CONTAINER"

  local restart_policy image_ref expected_image
  restart_policy="$(inspect_container_or_die "$BACKEND_CONTAINER" '{{.HostConfig.RestartPolicy.Name}}')"
  if [ "$restart_policy" != "no" ] && [ -n "$restart_policy" ]; then
    die "Container ${BACKEND_CONTAINER} restart policy must be 'no' (found '${restart_policy}')"
  fi

  verify_root_owned_nonwritable "$COMPOSE_ENV_FILE" "compose environment file" 0
  expected_image="$(read_env_var "$COMPOSE_ENV_FILE" "BACKEND_IMAGE" || true)"
  validate_digest_pinned_image "$expected_image"

  image_ref="$(inspect_container_or_die "$BACKEND_CONTAINER" '{{.Config.Image}}')"
  if [ "$image_ref" != "$expected_image" ]; then
    die "Container ${BACKEND_CONTAINER} image '${image_ref}' does not match configured BACKEND_IMAGE '${expected_image}'"
  fi

  [ -f "$RUNNER_ENV_FILE" ] || die "Missing runner environment file: ${RUNNER_ENV_FILE}"
  RUNNER_ENV_FILE="$RUNNER_ENV_FILE" "$NODE_BIN" "$STACK_CHECK_JS" runner-ready
}

wait_for_container_health() {
  local container="$1"
  local max_attempts="$2"
  local attempt=1
  while [ "$attempt" -le "$max_attempts" ]; do
    local c_status h_status
    c_status="$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || printf 'missing')"
    if [ "$c_status" != "running" ]; then
      printf '[oj-stack-ctl] ERROR: Container %s exited prematurely (status=%s) during startup readiness wait\n' "$container" "$c_status" >&2
      return 1
    fi
    h_status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || printf 'unknown')"
    if [ "$h_status" = "healthy" ]; then
      return 0
    fi
    if [ "$h_status" = "unhealthy" ]; then
      printf '[oj-stack-ctl] ERROR: Container %s reported unhealthy status\n' "$container" >&2
      return 1
    fi
    sleep 1
    attempt=$((attempt + 1))
  done
  printf '[oj-stack-ctl] ERROR: Container %s did not become healthy within %ss\n' "$container" "$max_attempts" >&2
  return 1
}

record_container_ownership() {
  local container="$1"
  local runtime_dir="$2"
  local cid
  cid="$(inspect_container_or_die "$container" '{{.Id}}')"
  [ -n "$cid" ] || die "Empty container ID returned for ${container}"
  mkdir -p "$runtime_dir"
  chmod 0700 "$runtime_dir"
  printf '%s\n' "$cid" > "${runtime_dir}/owned-container.id"
}

cleanup_managed_container() {
  local container="$1"
  local runtime_dir="$2"
  local stop_grace="$3"
  local marker="${runtime_dir}/owned-container.id"

  if [ ! -e "$marker" ]; then
    return 0
  fi

  local expected_id
  expected_id="$(cat "$marker" 2>/dev/null || true)"
  if [ -z "$expected_id" ]; then
    printf '[oj-stack-ctl] ERROR: Empty ownership marker at %s\n' "$marker" >&2
    return 1
  fi

  local current_id
  current_id="$(docker inspect --format '{{.Id}}' "$container" 2>/dev/null || true)"
  if [ -z "$current_id" ]; then
    printf '[oj-stack-ctl] ERROR: Unable to inspect %s during cleanup; ownership marker retained at %s\n' "$container" "$marker" >&2
    return 1
  fi
  if [ "$current_id" != "$expected_id" ]; then
    printf '[oj-stack-ctl] ERROR: Refusing cleanup for %s: container ID mismatch (expected %s, found %s)\n' "$container" "$expected_id" "$current_id" >&2
    return 1
  fi

  local state
  if ! state="$(docker inspect --format '{{.State.Status}}' "$expected_id" 2>/dev/null)"; then
    printf '[oj-stack-ctl] ERROR: Unable to determine state of managed container %s; refusing to clear ownership marker\n' "$container" >&2
    return 1
  fi
  case "$state" in
    running|restarting|paused)
      log "Stopping managed container ${container} (grace ${stop_grace}s)..."
      if ! docker stop -t "$stop_grace" "$expected_id" >/dev/null; then
        printf '[oj-stack-ctl] ERROR: Failed to stop managed container %s during cleanup\n' "$container" >&2
        return 1
      fi
      ;;
    exited|created) ;;
    *)
      printf '[oj-stack-ctl] ERROR: Unexpected managed container state %s for %s; refusing to clear ownership marker\n' "$state" "$container" >&2
      return 1
      ;;
  esac

  rm -f "$marker"
  return 0
}

notify_systemd_ready() {
  local status_msg="$1"
  if ! command -v systemd-notify >/dev/null 2>&1; then
    printf '[oj-stack-ctl] ERROR: systemd-notify command not found\n' >&2
    return 1
  fi
  systemd-notify --ready --status="$status_msg"
}

cmd_backend_run() {
  record_container_ownership "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR"
  log "Starting ${BACKEND_CONTAINER}..."
  docker start "$BACKEND_CONTAINER" >/dev/null

  if ! wait_for_container_health "$BACKEND_CONTAINER" "$BACKEND_HEALTH_ATTEMPTS"; then
    cleanup_managed_container "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR" 20 || true
    exit 1
  fi

  if ! OJ_BACKEND_READY_ATTEMPTS="$BACKEND_HEALTH_ATTEMPTS" "$NODE_BIN" "$STACK_CHECK_JS" backend-health; then
    cleanup_managed_container "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR" 20 || true
    exit 1
  fi

  if ! notify_systemd_ready "Backend healthy"; then
    cleanup_managed_container "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR" 20 || true
    exit 1
  fi
  log "${BACKEND_CONTAINER} is healthy; tracking container lifecycle"

  local exit_code
  exit_code="$(docker wait "$BACKEND_CONTAINER")"
  exit_code="${exit_code:-1}"
  log "${BACKEND_CONTAINER} exited with code ${exit_code}"
  exit "$exit_code"
}

cmd_backend_stop() {
  cleanup_managed_container "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR" 20
}

cmd_backend_cleanup() {
  cleanup_managed_container "$BACKEND_CONTAINER" "$BACKEND_RUNTIME_DIR" 20
}

cmd_caddy_prestart() {
  if [ -e "${BASE_DIR}/deployments/public-activation.blocked" ]; then
    die "Public Caddy startup blocked by ${BASE_DIR}/deployments/public-activation.blocked"
  fi

  require_stopped_container_state "$CADDY_CONTAINER"

  local restart_policy
  restart_policy="$(inspect_container_or_die "$CADDY_CONTAINER" '{{.HostConfig.RestartPolicy.Name}}')"
  if [ "$restart_policy" != "no" ] && [ -n "$restart_policy" ]; then
    die "Container ${CADDY_CONTAINER} restart policy must be 'no' (found '${restart_policy}'); run: sudo docker update --restart=no ${CADDY_CONTAINER}"
  fi
}

cmd_caddy_run() {
  record_container_ownership "$CADDY_CONTAINER" "$CADDY_RUNTIME_DIR"
  log "Starting ${CADDY_CONTAINER}..."
  docker start "$CADDY_CONTAINER" >/dev/null

  if ! wait_for_container_health "$CADDY_CONTAINER" "$CADDY_HEALTH_ATTEMPTS"; then
    cleanup_managed_container "$CADDY_CONTAINER" "$CADDY_RUNTIME_DIR" 15 || true
    exit 1
  fi

  if ! notify_systemd_ready "Caddy healthy"; then
    cleanup_managed_container "$CADDY_CONTAINER" "$CADDY_RUNTIME_DIR" 15 || true
    exit 1
  fi
  log "${CADDY_CONTAINER} is healthy; tracking container lifecycle"

  local exit_code
  exit_code="$(docker wait "$CADDY_CONTAINER")"
  exit_code="${exit_code:-1}"
  log "${CADDY_CONTAINER} exited with code ${exit_code}"
  exit "$exit_code"
}

cmd_caddy_stop() {
  cleanup_managed_container "$CADDY_CONTAINER" "$CADDY_RUNTIME_DIR" 15
}

cmd_caddy_cleanup() {
  cleanup_managed_container "$CADDY_CONTAINER" "$CADDY_RUNTIME_DIR" 15
}

case "${1:-}" in
  preflight) cmd_preflight ;;
  backend-prestart) cmd_backend_prestart ;;
  backend-run) cmd_backend_run ;;
  backend-stop) cmd_backend_stop ;;
  backend-cleanup) cmd_backend_cleanup ;;
  caddy-prestart) cmd_caddy_prestart ;;
  caddy-run) cmd_caddy_run ;;
  caddy-stop) cmd_caddy_stop ;;
  caddy-cleanup) cmd_caddy_cleanup ;;
  *)
    die "Usage: oj-stack-ctl.sh <preflight|backend-prestart|backend-run|backend-stop|backend-cleanup|caddy-prestart|caddy-run|caddy-stop|caddy-cleanup>"
    ;;
esac
