#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

BASE_DIR="/opt/onlinejudge"
SYSTEMD_DIR="/etc/systemd/system"
DEPLOY_LOCK_FILE="${OJ_RELEASE_DEPLOY_LOCK:-/run/lock/onlinejudge-release-deploy.lock}"
VALIDATE_ONLY=0
SKIP_DAEMON_RELOAD=0
SKIP_DEPLOY_SCRIPT=0

log() {
  printf '[install-stack] %s\n' "$*"
}

die() {
  printf '[install-stack] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage:
  install-stack.sh [--base-dir /opt/onlinejudge] [--systemd-dir /etc/systemd/system] [--skip-daemon-reload] [--skip-deploy-script] [--validate-only]

Options:
  --base-dir <path>      Target OnlineJudge installation root (default: /opt/onlinejudge)
  --systemd-dir <path>   Target systemd unit directory (default: /etc/systemd/system)
  --skip-daemon-reload   Do not run systemctl daemon-reload or verify loaded units
  --skip-deploy-script   Do not overwrite deploy-release.sh (used during an active deploy transaction)
  --validate-only        Validate source templates and scripts without mutating the host
  -h, --help             Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --base-dir)
      [ "$#" -ge 2 ] || die "--base-dir requires a value"
      BASE_DIR="${2%/}"
      [ -n "$BASE_DIR" ] || BASE_DIR="/"
      shift 2
      ;;
    --systemd-dir)
      [ "$#" -ge 2 ] || die "--systemd-dir requires a value"
      SYSTEMD_DIR="${2%/}"
      [ -n "$SYSTEMD_DIR" ] || SYSTEMD_DIR="/"
      shift 2
      ;;
    --skip-daemon-reload)
      SKIP_DAEMON_RELOAD=1
      shift
      ;;
    --skip-deploy-script)
      SKIP_DEPLOY_SCRIPT=1
      shift
      ;;
    --validate-only)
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

SRC_CTL="${DEPLOY_DIR}/scripts/oj-stack-ctl.sh"
SRC_CHECK="${DEPLOY_DIR}/scripts/oj-stack-check.js"
SRC_DEPLOY="${DEPLOY_DIR}/scripts/deploy-release.sh"
SRC_VERIFY_COMPOSE="${DEPLOY_DIR}/docker-compose.verify.yml"
SRC_TARGET="${DEPLOY_DIR}/systemd/onlinejudge-stack.target"
SRC_PREFLIGHT="${DEPLOY_DIR}/systemd/onlinejudge-preflight.service"
SRC_BACKEND="${DEPLOY_DIR}/systemd/onlinejudge-backend.service"
SRC_CADDY="${DEPLOY_DIR}/systemd/onlinejudge-caddy.service"
SRC_BROKER_DROPIN="${DEPLOY_DIR}/systemd/onlinejudge-broker.service.d/10-onlinejudge-stack.conf"
SRC_RUNNER_DROPIN="${DEPLOY_DIR}/systemd/onlinejudge-runner.service.d/10-onlinejudge-stack.conf"
SRC_CADDY_GUARD_DROPIN="${DEPLOY_DIR}/systemd/onlinejudge-caddy.service.d/10-public-activation-guard.conf"

validate_sources() {
  local f
  for f in \
    "$SRC_CTL" \
    "$SRC_CHECK" \
    "$SRC_DEPLOY" \
    "$SRC_VERIFY_COMPOSE" \
    "$SRC_TARGET" \
    "$SRC_PREFLIGHT" \
    "$SRC_BACKEND" \
    "$SRC_CADDY" \
    "$SRC_BROKER_DROPIN" \
    "$SRC_RUNNER_DROPIN" \
    "$SRC_CADDY_GUARD_DROPIN"; do
    [ -f "$f" ] && [ ! -L "$f" ] || die "Missing or invalid regular source file: ${f}"
  done

  bash -n "$SRC_CTL" || die "Syntax check failed for ${SRC_CTL}"
  bash -n "$SRC_DEPLOY" || die "Syntax check failed for ${SRC_DEPLOY}"
  if command -v node >/dev/null 2>&1; then
    node --check "$SRC_CHECK" || die "Syntax check failed for ${SRC_CHECK}"
  fi
}

validate_sources

if [ "$VALIDATE_ONLY" -eq 1 ]; then
  log "Validation passed (base_dir=${BASE_DIR}, systemd_dir=${SYSTEMD_DIR})"
  exit 0
fi

if [ "$(uname -s)" != "Linux" ]; then
  die "Stack installation requires Linux"
fi
if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  die "Must run as root"
fi

[ -d "$BASE_DIR" ] && [ ! -L "$BASE_DIR" ] || die "Expected base directory at ${BASE_DIR}"

if [ "$SKIP_DEPLOY_SCRIPT" -eq 0 ]; then
  command -v flock >/dev/null 2>&1 || die "flock is required"
  mkdir -p "$(dirname "$DEPLOY_LOCK_FILE")"
  exec 6>"$DEPLOY_LOCK_FILE"
  flock -n 6 || die "Active release deployment holds ${DEPLOY_LOCK_FILE}; refusing to replace management files mid-transaction"
  # Keep the lock for the complete installation, not just the initial check.
  for marker in active-transaction.json pending-candidate.json public-activation.blocked; do
    [ ! -e "${BASE_DIR}/deployments/${marker}" ] ||
      die "Unfinished release transaction; refusing standalone management installation"
  done
fi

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
    install -o root -g root -m "$mode" "$src" "$tmp_dest"
    mv -Tf "$tmp_dest" "$dest"
  fi
}

install -d -o root -g root -m 0755 \
  "${BASE_DIR}/deploy" \
  "${BASE_DIR}/deploy/scripts" \
  "${BASE_DIR}/deploy/systemd" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-broker.service.d" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-runner.service.d" \
  "${BASE_DIR}/deploy/systemd/onlinejudge-caddy.service.d"

install_root_file "$SRC_CTL" "${BASE_DIR}/deploy/scripts/oj-stack-ctl.sh" 0750
for template in "$SRC_TARGET" "$SRC_PREFLIGHT" "$SRC_BACKEND" "$SRC_CADDY" "$SRC_BROKER_DROPIN" "$SRC_RUNNER_DROPIN" "$SRC_CADDY_GUARD_DROPIN"; do
  install_root_file "$template" "${BASE_DIR}/deploy/systemd/${template#"$DEPLOY_DIR/systemd/"}" 0644
done
install_root_file "$SRC_CHECK" "${BASE_DIR}/deploy/scripts/oj-stack-check.js" 0750
install_root_file "$SRC_VERIFY_COMPOSE" "${BASE_DIR}/deploy/docker-compose.verify.yml" 0644
if [ "$SKIP_DEPLOY_SCRIPT" -eq 0 ]; then
  install_root_file "$SRC_DEPLOY" "${BASE_DIR}/deploy/scripts/deploy-release.sh" 0750
fi

install -d -o root -g root -m 0755 \
  "$SYSTEMD_DIR" \
  "${SYSTEMD_DIR}/onlinejudge-broker.service.d" \
  "${SYSTEMD_DIR}/onlinejudge-runner.service.d" \
  "${SYSTEMD_DIR}/onlinejudge-caddy.service.d"

install_root_file "$SRC_TARGET" "${SYSTEMD_DIR}/onlinejudge-stack.target" 0644
install_root_file "$SRC_PREFLIGHT" "${SYSTEMD_DIR}/onlinejudge-preflight.service" 0644
install_root_file "$SRC_BACKEND" "${SYSTEMD_DIR}/onlinejudge-backend.service" 0644
install_root_file "$SRC_CADDY" "${SYSTEMD_DIR}/onlinejudge-caddy.service" 0644
install_root_file "$SRC_BROKER_DROPIN" "${SYSTEMD_DIR}/onlinejudge-broker.service.d/10-onlinejudge-stack.conf" 0644
install_root_file "$SRC_RUNNER_DROPIN" "${SYSTEMD_DIR}/onlinejudge-runner.service.d/10-onlinejudge-stack.conf" 0644
install_root_file "$SRC_CADDY_GUARD_DROPIN" "${SYSTEMD_DIR}/onlinejudge-caddy.service.d/10-public-activation-guard.conf" 0644

if [ "$SKIP_DAEMON_RELOAD" -eq 0 ]; then
  command -v systemctl >/dev/null 2>&1 || die "systemctl is required"
  systemctl daemon-reload
  local_unit=""
  for local_unit in \
    onlinejudge-stack.target \
    onlinejudge-preflight.service \
    onlinejudge-backend.service \
    onlinejudge-caddy.service; do
    load_state="$(systemctl show -p LoadState --value "$local_unit" 2>/dev/null || true)"
    [ "$load_state" = "loaded" ] || die "Expected LoadState=loaded for ${local_unit}, got: ${load_state}"
  done
fi

log "Installed coordinated stack scripts, verification override, units, and drop-ins (services unchanged; not enabled or started)"
