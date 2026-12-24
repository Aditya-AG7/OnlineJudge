#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${HOST_NODE_BIN:-/usr/bin/node}"

BASE_DIR="${OJ_BASE_DIR:-/opt/onlinejudge}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
TMPFILES_DEST="${TMPFILES_DEST:-/etc/tmpfiles.d/onlinejudge-broker.conf}"
DEPLOY_LOCK_FILE="${OJ_RELEASE_DEPLOY_LOCK:-/run/lock/onlinejudge-release-deploy.lock}"

COMPOSE_FILE="${OJ_COMPOSE_FILE:-${BASE_DIR}/docker-compose.prod.yml}"
VERIFY_COMPOSE_FILE="${OJ_VERIFY_COMPOSE_FILE:-${BASE_DIR}/deploy/docker-compose.verify.yml}"
COMPOSE_ENV_FILE="${COMPOSE_ENV_FILE:-${BASE_DIR}/env/compose.prod.env}"
BACKEND_ENV_FILE="${BACKEND_ENV_FILE:-${BASE_DIR}/env/backend.prod.env}"
RUNNER_ENV_FILE="${RUNNER_ENV_FILE:-${BASE_DIR}/env/runner.prod.env}"

INSTALL_RUNNER_SH="${OJ_INSTALL_RUNNER_SH:-${BASE_DIR}/deploy/scripts/install-runner.sh}"
INSTALL_STACK_SH="${OJ_INSTALL_STACK_SH:-${BASE_DIR}/deploy/scripts/install-stack.sh}"
STACK_CHECK_JS="${STACK_CHECK_JS:-${BASE_DIR}/deploy/scripts/oj-stack-check.js}"
CGROUP_ROOT="${CGROUP_ROOT:-/sys/fs/cgroup}"
BROKER_USER="${OJ_BROKER_USER:-oj-broker}"
BROKER_PROFILE="${OJ_BROKER_PROFILE:-azure-small}"
BACKEND_CONTAINER="${OJ_BACKEND_CONTAINER:-onlinejudge-backend-1}"
CADDY_CONTAINER="${OJ_CADDY_CONTAINER:-onlinejudge-caddy-1}"

EXPECTED_BACKEND_REPO="ghcr.io/aditya-ag7/onlinejudge-backend"
EXPECTED_RUNNER_REPO="ghcr.io/aditya-ag7/onlinejudge-runner"
SAFETY_MARGIN_KB=524288
PRE_PULL_HEADROOM_KB=1048576

OPERATION=""
SOURCE_REVISION=""
BACKEND_IMAGE=""
RUNNER_IMAGE=""
STAGED_DIR=""
EVIDENCE_FILE=""
VALIDATE_ONLY=0
APPROVE_PUBLIC=0
BACKUP_DIR=""
LOCK_ACQUIRED=0
IN_ROLLBACK=0

log() {
  printf '[deploy-release] %s\n' "$*"
}

die() {
  printf '[deploy-release] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  deploy-release.sh --operation <verify-private|activate-public|rollback> \
    [--source-revision <40-hex-sha>] \
    [--backend-image <ghcr.io/aditya-ag7/onlinejudge-backend@sha256:...>] \
    [--runner-image <ghcr.io/aditya-ag7/onlinejudge-runner@sha256:...>] \
    [--staged-dir <root-owned-staged-dir>] \
    [--evidence-file <root-owned-evidence-json>] \
    [--approve-public] [--validate-only] [--base-dir /opt/onlinejudge]

Operations:
  verify-private    Transactional candidate install with Caddy stopped and persistent public guard enabled
  activate-public   Verify candidate evidence, cleanly restart stack, and approve public Caddy traffic
  rollback          Roll back to the verified production release captured before the transaction
EOF
}

cleanup() {
  local rc=$?
  if [ "$LOCK_ACQUIRED" -eq 1 ]; then
    flock -u 7 >/dev/null 2>&1 || true
    exec 7>&- || true
    LOCK_ACQUIRED=0
  fi
  exit "$rc"
}
trap cleanup EXIT

refresh_paths() {
  COMPOSE_FILE="${OJ_COMPOSE_FILE:-${BASE_DIR}/docker-compose.prod.yml}"
  VERIFY_COMPOSE_FILE="${OJ_VERIFY_COMPOSE_FILE:-${BASE_DIR}/deploy/docker-compose.verify.yml}"
  COMPOSE_ENV_FILE="${COMPOSE_ENV_FILE:-${BASE_DIR}/env/compose.prod.env}"
  BACKEND_ENV_FILE="${BACKEND_ENV_FILE:-${BASE_DIR}/env/backend.prod.env}"
  RUNNER_ENV_FILE="${RUNNER_ENV_FILE:-${BASE_DIR}/env/runner.prod.env}"
  INSTALL_RUNNER_SH="${OJ_INSTALL_RUNNER_SH:-${BASE_DIR}/deploy/scripts/install-runner.sh}"
  INSTALL_STACK_SH="${OJ_INSTALL_STACK_SH:-${BASE_DIR}/deploy/scripts/install-stack.sh}"
  STACK_CHECK_JS="${STACK_CHECK_JS:-${BASE_DIR}/deploy/scripts/oj-stack-check.js}"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --operation)
      [ "$#" -ge 2 ] || die "--operation requires a value"
      OPERATION="$2"
      shift 2
      ;;
    --source-revision)
      [ "$#" -ge 2 ] || die "--source-revision requires a value"
      SOURCE_REVISION="$2"
      shift 2
      ;;
    --backend-image)
      [ "$#" -ge 2 ] || die "--backend-image requires a value"
      BACKEND_IMAGE="$2"
      shift 2
      ;;
    --runner-image)
      [ "$#" -ge 2 ] || die "--runner-image requires a value"
      RUNNER_IMAGE="$2"
      shift 2
      ;;
    --staged-dir)
      [ "$#" -ge 2 ] || die "--staged-dir requires a value"
      STAGED_DIR="${2%/}"
      shift 2
      ;;
    --evidence-file)
      [ "$#" -ge 2 ] || die "--evidence-file requires a value"
      EVIDENCE_FILE="$2"
      shift 2
      ;;
    --base-dir)
      [ "$#" -ge 2 ] || die "--base-dir requires a value"
      BASE_DIR="${2%/}"
      [ -n "$BASE_DIR" ] || BASE_DIR="/"
      refresh_paths
      shift 2
      ;;
    --systemd-dir)
      [ "$#" -ge 2 ] || die "--systemd-dir requires a value"
      SYSTEMD_DIR="${2%/}"
      [ -n "$SYSTEMD_DIR" ] || SYSTEMD_DIR="/"
      shift 2
      ;;
    --tmpfiles-dest)
      [ "$#" -ge 2 ] || die "--tmpfiles-dest requires a value"
      TMPFILES_DEST="$2"
      shift 2
      ;;
    --approve-public)
      APPROVE_PUBLIC=1
      shift
      ;;
    --validate-only|--dry-run)
      VALIDATE_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1"
      ;;
  esac
done

validate_backend_image_ref() {
  local ref="$1"
  [ -n "$ref" ] || die "Missing required --backend-image"
  if [[ "$ref" =~ [[:space:]] ]] || [[ "$ref" == *":latest" ]]; then
    die "--backend-image must be pinned by immutable SHA-256 digest (got: ${ref})"
  fi
  if [[ ! "$ref" =~ ^"${EXPECTED_BACKEND_REPO}"@sha256:[a-f0-9]{64}$ ]]; then
    die "Invalid --backend-image (expected ${EXPECTED_BACKEND_REPO}@sha256:<64-hex>, got: ${ref})"
  fi
}

validate_runner_image_ref() {
  local ref="$1"
  [ -n "$ref" ] || die "Missing required --runner-image"
  if [[ "$ref" =~ [[:space:]] ]] || [[ "$ref" == *":latest" ]]; then
    die "--runner-image must be pinned by immutable SHA-256 digest (got: ${ref})"
  fi
  if [[ ! "$ref" =~ ^"${EXPECTED_RUNNER_REPO}"@sha256:[a-f0-9]{64}$ ]]; then
    die "Invalid --runner-image (expected ${EXPECTED_RUNNER_REPO}@sha256:<64-hex>, got: ${ref})"
  fi
}

validate_inputs() {
  case "$OPERATION" in
    verify-private|activate-public|rollback) ;;
    *) die "Invalid or missing --operation (expected verify-private, activate-public, or rollback)" ;;
  esac

  if [ "$OPERATION" = "rollback" ]; then
    return 0
  fi

  if [[ ! "$SOURCE_REVISION" =~ ^[a-fA-F0-9]{40}$ ]]; then
    die "Invalid --source-revision (expected full 40-character hex commit SHA, got: ${SOURCE_REVISION:-empty})"
  fi

  validate_backend_image_ref "$BACKEND_IMAGE"
  validate_runner_image_ref "$RUNNER_IMAGE"

  if [ "$OPERATION" = "verify-private" ]; then
    [ -n "$STAGED_DIR" ] || die "Missing required --staged-dir for verify-private"
  fi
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

validate_staged_dir() {
  [ -n "$STAGED_DIR" ] || return 0
  [ -d "$STAGED_DIR" ] || die "Missing staged directory: ${STAGED_DIR}"
  verify_root_owned_nonwritable "$STAGED_DIR" "staged deployment directory" 0

  local rel_dir
  for rel_dir in deploy deploy/scripts deploy/systemd deploy/tmpfiles \
    deploy/systemd/onlinejudge-broker.service.d deploy/systemd/onlinejudge-runner.service.d \
    deploy/systemd/onlinejudge-caddy.service.d; do
    verify_root_owned_nonwritable "${STAGED_DIR}/${rel_dir}" "staged ${rel_dir}" 0
    [ -d "${STAGED_DIR}/${rel_dir}" ] || die "Invalid staged directory: ${rel_dir}"
  done
  local rel_path
  for rel_path in \
    "docker-compose.prod.yml" \
    "deploy/docker-compose.verify.yml" \
    "deploy/scripts/install-runner.sh" \
    "deploy/scripts/install-stack.sh" \
    "deploy/scripts/deploy-release.sh" \
    "deploy/scripts/oj-stack-ctl.sh" \
    "deploy/scripts/oj-stack-check.js" \
    "deploy/systemd/onlinejudge-stack.target" \
    "deploy/systemd/onlinejudge-preflight.service" \
    "deploy/systemd/onlinejudge-backend.service" \
    "deploy/systemd/onlinejudge-caddy.service" \
    "deploy/systemd/onlinejudge-broker.service" \
    "deploy/systemd/onlinejudge-runner.service" \
    "deploy/systemd/onlinejudge.slice" \
    "deploy/systemd/onlinejudge-broker.service.d/10-onlinejudge-stack.conf" \
    "deploy/systemd/onlinejudge-runner.service.d/10-onlinejudge-stack.conf" \
    "deploy/systemd/onlinejudge-caddy.service.d/10-public-activation-guard.conf" \
    "deploy/tmpfiles/onlinejudge-broker.conf"; do
    verify_root_owned_nonwritable "${STAGED_DIR}/${rel_path}" "staged ${rel_path}" 0
    [ -f "${STAGED_DIR}/${rel_path}" ] || die "Invalid staged file: ${rel_path}"
  done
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

update_compose_env_images() {
  local env_file="$1"
  local new_backend="$2"
  local new_runner="$3"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [filePath, backendImg, runnerImg] = process.argv.slice(1);
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    let sawBackend = false;
    let sawRunner = false;
    const out = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !line.includes("=")) return line;
      const key = line.slice(0, line.indexOf("=")).trim();
      if (key === "BACKEND_IMAGE") {
        sawBackend = true;
        return `BACKEND_IMAGE=${backendImg}`;
      }
      if (key === "RUNNER_IMAGE") {
        sawRunner = true;
        return `RUNNER_IMAGE=${runnerImg}`;
      }
      return line;
    });
    if (!sawBackend) out.push(`BACKEND_IMAGE=${backendImg}`);
    if (!sawRunner) out.push(`RUNNER_IMAGE=${runnerImg}`);
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, out.filter((l, i, a) => !(i === a.length - 1 && l === "")).join("\n") + "\n", { mode: 0o600 });
    fs.chownSync(tmp, 0, 0);
    fs.renameSync(tmp, filePath);
  ' "$env_file" "$new_backend" "$new_runner"
}

install_root_file() {
  local src="$1"
  local dest="$2"
  local mode="$3"
  [ -f "$src" ] && [ ! -L "$src" ] || die "Source must be a regular non-symlink file: ${src}"
  if [ -e "$dest" ] && [ "$src" -ef "$dest" ]; then
    chown root:root "$dest"
    chmod "$mode" "$dest"
  else
    local tmp_dest="${dest}.tmp.$$"
    install -o root -g root -m "$mode" "$src" "$tmp_dest" || return 1
    mv -Tf "$tmp_dest" "$dest"
  fi
}

acquire_deploy_lock() {
  mkdir -p "$(dirname "$DEPLOY_LOCK_FILE")"
  exec 7>"$DEPLOY_LOCK_FILE"
  flock -n 7 || die "Another release deployment is currently in progress (${DEPLOY_LOCK_FILE})"
  LOCK_ACQUIRED=1
}

get_avail_kb() {
  local out avail
  out="$(df -Pk "$BASE_DIR" 2>/dev/null)" || die "Failed to query disk capacity for ${BASE_DIR}"
  avail="$(printf '%s\n' "$out" | awk 'NR==2 {print $4}')"
  if [[ ! "$avail" =~ ^[0-9]+$ ]] || [ "$avail" -eq 0 ]; then
    die "Invalid or empty available disk space reported for ${BASE_DIR}: '${avail:-empty}'"
  fi
  printf '%s\n' "$avail"
}

get_current_release_kb() {
  local cur_dir="${1:-}"
  if [ -z "$cur_dir" ] || [ ! -d "$cur_dir" ]; then
    printf '0\n'
    return 0
  fi
  local out kb
  out="$(du -sk "$cur_dir" 2>/dev/null)" || die "Failed to calculate disk size of ${cur_dir}"
  kb="$(printf '%s\n' "$out" | awk '{print $1}')"
  if [[ ! "$kb" =~ ^[0-9]+$ ]]; then
    die "Malformed du output for ${cur_dir}: '${kb:-empty}'"
  fi
  printf '%s\n' "$kb"
}

verify_disk_capacity_pre_pull() {
  local current_release="$1"
  local avail_kb current_kb required_kb
  avail_kb="$(get_avail_kb)"
  current_kb="$(get_current_release_kb "$current_release")"
  required_kb=$((current_kb + PRE_PULL_HEADROOM_KB + SAFETY_MARGIN_KB))
  if [ "$avail_kb" -lt "$required_kb" ]; then
    die "Insufficient disk space before image pulls under ${BASE_DIR}: available=${avail_kb} KiB, required>=${required_kb} KiB"
  fi
}

verify_disk_capacity_post_pull() {
  local current_release="$1"
  local avail_kb current_kb b_bytes r_bytes candidate_kb required_kb
  avail_kb="$(get_avail_kb)"
  current_kb="$(get_current_release_kb "$current_release")"
  b_bytes="$(docker image inspect "$BACKEND_IMAGE" --format '{{.Size}}' 2>/dev/null || true)"
  r_bytes="$(docker image inspect "$RUNNER_IMAGE" --format '{{.Size}}' 2>/dev/null || true)"
  if [[ ! "$b_bytes" =~ ^[0-9]+$ ]] || [[ ! "$r_bytes" =~ ^[0-9]+$ ]] || [ "$b_bytes" -eq 0 ] || [ "$r_bytes" -eq 0 ]; then
    die "Failed to inspect valid image sizes after pull (backend='${b_bytes:-empty}', runner='${r_bytes:-empty}')"
  fi
  candidate_kb=$(( (b_bytes + r_bytes + 1023) / 1024 ))
  required_kb=$((candidate_kb + current_kb + SAFETY_MARGIN_KB))
  if [ "$avail_kb" -lt "$required_kb" ]; then
    die "Insufficient disk space after image pulls under ${BASE_DIR}: available=${avail_kb} KiB, required>=${required_kb} KiB (candidate=${candidate_kb} KiB, current=${current_kb} KiB, margin=${SAFETY_MARGIN_KB} KiB)"
  fi
}

validate_effective_compose_config() {
  local env_f="$1" prod_f="$2" verify_f="$3"
  docker compose --env-file "$env_f" -f "$prod_f" -f "$verify_f" config --format json 2>/dev/null |
    "$NODE_BIN" -e '
      const c = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const services = c.services || {};
      const b = services.backend;
      const ports = b && b.ports;
      if (!b || b.network_mode || b.restart !== "no" || !Array.isArray(ports) ||
          ports.length !== 1 || ports[0].host_ip !== "127.0.0.1" ||
          String(ports[0].published) !== "5000" || Number(ports[0].target) !== 5000 ||
          (ports[0].protocol || "tcp") !== "tcp") {
        console.error("Backend must publish exactly 127.0.0.1:5000:5000/tcp with restart=no");
        process.exit(1);
      }
      for (const [name, svc] of Object.entries(services)) {
        if (name === "backend") continue;
        if (svc.network_mode === "host" || (name !== "caddy" && (svc.ports || []).length)) process.exit(1);
        for (const p of svc.ports || []) {
          if (![80,443].includes(Number(p.target)) ||
              Number(p.published) !== Number(p.target)) process.exit(1);
        }
      }
    ' || { log "Effective compose port policy validation failed"; return 1; }
}

compute_effective_backend_config_hash() {
  local env_f="$1"
  local prod_f="$2"
  local verify_f="$3"
  local b_env_f="$4"
  local rendered b_env_hash
  rendered="$(docker compose --env-file "$env_f" -f "$prod_f" -f "$verify_f" config 2>/dev/null)" \
    || { log "Failed to render compose config for hash" >&2; return 1; }
  b_env_hash="$(sha256sum "$b_env_f" | awk '{print $1}')" || return 1
  printf '%s\n%s\n' "$rendered" "$b_env_hash" | sha256sum | awk '{print $1}'
}

verify_clean_host_and_broker() {
  local broker_bin="${BASE_DIR}/current/bin/oj-broker"
  [ -x "$broker_bin" ] || die "Missing oj-broker binary at ${broker_bin}"

  if [ -e "${BASE_DIR}/state/cleanup-failure.json" ] || [ -L "${BASE_DIR}/state/cleanup-failure.json" ]; then
    die "Latched cleanup-failure.json present; OPERATOR INTERVENTION REQUIRED"
  fi

  "$broker_bin" \
    --verify-clean-state \
    --state-root "${BASE_DIR}/state" \
    --broker-user "$BROKER_USER" \
    --profile "$BROKER_PROFILE" \
    || die "Broker CLEAN state verification failed; OPERATOR INTERVENTION REQUIRED"

  local leftover_ws
  leftover_ws="$(find "${BASE_DIR}/jobs" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')"
  if [ -n "$leftover_ws" ]; then
    die "Residual job workspace detected in ${BASE_DIR}/jobs (${leftover_ws}); OPERATOR INTERVENTION REQUIRED"
  fi

  if pgrep -x oj-broker >/dev/null 2>&1 || pgrep -x nsjail >/dev/null 2>&1; then
    die "Residual oj-broker or nsjail process detected; OPERATOR INTERVENTION REQUIRED"
  fi

  local job_cg_root="${CGROUP_ROOT}/onlinejudge.slice/onlinejudge-broker.service/oj-jobs"
  if [ -d "$job_cg_root" ]; then
    local rem_cg
    rem_cg="$(find "$job_cg_root" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')"
    if [ -n "$rem_cg" ]; then
      die "Residual job cgroup detected under ${job_cg_root}; OPERATOR INTERVENTION REQUIRED"
    fi
  fi

  local diag_cg
  diag_cg="$(find "$CGROUP_ROOT" -maxdepth 1 -name 'oj_compat_*' -print -quit 2>/dev/null)" || die "Cannot inspect diagnostic cgroups; OPERATOR INTERVENTION REQUIRED"
  if [ -n "$diag_cg" ]; then
    die "Residual diagnostic cgroup detected (${diag_cg}); OPERATOR INTERVENTION REQUIRED"
  fi
}

stop_all_stack_services_and_verify_clean() {
  log "Stopping all OnlineJudge stack services..."
  systemctl stop onlinejudge-stack.target || true
  systemctl stop \
    onlinejudge-caddy.service \
    onlinejudge-backend.service \
    onlinejudge-runner.service \
    onlinejudge-broker.service \
    onlinejudge-preflight.service 2>/dev/null || true

  local unit state
  for unit in \
    onlinejudge-caddy.service \
    onlinejudge-backend.service \
    onlinejudge-runner.service \
    onlinejudge-broker.service \
    onlinejudge-preflight.service; do
    state="$(systemctl show -p ActiveState --value "$unit" 2>/dev/null || printf 'unknown')"
    [ "$state" = "inactive" ] || die "Service ${unit} failed to stop (ActiveState=${state}); OPERATOR INTERVENTION REQUIRED"
  done

  local c c_state
  for c in "$BACKEND_CONTAINER" "$CADDY_CONTAINER"; do
    c_state="$(docker inspect --format '{{.State.Status}}' "$c" 2>/dev/null || printf 'missing')"
    case "$c_state" in
      exited|created) ;;
      *) die "Container ${c} is not stopped (state=${c_state}); OPERATOR INTERVENTION REQUIRED" ;;
    esac
  done

  verify_clean_host_and_broker
}

ensure_public_guard_installed() {
  local guard_src="${1:-${BASE_DIR}/deploy/systemd/onlinejudge-caddy.service.d/10-public-activation-guard.conf}"
  local guard_dest="${SYSTEMD_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf"
  install -d -o root -g root -m 0755 "${SYSTEMD_DIR}/onlinejudge-caddy.service.d"
  install_root_file "$guard_src" "$guard_dest" 0644
  systemctl daemon-reload
}

write_public_block_marker() {
  local reason="$1"
  install -d -o root -g root -m 0700 "${BASE_DIR}/deployments"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [dest, rev, bImg, rImg, reason] = process.argv.slice(1);
    fs.writeFileSync(dest, JSON.stringify({
      blocked: true,
      source_revision: rev,
      backend_image: bImg,
      runner_image: rImg,
      reason,
      created_at: new Date().toISOString(),
    }, null, 2) + "\n", { mode: 0o600 });
    fs.chownSync(dest, 0, 0);
  ' "${BASE_DIR}/deployments/public-activation.blocked" "$SOURCE_REVISION" "$BACKEND_IMAGE" "$RUNNER_IMAGE" "$reason"
}

write_active_tx_record() {
  local status="$1"
  local step="$2"
  local rb_release="$3"
  local orig_enabled="$4"
  install -d -o root -g root -m 0700 "${BASE_DIR}/deployments"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [dest, status, step, rev, bImg, rImg, rbRel, bkDir, origEn] = process.argv.slice(1);
    fs.writeFileSync(dest, JSON.stringify({
      status,
      step,
      source_revision: rev,
      backend_image: bImg,
      runner_image: rImg,
      rollback_release: rbRel,
      backup_dir: bkDir,
      original_stack_enabled: origEn,
      updated_at: new Date().toISOString(),
    }, null, 2) + "\n", { mode: 0o600 });
    fs.chownSync(dest, 0, 0);
  ' "${BASE_DIR}/deployments/active-transaction.json" "$status" "$step" "$SOURCE_REVISION" "$BACKEND_IMAGE" "$RUNNER_IMAGE" "$rb_release" "$BACKUP_DIR" "$orig_enabled"
}

create_transaction_backup() {
  local rb_release="$1"
  local rb_previous="$2"
  local rb_backend_img="$3"
  local rb_runner_img="$4"
  local rb_cfg_hash="$5"
  local orig_enabled="$6"

  BACKUP_DIR="${BASE_DIR}/backups/deploy-tx-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  install -d -o root -g root -m 0700 \
    "${BASE_DIR}/backups" \
    "$BACKUP_DIR" \
    "${BACKUP_DIR}/env" \
    "${BACKUP_DIR}/scripts" \
    "${BACKUP_DIR}/systemd" \
    "${BACKUP_DIR}/systemd/onlinejudge-broker.service.d" \
    "${BACKUP_DIR}/systemd/onlinejudge-runner.service.d" \
    "${BACKUP_DIR}/systemd/onlinejudge-caddy.service.d" \
    "${BACKUP_DIR}/tmpfiles" \
    "${BACKUP_DIR}/containers"

  cat > "${BACKUP_DIR}/transaction.env" <<EOF
ROLLBACK_RELEASE=${rb_release}
ROLLBACK_PREVIOUS=${rb_previous}
ROLLBACK_BACKEND_IMAGE=${rb_backend_img}
ROLLBACK_RUNNER_IMAGE=${rb_runner_img}
ROLLBACK_BACKEND_CONFIG_HASH=${rb_cfg_hash}
ORIGINAL_STACK_ENABLED=${orig_enabled}
CANDIDATE_SOURCE_REVISION=${SOURCE_REVISION}
CANDIDATE_BACKEND_IMAGE=${BACKEND_IMAGE}
CANDIDATE_RUNNER_IMAGE=${RUNNER_IMAGE}
EOF
  chmod 0600 "${BACKUP_DIR}/transaction.env"

  local f
  for f in compose.prod.env backend.prod.env runner.prod.env; do
    verify_root_owned_nonwritable "${BASE_DIR}/env/${f}" "env/${f}" 0
    cp -p "${BASE_DIR}/env/${f}" "${BACKUP_DIR}/env/${f}"
    chmod 0600 "${BACKUP_DIR}/env/${f}"
  done

  cp -p "$COMPOSE_FILE" "${BACKUP_DIR}/docker-compose.prod.yml"
  cp -p "$VERIFY_COMPOSE_FILE" "${BACKUP_DIR}/docker-compose.verify.yml"

  for f in RELEASE_METADATA manifest.json; do
    [ -f "${rb_release}/${f}" ] && cp -p "${rb_release}/${f}" "${BACKUP_DIR}/${f}"
  done

  for f in oj-stack-ctl.sh oj-stack-check.js install-stack.sh install-runner.sh deploy-release.sh run-host-native-compat.sh; do
    if [ -f "${BASE_DIR}/deploy/scripts/${f}" ]; then
      cp -p "${BASE_DIR}/deploy/scripts/${f}" "${BACKUP_DIR}/scripts/${f}"
    fi
  done

  for f in \
    onlinejudge-broker.service \
    onlinejudge-runner.service \
    onlinejudge.slice \
    onlinejudge-stack.target \
    onlinejudge-preflight.service \
    onlinejudge-backend.service \
    onlinejudge-caddy.service; do
    if [ -f "${SYSTEMD_DIR}/${f}" ]; then
      cp -p "${SYSTEMD_DIR}/${f}" "${BACKUP_DIR}/systemd/${f}"
    fi
  done

  local d
  for d in onlinejudge-broker.service.d onlinejudge-runner.service.d onlinejudge-caddy.service.d; do
    if [ -d "${SYSTEMD_DIR}/${d}" ]; then
      cp -a "${SYSTEMD_DIR}/${d}/." "${BACKUP_DIR}/systemd/${d}/"
    fi
  done

  if [ -f "$TMPFILES_DEST" ]; then
    cp -p "$TMPFILES_DEST" "${BACKUP_DIR}/tmpfiles/$(basename "$TMPFILES_DEST")"
  fi

  docker inspect "$BACKEND_CONTAINER" > "${BACKUP_DIR}/containers/backend.inspect.json"
  docker inspect "$CADDY_CONTAINER" > "${BACKUP_DIR}/containers/caddy.inspect.json"

  (cd "$BACKUP_DIR" && find . -type f ! -name 'checksums.sha256' -print0 | sort -z | xargs -0 sha256sum > "${BACKUP_DIR}/checksums.sha256")
  chmod 0600 "${BACKUP_DIR}/checksums.sha256"

  ln -sfn "$BACKUP_DIR" "${BASE_DIR}/backups/latest-tx"
  log "Created root-only transaction backup with checksums at ${BACKUP_DIR}"
}

restore_from_backup() {
  local tx_dir="$1"
  local checksum_file="${tx_dir}/checksums.sha256"
  [ -f "$checksum_file" ] || die "Missing checksums.sha256 in ${tx_dir}; OPERATOR INTERVENTION REQUIRED"
  (cd "$tx_dir" && sha256sum -c "$checksum_file" >/dev/null 2>&1) \
    || die "Transaction backup checksum verification failed in ${tx_dir}; OPERATOR INTERVENTION REQUIRED"

  local f
  for f in compose.prod.env backend.prod.env runner.prod.env; do
    [ -f "${tx_dir}/env/${f}" ] || die "Missing backed up env/${f}; OPERATOR INTERVENTION REQUIRED"
    install_root_file "${tx_dir}/env/${f}" "${BASE_DIR}/env/${f}" 0600
  done

  install_root_file "${tx_dir}/docker-compose.prod.yml" "$COMPOSE_FILE" 0644
  install_root_file "${tx_dir}/docker-compose.verify.yml" "$VERIFY_COMPOSE_FILE" 0644

  for f in oj-stack-ctl.sh oj-stack-check.js install-stack.sh install-runner.sh run-host-native-compat.sh; do
    if [ -f "${tx_dir}/scripts/${f}" ]; then
      install_root_file "${tx_dir}/scripts/${f}" "${BASE_DIR}/deploy/scripts/${f}" 0750
    fi
  done

  for f in \
    onlinejudge-broker.service \
    onlinejudge-runner.service \
    onlinejudge.slice \
    onlinejudge-stack.target \
    onlinejudge-preflight.service \
    onlinejudge-backend.service \
    onlinejudge-caddy.service; do
    if [ -f "${tx_dir}/systemd/${f}" ]; then
      install_root_file "${tx_dir}/systemd/${f}" "${SYSTEMD_DIR}/${f}" 0644
    fi
  done

  local d conf
  for d in onlinejudge-broker.service.d onlinejudge-runner.service.d onlinejudge-caddy.service.d; do
    if [ -d "${tx_dir}/systemd/${d}" ]; then
      install -d -o root -g root -m 0755 "${SYSTEMD_DIR}/${d}"
      while IFS= read -r conf; do
        [ -f "$conf" ] && install_root_file "$conf" "${SYSTEMD_DIR}/${d}/$(basename "$conf")" 0644
      done < <(find "${tx_dir}/systemd/${d}" -maxdepth 1 -type f 2>/dev/null)
    fi
  done

  local tf_bak="${tx_dir}/tmpfiles/$(basename "$TMPFILES_DEST")"
  if [ -f "$tf_bak" ]; then
    install_root_file "$tf_bak" "$TMPFILES_DEST" 0644
  fi

  systemctl daemon-reload
}

perform_rollback() {
  if [ "$IN_ROLLBACK" -eq 1 ]; then
    die "Recursive rollback prevented; OPERATOR INTERVENTION REQUIRED"
  fi
  IN_ROLLBACK=1

  local tx_dir="$BACKUP_DIR"
  if [ -z "$tx_dir" ] && [ -e "${BASE_DIR}/deployments/active-transaction.json" ]; then
    verify_root_owned_nonwritable "${BASE_DIR}/deployments/active-transaction.json" "active transaction record" 0
    tx_dir="$("$NODE_BIN" -e 'const t=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));if(typeof t.backup_dir!=="string"||!t.backup_dir)process.exit(1);console.log(t.backup_dir)' "${BASE_DIR}/deployments/active-transaction.json")" ||
      die "Cannot resolve active transaction backup; OPERATOR INTERVENTION REQUIRED"
  fi
  tx_dir="${tx_dir:-${BASE_DIR}/backups/latest-tx}"
  [ -d "$tx_dir" ] || die "Missing rollback transaction backup at ${tx_dir}; OPERATOR INTERVENTION REQUIRED"
  tx_dir="$(readlink -f "$tx_dir")"
  [[ "$tx_dir" == "${BASE_DIR}/backups/deploy-tx-"* ]] || die "Invalid rollback backup path; OPERATOR INTERVENTION REQUIRED"
  BACKUP_DIR="$tx_dir"
  verify_root_owned_nonwritable "$tx_dir" "rollback backup directory" 0
  verify_root_owned_nonwritable "${tx_dir}/checksums.sha256" "rollback checksums" 0
  (cd "$tx_dir" && sha256sum -c checksums.sha256 >/dev/null 2>&1) ||
    die "Transaction backup checksum verification failed; OPERATOR INTERVENTION REQUIRED"
  local tx_file="${tx_dir}/transaction.env"
  [ -f "$tx_file" ] || die "Missing transaction.env in ${tx_dir}; OPERATOR INTERVENTION REQUIRED"

  local rb_release rb_backend_img rb_cfg_hash orig_enabled
  rb_release="$(read_env_var "$tx_file" "ROLLBACK_RELEASE")"
  rb_backend_img="$(read_env_var "$tx_file" "ROLLBACK_BACKEND_IMAGE")"
  rb_cfg_hash="$(read_env_var "$tx_file" "ROLLBACK_BACKEND_CONFIG_HASH")"
  orig_enabled="$(read_env_var "$tx_file" "ORIGINAL_STACK_ENABLED" || printf 'disabled')"

  [[ "$rb_release" == "${BASE_DIR}/releases/"* ]] && [ -d "$rb_release" ] ||
    die "Invalid captured rollback release; OPERATOR INTERVENTION REQUIRED"
  # Explicit rollback must also block boot/public activation before any mutation.
  local guard_dest="${SYSTEMD_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf"
  verify_root_owned_nonwritable "$guard_dest" "installed public activation guard" 0
  write_public_block_marker "Rollback in progress"
  write_active_tx_record "rollback_in_progress" "rollback" "$rb_release" "$orig_enabled"
  systemctl disable onlinejudge-stack.target >/dev/null ||
    die "Cannot disable stack boot activation; OPERATOR INTERVENTION REQUIRED"
  log "Initiating controlled rollback to ${rb_release}..."
  stop_all_stack_services_and_verify_clean

  local cur_release prev_release
  cur_release="$(readlink -f "${BASE_DIR}/current" || true)"
  if [ "$cur_release" != "$rb_release" ]; then
    prev_release="$(readlink -f "${BASE_DIR}/previous" || true)"
    if [ "$prev_release" != "$rb_release" ]; then
      die "Cannot invoke --rollback: previous symlink (${prev_release:-none}) does not match captured rollback release (${rb_release}); OPERATOR INTERVENTION REQUIRED"
    fi
    # The native rollback verifies old unit hashes when --skip-unit-install is used.
    # Restore the captured configuration first, while the guard is still active.
    restore_from_backup "$tx_dir"
    "$INSTALL_RUNNER_SH" --rollback --base-dir "$BASE_DIR" --skip-unit-install \
      || die "Native --rollback failed; OPERATOR INTERVENTION REQUIRED"
    local after_rb
    after_rb="$(readlink -f "${BASE_DIR}/current" || true)"
    [ "$after_rb" = "$rb_release" ] || die "Rollback pointer mismatch after --rollback; OPERATOR INTERVENTION REQUIRED"
  else
    restore_from_backup "$tx_dir"
  fi

  validate_effective_compose_config "$COMPOSE_ENV_FILE" "$COMPOSE_FILE" "$VERIFY_COMPOSE_FILE" ||
    die "Restored Compose configuration invalid; OPERATOR INTERVENTION REQUIRED"
  # Compare to recorded configuration, then recreate even if image stayed the same.
  local restored_hash
  restored_hash="$(compute_effective_backend_config_hash "$COMPOSE_ENV_FILE" "$COMPOSE_FILE" "$VERIFY_COMPOSE_FILE" "$BACKEND_ENV_FILE")"
  [ "$restored_hash" = "$rb_cfg_hash" ] ||
    die "Restored configuration differs from captured baseline; OPERATOR INTERVENTION REQUIRED"
  docker compose --env-file "$COMPOSE_ENV_FILE" -f "$COMPOSE_FILE" -f "$VERIFY_COMPOSE_FILE" up --no-start --no-deps --force-recreate backend ||
    die "Failed restoring original backend container; OPERATOR INTERVENTION REQUIRED"
  [ "$(docker inspect --format '{{.Config.Image}}' "$BACKEND_CONTAINER")" = "$rb_backend_img" ] ||
    die "Rollback backend image mismatch; OPERATOR INTERVENTION REQUIRED"

  rm -f "${BASE_DIR}/deployments/public-activation.blocked"
  if ! systemctl start onlinejudge-stack.target || ! "$NODE_BIN" "$STACK_CHECK_JS" backend-health; then
    write_public_block_marker "Rollback startup failed"
    systemctl stop onlinejudge-caddy.service onlinejudge-stack.target || true
    systemctl disable onlinejudge-stack.target >/dev/null 2>&1 || true
    die "Rollback stack startup failed; public guard re-enabled; OPERATOR INTERVENTION REQUIRED"
  fi

  local c_active
  c_active="$(systemctl show -p ActiveState --value onlinejudge-caddy.service 2>/dev/null || printf 'unknown')"
  if [ "$c_active" != "active" ]; then
    write_public_block_marker "Rollback Caddy verification failed"
    systemctl stop onlinejudge-caddy.service onlinejudge-stack.target || true
    systemctl disable onlinejudge-stack.target >/dev/null 2>&1 || true
    die "Rollback Caddy service is not active (${c_active}); OPERATOR INTERVENTION REQUIRED"
  fi

  if [ "$orig_enabled" = "enabled" ]; then
    systemctl enable onlinejudge-stack.target >/dev/null ||
      die "Rollback healthy but boot enablement restoration failed; OPERATOR INTERVENTION REQUIRED"
  fi
  rm -f "${BASE_DIR}/deployments/pending-candidate.json" "${BASE_DIR}/deployments/active-transaction.json"
  log "Rollback to ${rb_release} completed and verified healthy"
}

handle_tx_failure() {
  local failed_step="$1"
  local rb_release="${ROLLBACK_RELEASE:-unknown}"
  local orig_en="${ORIGINAL_STACK_ENABLED:-disabled}"
  log "Transaction failed at step '${failed_step}'; preserving public guard and initiating rollback..."
  write_public_block_marker "Failed step: ${failed_step}"
  systemctl disable onlinejudge-stack.target >/dev/null 2>&1 || true
  write_active_tx_record "failed" "$failed_step" "$rb_release" "$orig_en"
  perform_rollback
  exit 1
}

pull_and_verify_candidate_images() {
  local img arch rev
  for img in "$BACKEND_IMAGE" "$RUNNER_IMAGE"; do
    log "Pulling candidate image ${img}..."
    docker pull --platform=linux/amd64 "$img" >/dev/null

    arch="$(docker image inspect "$img" --format '{{.Os}}/{{.Architecture}}')"
    [ "$arch" = "linux/amd64" ] || die "Image architecture mismatch for ${img}: ${arch}"

    rev="$(docker image inspect "$img" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
    [ "$rev" = "$SOURCE_REVISION" ] || die "Image provenance mismatch for ${img}: expected revision ${SOURCE_REVISION}, got ${rev:-none}"
  done
}

validate_verification_evidence() {
  local ev_file="$1"
  verify_root_owned_nonwritable "$ev_file" "candidate verification evidence" 0
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [p, rev, bImg, rImg] = process.argv.slice(1);
    const ev = JSON.parse(fs.readFileSync(p, "utf8"));
    if (ev.source_revision !== rev || ev.backend_image !== bImg || ev.runner_image !== rImg) {
      console.error("Evidence revision/image mismatch");
      process.exit(1);
    }
    const req = [
      ["runtime_compat_verified", "runtime_compat_ref"],
      ["security_verified", "security_ref"],
      ["backend_execution_verified", "backend_execution_ref"],
    ];
    for (const [flagKey, refKey] of req) {
      if (ev[flagKey] !== true || typeof ev[refKey] !== "string" || ev[refKey].trim().length === 0) {
        console.error(`Missing required verification evidence: ${flagKey}/${refKey}`);
        process.exit(1);
      }
    }
  ' "$ev_file" "$SOURCE_REVISION" "$BACKEND_IMAGE" "$RUNNER_IMAGE" \
    || die "Candidate verification evidence check failed (${ev_file})"
}

validate_inputs
if [ "$OPERATION" = "verify-private" ] || [ -n "$STAGED_DIR" ]; then
  validate_staged_dir
fi

if [ "$VALIDATE_ONLY" -eq 1 ]; then
  if [ "$OPERATION" = "verify-private" ]; then
    "$INSTALL_RUNNER_SH" \
      --image "$RUNNER_IMAGE" \
      --backend-image "$BACKEND_IMAGE" \
      --source-revision "$SOURCE_REVISION" \
      --base-dir "$BASE_DIR" \
      --unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-runner.service" \
      --broker-unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-broker.service" \
      --slice-src "${STAGED_DIR}/deploy/systemd/onlinejudge.slice" \
      --tmpfiles-src "${STAGED_DIR}/deploy/tmpfiles/onlinejudge-broker.conf" \
      --validate-only
    "${STAGED_DIR}/deploy/scripts/install-stack.sh" --base-dir "$BASE_DIR" --systemd-dir "$SYSTEMD_DIR" --validate-only
  elif [ "$OPERATION" = "activate-public" ]; then
    [ "$APPROVE_PUBLIC" -eq 1 ] || die "activate-public requires --approve-public"
    local_ev="${EVIDENCE_FILE:-${BASE_DIR}/deployments/candidate-evidence.json}"
    validate_verification_evidence "$local_ev"
  fi
  log "Validation passed (operation=${OPERATION})"
  exit 0
fi

[ "$(uname -s)" = "Linux" ] || die "Deployment requires Linux"
[ "${EUID:-$(id -u)}" -eq 0 ] || die "Must run as root"

acquire_deploy_lock

if [ "$OPERATION" = "rollback" ]; then
  perform_rollback
  exit 0
fi

if [ "$OPERATION" = "activate-public" ]; then
  [ "$APPROVE_PUBLIC" -eq 1 ] || die "activate-public requires explicit --approve-public"
  pending_file="${BASE_DIR}/deployments/pending-candidate.json"
  [ -f "${BASE_DIR}/deployments/public-activation.blocked" ] || die "Missing public activation guard marker; OPERATOR INTERVENTION REQUIRED"
  verify_root_owned_nonwritable "$pending_file" "pending candidate record" 0

  ev_file="${EVIDENCE_FILE:-${BASE_DIR}/deployments/candidate-evidence.json}"
  validate_verification_evidence "$ev_file"

  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [p, rev, bImg, rImg] = process.argv.slice(1);
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    if (
      data.staged !== true ||
      data.health_verified !== true ||
      data.public_approved !== false ||
      data.source_revision !== rev ||
      data.backend_image !== bImg ||
      data.runner_image !== rImg ||
      typeof data.installed_release_path !== "string" ||
      typeof data.transaction_backup_dir !== "string"
    ) {
      process.exit(1);
    }
  ' "$pending_file" "$SOURCE_REVISION" "$BACKEND_IMAGE" "$RUNNER_IMAGE" \
    || die "Pending candidate record invalid or mismatched (${pending_file})"

  BACKUP_DIR="$("$NODE_BIN" -e 'const fs=require("node:fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).transaction_backup_dir);' "$pending_file")"
  EXPECTED_REL="$("$NODE_BIN" -e 'const fs=require("node:fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).installed_release_path);' "$pending_file")"
  ROLLBACK_RELEASE="$("$NODE_BIN" -e 'const fs=require("node:fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).rollback_release);' "$pending_file")"
  ORIGINAL_STACK_ENABLED="$("$NODE_BIN" -e 'const fs=require("node:fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).original_stack_enabled || "disabled");' "$pending_file")"

  verify_root_owned_nonwritable "${BASE_DIR}/deployments/active-transaction.json" "active transaction record" 0
  "$NODE_BIN" -e '
    const fs=require("node:fs");
    const [activeFile,pendingFile]=process.argv.slice(1);
    const a=JSON.parse(fs.readFileSync(activeFile,"utf8"));
    const p=JSON.parse(fs.readFileSync(pendingFile,"utf8"));
    if (a.status !== "staged_pending_approval" || a.backup_dir !== p.transaction_backup_dir ||
        a.source_revision !== p.source_revision || a.backend_image !== p.backend_image ||
        a.runner_image !== p.runner_image) process.exit(1);
  ' "${BASE_DIR}/deployments/active-transaction.json" "$pending_file" || die "Active transaction does not match staged candidate"

  # Recheck installed release, container image, and env references
  ACTUAL_REL="$(readlink -f "${BASE_DIR}/current" || true)"
  [ "$ACTUAL_REL" = "$EXPECTED_REL" ] || die "Installed release (${ACTUAL_REL}) does not match staged candidate (${EXPECTED_REL})"
  "${ACTUAL_REL}/bin/oj-broker" --verify-release --release-root "${BASE_DIR}/releases" --release-id "$(basename "$ACTUAL_REL")" >/dev/null \
    || die "Candidate native release verification failed prior to public activation"

  [ "$(read_env_var "${ACTUAL_REL}/RELEASE_METADATA" "RUNNER_IMAGE")" = "$RUNNER_IMAGE" ] || die "Candidate native runner image mismatch"
  [ "$(read_env_var "${ACTUAL_REL}/RELEASE_METADATA" "RUNNER_SOURCE_REVISION")" = "$SOURCE_REVISION" ] || die "Candidate native source revision mismatch"
  [ "$(read_env_var "${ACTUAL_REL}/RELEASE_METADATA" "EXPECTED_BACKEND_IMAGE")" = "$BACKEND_IMAGE" ] || die "Candidate native backend pairing mismatch"

  ACTUAL_B_IMG="$(docker inspect --format '{{.Config.Image}}' "$BACKEND_CONTAINER")"
  [ "$ACTUAL_B_IMG" = "$BACKEND_IMAGE" ] || die "Backend container image (${ACTUAL_B_IMG}) does not match candidate (${BACKEND_IMAGE})"
  [ "$(read_env_var "$COMPOSE_ENV_FILE" "BACKEND_IMAGE")" = "$BACKEND_IMAGE" ] || die "compose.prod.env BACKEND_IMAGE mismatch"
  [ "$(read_env_var "$COMPOSE_ENV_FILE" "RUNNER_IMAGE")" = "$RUNNER_IMAGE" ] || die "compose.prod.env RUNNER_IMAGE mismatch"

  # Check recorded candidate checksums
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const pending = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const [fPath, expHash] of Object.entries(pending.candidate_checksums || {})) {
      const actual = crypto.createHash("sha256").update(fs.readFileSync(fPath)).digest("hex");
      if (actual !== expHash) {
        console.error(`Checksum drift detected on ${fPath}`);
        process.exit(1);
      }
    }
  ' "$pending_file" || die "Candidate configuration checksum drift detected; re-run verify-private"

  if ! stop_all_stack_services_and_verify_clean; then
    handle_tx_failure "activate_public_clean_stop"
  fi

  # Keep explicit operator evidence with the transaction before allowing public traffic.
  install_root_file "$ev_file" "${BACKUP_DIR}/public-approval-evidence.json" 0600 || handle_tx_failure "save_public_evidence"
  write_active_tx_record "approved" "activate_public_start" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
  rm -f "${BASE_DIR}/deployments/public-activation.blocked"
  if ! systemctl start onlinejudge-stack.target || ! "$NODE_BIN" "$STACK_CHECK_JS" backend-health; then
    handle_tx_failure "activate_public_start"
  fi

  c_state="$(systemctl show -p ActiveState --value onlinejudge-caddy.service 2>/dev/null || printf 'unknown')"
  if [ "$c_state" != "active" ]; then
    handle_tx_failure "activate_public_caddy_check"
  fi

  if [ "$ORIGINAL_STACK_ENABLED" = "enabled" ]; then
    systemctl enable onlinejudge-stack.target >/dev/null || handle_tx_failure "activate_public_enable"
  fi
  rm -f "$pending_file" "${BASE_DIR}/deployments/active-transaction.json"
  log "Public activation completed and approved for revision ${SOURCE_REVISION}"
  exit 0
fi

# verify-private: Reject starting a second transaction while an unfinished one exists
for marker in \
  "${BASE_DIR}/deployments/active-transaction.json" \
  "${BASE_DIR}/deployments/pending-candidate.json" \
  "${BASE_DIR}/deployments/public-activation.blocked"; do
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    die "Unfinished deployment transaction detected (${marker}); complete activate-public or rollback first"
  fi
done

# Pre-downtime verification
systemctl is-active --quiet onlinejudge-stack.target || die "Current stack is not active; refusing deployment"
"$NODE_BIN" "$STACK_CHECK_JS" backend-health || die "Current backend health check failed; refusing deployment"

for c in "$BACKEND_CONTAINER" "$CADDY_CONTAINER"; do
  rp="$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$c" 2>/dev/null || true)"
  [ "$rp" = "no" ] || die "Container ${c} must have restart=no before deployment (found '${rp}')"
done

ROLLBACK_RELEASE="$(readlink -f "${BASE_DIR}/current" || true)"
[ -n "$ROLLBACK_RELEASE" ] && [ -d "$ROLLBACK_RELEASE" ] || die "Unable to resolve current verified release"
ROLLBACK_PREVIOUS="$(readlink -f "${BASE_DIR}/previous" 2>/dev/null || printf 'none')"
ROLLBACK_BACKEND_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$BACKEND_CONTAINER")"
ROLLBACK_RUNNER_IMAGE="$(read_env_var "${ROLLBACK_RELEASE}/RELEASE_METADATA" "RUNNER_IMAGE")"
validate_backend_image_ref "$ROLLBACK_BACKEND_IMAGE"
validate_runner_image_ref "$ROLLBACK_RUNNER_IMAGE"
"${ROLLBACK_RELEASE}/bin/oj-broker" --verify-release --release-root "${BASE_DIR}/releases" --release-id "$(basename "$ROLLBACK_RELEASE")" >/dev/null ||
  die "Current native release integrity verification failed"

exp_meta_backend="$(read_env_var "${ROLLBACK_RELEASE}/RELEASE_METADATA" "EXPECTED_BACKEND_IMAGE")"
if [ "$exp_meta_backend" != "$ROLLBACK_BACKEND_IMAGE" ]; then
  die "Running backend image (${ROLLBACK_BACKEND_IMAGE}) disagrees with release metadata (${exp_meta_backend})"
fi
env_cur_backend="$(read_env_var "$COMPOSE_ENV_FILE" "BACKEND_IMAGE" || true)"
env_cur_runner="$(read_env_var "$COMPOSE_ENV_FILE" "RUNNER_IMAGE" || true)"
if [ "$env_cur_backend" != "$ROLLBACK_BACKEND_IMAGE" ] || [ "$env_cur_runner" != "$ROLLBACK_RUNNER_IMAGE" ]; then
  die "compose.prod.env image references disagree with active release/container baseline"
fi

ROLLBACK_BACKEND_CONFIG_HASH="$(compute_effective_backend_config_hash "$COMPOSE_ENV_FILE" "$COMPOSE_FILE" "$VERIFY_COMPOSE_FILE" "$BACKEND_ENV_FILE")"
ORIGINAL_STACK_ENABLED="$(systemctl is-enabled onlinejudge-stack.target 2>/dev/null || true)"
case "$ORIGINAL_STACK_ENABLED" in enabled|disabled) ;; *) die "Unknown stack enablement state";; esac

verify_disk_capacity_pre_pull "$ROLLBACK_RELEASE"
pull_and_verify_candidate_images
verify_disk_capacity_post_pull "$ROLLBACK_RELEASE"

# Validate candidate installers before downtime
"$INSTALL_RUNNER_SH" \
  --image "$RUNNER_IMAGE" \
  --backend-image "$BACKEND_IMAGE" \
  --source-revision "$SOURCE_REVISION" \
  --base-dir "$BASE_DIR" \
  --unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-runner.service" \
  --broker-unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-broker.service" \
  --slice-src "${STAGED_DIR}/deploy/systemd/onlinejudge.slice" \
  --tmpfiles-src "${STAGED_DIR}/deploy/tmpfiles/onlinejudge-broker.conf" \
  --validate-only
"${STAGED_DIR}/deploy/scripts/install-stack.sh" --base-dir "$BASE_DIR" --systemd-dir "$SYSTEMD_DIR" --validate-only

# Protected transaction record, persistent guard, and backup BEFORE stopping production
create_transaction_backup "$ROLLBACK_RELEASE" "$ROLLBACK_PREVIOUS" "$ROLLBACK_BACKEND_IMAGE" "$ROLLBACK_RUNNER_IMAGE" "$ROLLBACK_BACKEND_CONFIG_HASH" "$ORIGINAL_STACK_ENABLED"
ensure_public_guard_installed "${STAGED_DIR}/deploy/systemd/onlinejudge-caddy.service.d/10-public-activation-guard.conf"
write_public_block_marker "Candidate verify-private transaction in progress"
write_active_tx_record "in_progress" "pre_stop" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
systemctl disable onlinejudge-stack.target >/dev/null || die "Cannot disable stack boot activation; OPERATOR INTERVENTION REQUIRED"

# Stop stack and verify clean state
if ! stop_all_stack_services_and_verify_clean; then
  write_active_tx_record "failed" "clean_stop" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
  die "Pre-mutation clean state verification failed; public guard remains active; OPERATOR INTERVENTION REQUIRED"
fi

write_active_tx_record "in_progress" "install_runner" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! "$INSTALL_RUNNER_SH" \
  --image "$RUNNER_IMAGE" \
  --backend-image "$BACKEND_IMAGE" \
  --source-revision "$SOURCE_REVISION" \
  --base-dir "$BASE_DIR" \
  --unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-runner.service" \
  --broker-unit-src "${STAGED_DIR}/deploy/systemd/onlinejudge-broker.service" \
  --slice-src "${STAGED_DIR}/deploy/systemd/onlinejudge.slice" \
  --tmpfiles-src "${STAGED_DIR}/deploy/tmpfiles/onlinejudge-broker.conf"; then
  handle_tx_failure "install_runner"
fi

write_active_tx_record "in_progress" "update_env" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! update_compose_env_images "$COMPOSE_ENV_FILE" "$BACKEND_IMAGE" "$RUNNER_IMAGE"; then
  handle_tx_failure "update_env"
fi

write_active_tx_record "in_progress" "install_compose" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! install_root_file "${STAGED_DIR}/docker-compose.prod.yml" "$COMPOSE_FILE" 0644 || \
   ! install_root_file "${STAGED_DIR}/deploy/docker-compose.verify.yml" "$VERIFY_COMPOSE_FILE" 0644; then
  handle_tx_failure "install_compose"
fi

write_active_tx_record "in_progress" "install_stack" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! "${STAGED_DIR}/deploy/scripts/install-stack.sh" --base-dir "$BASE_DIR" --systemd-dir "$SYSTEMD_DIR" --skip-deploy-script; then
  handle_tx_failure "install_stack"
fi

write_active_tx_record "in_progress" "recreate_backend" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! validate_effective_compose_config "$COMPOSE_ENV_FILE" "$COMPOSE_FILE" "$VERIFY_COMPOSE_FILE"; then
  handle_tx_failure "validate_compose_config"
fi
CANDIDATE_CONFIG_HASH="$(compute_effective_backend_config_hash "$COMPOSE_ENV_FILE" "$COMPOSE_FILE" "$VERIFY_COMPOSE_FILE" "$BACKEND_ENV_FILE")" || handle_tx_failure "candidate_config_hash"
if [ "$ROLLBACK_BACKEND_IMAGE" != "$BACKEND_IMAGE" ] || [ "$ROLLBACK_BACKEND_CONFIG_HASH" != "$CANDIDATE_CONFIG_HASH" ]; then
  if ! docker compose --env-file "$COMPOSE_ENV_FILE" -f "$COMPOSE_FILE" -f "$VERIFY_COMPOSE_FILE" up --no-start --no-deps backend; then
    handle_tx_failure "recreate_backend"
  fi
fi

write_active_tx_record "in_progress" "private_start" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
if ! systemctl start onlinejudge-backend.service || ! "$NODE_BIN" "$STACK_CHECK_JS" backend-health; then
  handle_tx_failure "private_start"
fi

c_state="$(systemctl show -p ActiveState --value onlinejudge-caddy.service 2>/dev/null || printf 'inactive')"
if [ "$c_state" != "inactive" ]; then
  handle_tx_failure "caddy_must_stay_stopped"
fi

INSTALLED_RELEASE_PATH="$(readlink -f "${BASE_DIR}/current")"
if ! "$NODE_BIN" -e '
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const [out, rev, bImg, rImg, instRel, bkDir, rbRel, rbBImg, rbRImg, origEn, cEnv, cProd, cVerify, relMeta, bEnv, rEnv] = process.argv.slice(1);
  const hashFile = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const checksums = {};
  for (const p of [cEnv, cProd, cVerify, relMeta, bEnv, rEnv]) {
    checksums[p] = hashFile(p);
  }
  fs.writeFileSync(out, JSON.stringify({
    staged: true,
    health_verified: true,
    public_approved: false,
    source_revision: rev,
    backend_image: bImg,
    runner_image: rImg,
    installed_release_path: instRel,
    transaction_backup_dir: bkDir,
    rollback_release: rbRel,
    rollback_backend_image: rbBImg,
    rollback_runner_image: rbRImg,
    original_stack_enabled: origEn,
    candidate_checksums: checksums,
    staged_at: new Date().toISOString(),
  }, null, 2) + "\n", { mode: 0o600 });
  fs.chownSync(out, 0, 0);
' \
  "${BASE_DIR}/deployments/pending-candidate.json" \
  "$SOURCE_REVISION" \
  "$BACKEND_IMAGE" \
  "$RUNNER_IMAGE" \
  "$INSTALLED_RELEASE_PATH" \
  "$BACKUP_DIR" \
  "$ROLLBACK_RELEASE" \
  "$ROLLBACK_BACKEND_IMAGE" \
  "$ROLLBACK_RUNNER_IMAGE" \
  "$ORIGINAL_STACK_ENABLED" \
  "$COMPOSE_ENV_FILE" \
  "$COMPOSE_FILE" \
  "$VERIFY_COMPOSE_FILE" \
  "${INSTALLED_RELEASE_PATH}/RELEASE_METADATA" "$BACKEND_ENV_FILE" "$RUNNER_ENV_FILE"; then
  handle_tx_failure "record_pending_candidate"
fi

write_active_tx_record "staged_pending_approval" "verify_private_complete" "$ROLLBACK_RELEASE" "$ORIGINAL_STACK_ENABLED"
log "Candidate staged and privately verified (public_approved=false; Caddy blocked until activate-public --approve-public with verification evidence)"
