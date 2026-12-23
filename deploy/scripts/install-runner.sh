#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_UNIT_SRC="${DEPLOY_DIR}/systemd/onlinejudge-runner.service"
DEFAULT_BROKER_UNIT_SRC="${DEPLOY_DIR}/systemd/onlinejudge-broker.service"
DEFAULT_SLICE_SRC="${DEPLOY_DIR}/systemd/onlinejudge.slice"
DEFAULT_TMPFILES_SRC="${DEPLOY_DIR}/tmpfiles/onlinejudge-broker.conf"

SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
TMPFILES_DEST="${TMPFILES_DEST:-/etc/tmpfiles.d/onlinejudge-broker.conf}"
CGROUP_ROOT="${CGROUP_ROOT:-/sys/fs/cgroup}"
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/lock/onlinejudge-deploy.lock}"
DIAG_LOCK_FILE="${DIAG_LOCK_FILE:-/run/lock/onlinejudge-host-compat.lock}"
RUNNER_SERVICE_NAME="onlinejudge-runner.service"
BROKER_SERVICE_NAME="onlinejudge-broker.service"
SLICE_NAME="onlinejudge.slice"

RUNNER_USER="oj-runner"
RUNNER_GROUP="oj-runner"
BROKER_USER="oj-broker"
BROKER_GROUP="oj-broker"

MODE="install"
IMAGE_REF=""
BACKEND_IMAGE_REF=""
SOURCE_REVISION=""
SYSTEMD_CONFIG_VERSION="phase-11.1.7d.2"
BROKER_SCHEMA_VERSION="1"
BASE_DIR="/opt/onlinejudge"
UNIT_SRC="${DEFAULT_UNIT_SRC}"
UNIT_SRC_EXPLICIT=0
BROKER_UNIT_SRC="${DEFAULT_BROKER_UNIT_SRC}"
SLICE_SRC="${DEFAULT_SLICE_SRC}"
TMPFILES_SRC="${DEFAULT_TMPFILES_SRC}"
VALIDATE_ONLY=0
SKIP_UNIT_INSTALL=0

CONTAINER_ID=""
STAGE_DIR=""
ACTIVE_TX_ID=""
DEPLOY_LOCK_ACQUIRED=0
DIAG_LOCK_ACQUIRED=0

usage() {
  cat <<'EOF'
Usage:
  install-runner.sh --image <ghcr-digest-ref> [--backend-image <ghcr-digest-ref>] [--source-revision <sha>] [--base-dir /opt/onlinejudge] [--unit-src <path>] [--broker-unit-src <path>] [--slice-src <path>] [--tmpfiles-src <path>] [--skip-unit-install] [--validate-only]
  install-runner.sh --rollback [--base-dir /opt/onlinejudge] [--unit-src <path>] [--broker-unit-src <path>] [--slice-src <path>] [--tmpfiles-src <path>] [--skip-unit-install] [--validate-only]
  install-runner.sh --downgrade-legacy [--base-dir /opt/onlinejudge] [--unit-src <path>] [--skip-unit-install] [--validate-only]

Options:
  --image <ref>             Immutable digest-pinned GHCR runner image reference (e.g. ghcr.io/owner/repo-runner@sha256:<64-hex>)
  --backend-image <ref>     Expected immutable digest-pinned backend image reference recorded in release manifest
  --source-revision <sha>   Expected Git commit revision for release manifest
  --rollback                Atomically roll back /opt/onlinejudge/current to /opt/onlinejudge/previous (clean broker release)
  --downgrade-legacy        Explicitly downgrade from separated broker to legacy single-service runner (private verification only)
  --base-dir <path>         Target installation root (default: /opt/onlinejudge)
  --unit-src <path>         Path to onlinejudge-runner.service template
  --broker-unit-src <path>  Path to onlinejudge-broker.service template
  --slice-src <path>        Path to onlinejudge.slice template
  --tmpfiles-src <path>     Path to onlinejudge-broker.conf tmpfiles template
  --skip-unit-install       Do not copy systemd units/tmpfiles or run systemctl daemon-reload
  --validate-only           Validate arguments and templates and exit without mutating host
  -h, --help                Show this help message
EOF
}

log() {
  printf '[install-runner] %s\n' "$*"
}

die() {
  printf '[install-runner] ERROR: %s\n' "$*" >&2
  exit 1
}

validate_digest_image_ref() {
  local ref="$1"
  local label="${2:-image}"
  if [ -z "$ref" ]; then
    die "Missing required ${label} reference"
  fi
  if [[ "$ref" =~ [[:space:]] ]]; then
    die "${label} reference must not contain whitespace: ${ref}"
  fi
  if [[ "$ref" == *":latest" ]] || [[ "$ref" != *"@sha256:"* ]]; then
    die "${label} reference must be pinned by immutable @sha256:<digest> (got: ${ref})"
  fi
  if [[ ! "$ref" =~ ^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)+@sha256:[a-f0-9]{64}$ ]]; then
    die "Invalid lowercase digest-pinned ${label} reference format: ${ref}"
  fi
}

validate_source_revision() {
  local rev="$1"
  if [ -z "$rev" ]; then
    return 0
  fi
  if [[ ! "$rev" =~ ^[a-fA-F0-9]{7,64}$ ]]; then
    die "Invalid --source-revision (expected 7-64 hex commit SHA): ${rev}"
  fi
}

validate_safe_path_no_traversal() {
  local p="$1"
  local label="$2"
  if [ -z "$p" ]; then
    die "${label} must not be empty"
  fi
  if [[ "$p" =~ [[:space:]] ]]; then
    die "${label} must not contain whitespace: ${p}"
  fi
  if [[ "$p" != /* ]]; then
    die "${label} must be an absolute path: ${p}"
  fi
  local clean="${p%/}"
  local IFS='/'
  read -ra parts <<< "$clean"
  for part in "${parts[@]}"; do
    if [ "$part" = "." ] || [ "$part" = ".." ]; then
      die "${label} must not contain relative traversal segments: ${p}"
    fi
  done
}

validate_base_dir() {
  local dir="$1"
  validate_safe_path_no_traversal "$dir" "--base-dir"
  if [ "$dir" = "/" ] || [ "$dir" = "/tmp" ] || [ "$dir" = "/var/lib/docker" ] || [ "$dir" = "/root" ]; then
    die "--base-dir points to a forbidden system location: ${dir}"
  fi
}

validate_release_target_dir() {
  local target="$1"
  local expected_releases_prefix="${BASE_DIR}/releases/"
  validate_safe_path_no_traversal "$target" "release directory"
  case "$target" in
    "${expected_releases_prefix}"*) ;;
    *) die "Release target must live directly under ${expected_releases_prefix} (got: ${target})" ;;
  esac
  local rel_name="${target#"$expected_releases_prefix"}"
  if [ -z "$rel_name" ] || [[ "$rel_name" == *"/"* ]]; then
    die "Invalid release subdirectory beneath ${BASE_DIR}/releases: ${target}"
  fi
  if [ -L "$target" ] || [ ! -d "$target" ]; then
    die "Release directory must be a non-symlink directory: ${target}"
  fi
}

verify_root_owned_nonwritable_path() {
  local target="$1"
  local label="$2"
  local allow_symlink="${3:-0}"
  if [ "$allow_symlink" -eq 0 ] && [ -L "$target" ]; then
    die "Security violation: ${label} must not be a symbolic link: ${target}"
  fi
  [ -e "$target" ] || die "Required ${label} does not exist: ${target}"
  local uid perm
  uid="$(stat -c '%u' "$target")"
  perm="$(stat -c '%a' "$target")"
  [ "$uid" = "0" ] || die "Security violation: ${label} (${target}) must be owned by root (uid 0, found uid ${uid})"
  [ "$((8#$perm & 8#022))" -eq 0 ] || die "Security violation: ${label} (${target}) has group/world write permission (${perm})"
}

verify_installation_hierarchy() {
  local self_script
  self_script="$(readlink -f "${BASH_SOURCE[0]}")" || die "Unable to resolve installer script path"
  verify_root_owned_nonwritable_path "$self_script" "active installer script" 0

  local cur_parent
  cur_parent="$(dirname "$BASE_DIR")"
  while [ "$cur_parent" != "/" ]; do
    if [ -e "$cur_parent" ]; then
      verify_root_owned_nonwritable_path "$cur_parent" "ancestor directory" 1
    fi
    cur_parent="$(dirname "$cur_parent")"
  done
  verify_root_owned_nonwritable_path "/" "filesystem root" 0

  if [ -e "$BASE_DIR" ]; then
    verify_root_owned_nonwritable_path "$BASE_DIR" "base installation directory" 0
    [ -d "$BASE_DIR" ] || die "Base directory is not a directory: ${BASE_DIR}"
  fi

  local sub
  for sub in releases deploy env; do
    if [ -e "${BASE_DIR}/${sub}" ]; then
      verify_root_owned_nonwritable_path "${BASE_DIR}/${sub}" "${BASE_DIR}/${sub}" 0
      [ -d "${BASE_DIR}/${sub}" ] || die "Expected directory at ${BASE_DIR}/${sub}"
    fi
  done

  local link_name
  for link_name in current previous; do
    local link_path="${BASE_DIR}/${link_name}"
    if [ -e "$link_path" ] || [ -L "$link_path" ]; then
      [ -L "$link_path" ] || die "Expected ${link_path} to be a symbolic link, found non-symlink"
      local resolved
      resolved="$(readlink -f "$link_path" || true)"
      [ -n "$resolved" ] || die "Dangling or invalid release symlink: ${link_path}"
      validate_release_target_dir "$resolved"
      verify_root_owned_nonwritable_path "$resolved" "${link_name} release target" 0
    fi
  done
}

cleanup() {
  local rc=$?
  if [ -n "$CONTAINER_ID" ]; then
    docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR" >/dev/null 2>&1 || true
  fi
  if [ "$DIAG_LOCK_ACQUIRED" -eq 1 ]; then
    flock -u 8 >/dev/null 2>&1 || true
    exec 8>&- || true
    DIAG_LOCK_ACQUIRED=0
  fi
  if [ "$DEPLOY_LOCK_ACQUIRED" -eq 1 ]; then
    flock -u 9 >/dev/null 2>&1 || true
    exec 9>&- || true
    DEPLOY_LOCK_ACQUIRED=0
  fi
  exit "$rc"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --image)
      [ "$#" -ge 2 ] || die "--image requires a value"
      IMAGE_REF="$2"
      shift 2
      ;;
    --backend-image)
      [ "$#" -ge 2 ] || die "--backend-image requires a value"
      BACKEND_IMAGE_REF="$2"
      shift 2
      ;;
    --source-revision)
      [ "$#" -ge 2 ] || die "--source-revision requires a value"
      SOURCE_REVISION="$2"
      shift 2
      ;;
    --rollback)
      MODE="rollback"
      shift
      ;;
    --downgrade-legacy)
      MODE="downgrade_legacy"
      shift
      ;;
    --base-dir)
      [ "$#" -ge 2 ] || die "--base-dir requires a value"
      BASE_DIR="${2%/}"
      [ -n "$BASE_DIR" ] || BASE_DIR="/"
      shift 2
      ;;
    --unit-src)
      [ "$#" -ge 2 ] || die "--unit-src requires a value"
      UNIT_SRC="$2"
      UNIT_SRC_EXPLICIT=1
      shift 2
      ;;
    --broker-unit-src)
      [ "$#" -ge 2 ] || die "--broker-unit-src requires a value"
      BROKER_UNIT_SRC="$2"
      shift 2
      ;;
    --slice-src)
      [ "$#" -ge 2 ] || die "--slice-src requires a value"
      SLICE_SRC="$2"
      shift 2
      ;;
    --tmpfiles-src)
      [ "$#" -ge 2 ] || die "--tmpfiles-src requires a value"
      TMPFILES_SRC="$2"
      shift 2
      ;;
    --skip-unit-install)
      SKIP_UNIT_INSTALL=1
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

validate_base_dir "$BASE_DIR"
validate_source_revision "$SOURCE_REVISION"

if [ "$MODE" = "install" ]; then
  validate_digest_image_ref "$IMAGE_REF" "--image"
  if [ -n "$BACKEND_IMAGE_REF" ]; then
    validate_digest_image_ref "$BACKEND_IMAGE_REF" "--backend-image"
  fi
elif [ -n "$IMAGE_REF" ] || [ -n "$BACKEND_IMAGE_REF" ]; then
  die "--image and --backend-image cannot be combined with --${MODE}"
fi

if [ "$VALIDATE_ONLY" -eq 1 ]; then
  [ -f "$UNIT_SRC" ] || die "Missing runner unit template: ${UNIT_SRC}"
  [ -f "$BROKER_UNIT_SRC" ] || die "Missing broker unit template: ${BROKER_UNIT_SRC}"
  [ -f "$SLICE_SRC" ] || die "Missing slice template: ${SLICE_SRC}"
  [ -f "$TMPFILES_SRC" ] || die "Missing tmpfiles template: ${TMPFILES_SRC}"
  log "Validation passed (mode=${MODE}, base_dir=${BASE_DIR})"
  exit 0
fi

trap cleanup EXIT

require_root_linux() {
  if [ "$(uname -s)" != "Linux" ]; then
    die "Host-native runner installation requires Linux"
  fi
  if [ "$(uname -m)" != "x86_64" ]; then
    die "Host-native runner requires x86_64 architecture (found: $(uname -m))"
  fi
  if [ "${EUID:-$(id -u)}" -ne 0 ]; then
    die "Must run as root"
  fi
}

acquire_deployment_locks() {
  local deploy_lock_dir diag_lock_dir
  deploy_lock_dir="$(dirname "$DEPLOY_LOCK_FILE")"
  diag_lock_dir="$(dirname "$DIAG_LOCK_FILE")"
  mkdir -p "$deploy_lock_dir" "$diag_lock_dir"
  exec 9>"$DEPLOY_LOCK_FILE"
  flock -n 9 || die "Another deployment operation holds ${DEPLOY_LOCK_FILE}; refusing concurrent mutation"
  DEPLOY_LOCK_ACQUIRED=1
  exec 8>"$DIAG_LOCK_FILE"
  flock -n 8 || die "Host-native diagnostic lock is active (${DIAG_LOCK_FILE}); refusing deployment during diagnostics"
  DIAG_LOCK_ACQUIRED=1
}

ensure_services_stopped_for_activation() {
  local svc load_state active_state sub_state
  for svc in "$RUNNER_SERVICE_NAME" "$BROKER_SERVICE_NAME"; do
    load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd LoadState for ${svc}"
    active_state="$(systemctl show -p ActiveState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd ActiveState for ${svc}"
    sub_state="$(systemctl show -p SubState --value "$svc" 2>/dev/null)" \
      || die "Failed querying systemd SubState for ${svc}"
    if [ "$load_state" = "loaded" ]; then
      if [ "$active_state" != "inactive" ] || [ "$sub_state" = "failed" ]; then
        die "Refusing mutation while ${svc} is not cleanly stopped (ActiveState=${active_state}, SubState=${sub_state})"
      fi
    elif [ "$load_state" != "not-found" ]; then
      die "Unexpected systemd LoadState=${load_state} for ${svc}"
    fi
  done

  local diag_units
  if ! diag_units="$(systemctl list-units --all --no-legend --plain 'oj*' 2>/dev/null)"; then
    die "Failed querying systemd units for active diagnostic check"
  fi
  if printf '%s\n' "$diag_units" | grep -qE '^oj[-_]compat[-_]|^oj-priv-verify-'; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      local u_name u_load u_active u_sub
      read -r u_name u_load u_active u_sub _ <<< "$line"
      case "$u_name" in
        oj-compat-*|oj_compat_*|oj-priv-verify-*)
          if [ "$u_active" != "inactive" ] || [ "$u_sub" = "failed" ]; then
            die "Refusing mutation while diagnostic unit is active/transitioning/failed: ${u_name} (${u_active}/${u_sub})"
          fi
          ;;
      esac
    done <<< "$diag_units"
  fi

  if command -v docker >/dev/null 2>&1; then
    local running_backend
    if ! running_backend="$(docker ps -q --filter "label=com.docker.compose.service=backend" --filter "status=running" 2>/dev/null)"; then
      die "Failed inspecting Docker backend container state"
    fi
    if [ -n "$running_backend" ]; then
      die "Refusing runner release change while backend container (${running_backend}) is running. Stop backend first."
    fi
  elif [ "$MODE" = "install" ]; then
    die "docker command is required for installation"
  fi

  if pgrep -x nsjail >/dev/null 2>&1; then
    die "Refusing mutation while residual nsjail processes exist on host"
  fi
  if pgrep -x oj-broker >/dev/null 2>&1; then
    die "Refusing mutation while residual oj-broker processes exist on host"
  fi
}

fsync_file_and_parent() {
  local target_file="$1"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const f = process.argv[1];
    const fd = fs.openSync(f, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const dfd = fs.openSync(path.dirname(f), "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  ' "$target_file"
}

validate_migration_journal_file() {
  local journal_file="${BASE_DIR}/state-migration.journal"
  if [ -L "$journal_file" ]; then
    die "Security violation: migration journal must not be a symbolic link: ${journal_file}"
  fi
  if [ ! -e "$journal_file" ]; then
    return 0
  fi
  [ -f "$journal_file" ] || die "Migration journal is not a regular file: ${journal_file}"

  node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(process.argv[1], "utf8");
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (lines.length === 0) {
      console.error("EMPTY_JOURNAL");
      process.exit(2);
    }
    let txOpen = false;
    let currentTx = null;
    let completedCount = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      let m;
      if ((m = /^TX_BEGIN tx=([A-Za-z0-9_.-]+) mode=(install|rollback|downgrade_legacy) ts=([0-9TZ:-]+)$/.exec(line))) {
        if (txOpen) {
          console.error(`CONTRADICTORY_TX_BEGIN at line ${i + 1}`);
          process.exit(2);
        }
        txOpen = true;
        currentTx = m[1];
      } else if ((m = /^STEP tx=([A-Za-z0-9_.-]+) step=([A-Za-z0-9_.-]+) ts=([0-9TZ:-]+)$/.exec(line))) {
        if (!txOpen || m[1] !== currentTx) {
          console.error(`ORPHAN_OR_MISMATCHED_STEP at line ${i + 1}`);
          process.exit(2);
        }
      } else if ((m = /^TX_COMMIT tx=([A-Za-z0-9_.-]+) state=COMPLETED ts=([0-9TZ:-]+)$/.exec(line))) {
        if (!txOpen || m[1] !== currentTx) {
          console.error(`ORPHAN_OR_MISMATCHED_COMMIT at line ${i + 1}`);
          process.exit(2);
        }
        txOpen = false;
        currentTx = null;
        completedCount += 1;
      } else {
        console.error(`MALFORMED_JOURNAL_LINE at line ${i + 1}`);
        process.exit(2);
      }
    }
    if (txOpen || completedCount === 0) {
      console.error("INCOMPLETE_TRANSACTION");
      process.exit(2);
    }
  ' "$journal_file" || die "Unresolved, incomplete, or corrupt migration journal at ${journal_file}; manual operator inspection required"
}

begin_journal_tx() {
  local tx_mode="$1"
  local journal_file="${BASE_DIR}/state-migration.journal"
  validate_migration_journal_file
  ACTIVE_TX_ID="tx-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  if [ ! -e "$journal_file" ]; then
    install -o root -g root -m 0600 /dev/null "$journal_file"
  fi
  printf 'TX_BEGIN tx=%s mode=%s ts=%s\n' "$ACTIVE_TX_ID" "$tx_mode" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal_file"
  chmod 0600 "$journal_file"
  fsync_file_and_parent "$journal_file"
}

record_journal_step() {
  local step_name="$1"
  local journal_file="${BASE_DIR}/state-migration.journal"
  [ -n "$ACTIVE_TX_ID" ] || die "Internal error: record_journal_step called without active transaction"
  printf 'STEP tx=%s step=%s ts=%s\n' "$ACTIVE_TX_ID" "$step_name" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal_file"
  chmod 0600 "$journal_file"
  fsync_file_and_parent "$journal_file"
}

commit_journal_tx() {
  local journal_file="${BASE_DIR}/state-migration.journal"
  [ -n "$ACTIVE_TX_ID" ] || die "Internal error: commit_journal_tx called without active transaction"
  printf 'TX_COMMIT tx=%s state=COMPLETED ts=%s\n' "$ACTIVE_TX_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$journal_file"
  chmod 0600 "$journal_file"
  fsync_file_and_parent "$journal_file"
  ACTIVE_TX_ID=""
}

verify_clean_broker_state_native() {
  local state_dir="$1"
  local broker_bin="$2"
  [ -x "$broker_bin" ] || die "Missing native oj-broker binary for CLEAN-state verification: ${broker_bin}"
  "$broker_bin" \
    --verify-clean-state \
    --state-root "$state_dir" \
    --broker-user "$BROKER_USER" \
    --profile azure-small >/dev/null 2>&1 \
    || die "Native offline CLEAN-state verification failed for ${state_dir}; operator inspection required"
}

verify_clean_host_state_for_migration() {
  local broker_bin_hint="${1:-}"
  local jobs_dir="${BASE_DIR}/jobs"
  local state_dir="${BASE_DIR}/state"

  validate_migration_journal_file

  if [ -L "$jobs_dir" ]; then
    die "Invalid jobs directory: ${jobs_dir} must not be a symlink"
  fi
  if [ -e "$jobs_dir" ]; then
    [ -d "$jobs_dir" ] || die "Expected directory at ${jobs_dir}"
    local leftover_ws
    leftover_ws="$(find "$jobs_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" \
      || die "Unable to inspect job workspace directory ${jobs_dir}"
    if [ -n "$leftover_ws" ]; then
      die "Residual job workspaces detected in ${jobs_dir} (${leftover_ws}); refusing automatic cleanup"
    fi
  fi

  if [ -L "$state_dir" ]; then
    die "Invalid state directory: ${state_dir} must not be a symlink"
  fi
  if [ -e "${state_dir}/cleanup-failure.json" ] || [ -L "${state_dir}/cleanup-failure.json" ]; then
    die "Unresolved cleanup-failure.json exists in ${state_dir}; operator verification required"
  fi
  if [ -d "${state_dir}/active" ] && [ -n "$(find "${state_dir}/active" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null || printf 'err')" ]; then
    die "Active job markers or unreadable entries exist in ${state_dir}/active; refusing migration"
  fi

  if [ -d "$state_dir" ]; then
    local is_broker_state=0
    local f
    for f in initialized.json session.json active broker.lock cleanup-failure.json; do
      if [ -e "${state_dir}/${f}" ] || [ -L "${state_dir}/${f}" ]; then
        is_broker_state=1
        break
      fi
    done

    if [ "$is_broker_state" -eq 1 ]; then
      [ -f "${state_dir}/initialized.json" ] && [ -f "${state_dir}/session.json" ] && [ -d "${state_dir}/active" ] \
        || die "Incomplete broker state root at ${state_dir}: missing mandatory initialized.json, session.json, or active/"
      local verify_bin="$broker_bin_hint"
      if [ -z "$verify_bin" ] && [ -x "${BASE_DIR}/current/bin/oj-broker" ]; then
        verify_bin="${BASE_DIR}/current/bin/oj-broker"
      fi
      if [ -n "$verify_bin" ]; then
        verify_clean_broker_state_native "$state_dir" "$verify_bin"
      else
        die "Broker-format state exists at ${state_dir} without an available native oj-broker verifier"
      fi
    else
      local legacy_entries
      legacy_entries="$(find "$state_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" \
        || die "Unable to inspect state directory ${state_dir}"
      if [ -n "$legacy_entries" ]; then
        die "Unexpected entries in non-broker state directory ${state_dir}: ${legacy_entries}"
      fi
    fi
  fi

  local cg_path
  for cg_path in \
    "${CGROUP_ROOT}/onlinejudge.slice/${BROKER_SERVICE_NAME}/oj-jobs" \
    "${CGROUP_ROOT}/system.slice/${RUNNER_SERVICE_NAME}/oj-jobs"; do
    if [ -d "$cg_path" ]; then
      local rem_cg
      rem_cg="$(find "$cg_path" -mindepth 1 -maxdepth 1 -type d -print -quit 2>/dev/null)" \
        || die "Unable to inspect cgroup directory ${cg_path}"
      if [ -n "$rem_cg" ]; then
        die "Residual job cgroup exists under ${cg_path}: ${rem_cg}"
      fi
      if [ -e "${cg_path}/cgroup.procs" ]; then
        local cg_procs
        cg_procs="$(cat "${cg_path}/cgroup.procs" 2>/dev/null)" \
          || die "Unable to read ${cg_path}/cgroup.procs"
        if [ -n "$cg_procs" ]; then
          die "Residual processes exist in ${cg_path}/cgroup.procs"
        fi
      fi
      if [ -e "${cg_path}/cgroup.events" ]; then
        local cg_pop
        cg_pop="$(awk '$1 == "populated" { print $2 }' "${cg_path}/cgroup.events" 2>/dev/null)" \
          || die "Unable to read ${cg_path}/cgroup.events"
        if [ "$cg_pop" != "0" ]; then
          die "Job cgroup ${cg_path} reports populated=${cg_pop:-unknown}"
        fi
      fi
    fi
  done
}

create_migration_backup() {
  local backup_dir="${BASE_DIR}/backups/migration-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  install -d -o root -g root -m 0700 "${BASE_DIR}/backups" "$backup_dir"
  {
    printf 'timestamp=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'mode=%s\n' "$MODE"
    printf 'current=%s\n' "$(readlink -f "${BASE_DIR}/current" 2>/dev/null || printf 'none')"
    printf 'previous=%s\n' "$(readlink -f "${BASE_DIR}/previous" 2>/dev/null || printf 'none')"
    printf 'runner_uid=%s\n' "$(id -u "$RUNNER_USER" 2>/dev/null || printf 'absent')"
    printf 'broker_uid=%s\n' "$(id -u "$BROKER_USER" 2>/dev/null || printf 'absent')"
    printf 'has_env_dir=%s\n' "$([ -d "${BASE_DIR}/env" ] && printf 'yes' || printf 'no')"
    printf 'has_jobs_dir=%s\n' "$([ -d "${BASE_DIR}/jobs" ] && printf 'yes' || printf 'no')"
    printf 'has_state_dir=%s\n' "$([ -d "${BASE_DIR}/state" ] && printf 'yes' || printf 'no')"
    printf 'has_runner_unit=%s\n' "$([ -f "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}" ] && printf 'yes' || printf 'no')"
    printf 'has_broker_unit=%s\n' "$([ -f "${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}" ] && printf 'yes' || printf 'no')"
    printf 'has_slice_unit=%s\n' "$([ -f "${SYSTEMD_DIR}/${SLICE_NAME}" ] && printf 'yes' || printf 'no')"
    printf 'has_tmpfiles=%s\n' "$([ -f "${TMPFILES_DEST}" ] && printf 'yes' || printf 'no')"
    local d
    for d in "${BASE_DIR}/jobs" "${BASE_DIR}/state" "${BASE_DIR}/env"; do
      if [ -e "$d" ]; then
        printf 'stat_%s=%s\n' "$(basename "$d")" "$(stat -c '%u:%g:%a' "$d")"
      fi
    done
  } > "${backup_dir}/metadata.txt"
  chmod 0600 "${backup_dir}/metadata.txt"
  fsync_file_and_parent "${backup_dir}/metadata.txt"

  local f
  for f in \
    "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}" \
    "${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}" \
    "${SYSTEMD_DIR}/${SLICE_NAME}" \
    "${TMPFILES_DEST}"; do
    if [ -f "$f" ]; then
      cp -p "$f" "${backup_dir}/$(basename "$f")"
      chmod 0600 "${backup_dir}/$(basename "$f")"
    fi
  done
  local ptr
  for ptr in current previous; do
    if [ -f "${BASE_DIR}/${ptr}/manifest.json" ]; then
      cp -p "${BASE_DIR}/${ptr}/manifest.json" "${backup_dir}/${ptr}-manifest.json"
      chmod 0400 "${backup_dir}/${ptr}-manifest.json"
    fi
    if [ -f "${BASE_DIR}/${ptr}/RELEASE_METADATA" ]; then
      cp -p "${BASE_DIR}/${ptr}/RELEASE_METADATA" "${backup_dir}/${ptr}-RELEASE_METADATA"
      chmod 0400 "${backup_dir}/${ptr}-RELEASE_METADATA"
    fi
  done
  if [ -d "${BASE_DIR}/state" ]; then
    install -d -o root -g root -m 0700 "${backup_dir}/state"
    if [ -n "$(find "${BASE_DIR}/state" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
      cp -a "${BASE_DIR}/state/." "${backup_dir}/state/" \
        || die "Failed copying persistent state into migration backup ${backup_dir}"
      chown -hR root:root "${backup_dir}/state"
    fi
  fi
  log "Created root-only migration backup at ${backup_dir}"
}

atomic_symlink_swap() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.next.$$"
  ln -sfnT "$target" "$tmp_link"
  chown -h root:root "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

install_and_verify_systemd_units() {
  if [ "$SKIP_UNIT_INSTALL" -eq 1 ]; then
    return 0
  fi
  local src dest
  for pair in \
    "${SLICE_SRC}:${SYSTEMD_DIR}/${SLICE_NAME}" \
    "${BROKER_UNIT_SRC}:${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}" \
    "${UNIT_SRC}:${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}" \
    "${TMPFILES_SRC}:${TMPFILES_DEST}"; do
    src="${pair%%:*}"
    dest="${pair#*:}"
    [ -f "$src" ] && [ ! -L "$src" ] || die "Template must be a regular non-symlink file: ${src}"
    install -o root -g root -m 0644 "$src" "$dest"
    cmp -s "$src" "$dest" || die "Installed unit mismatch at ${dest}"
    verify_root_owned_nonwritable_path "$dest" "installed unit/tmpfiles" 0
  done

  if command -v systemd-tmpfiles >/dev/null 2>&1; then
    systemd-tmpfiles --create "$TMPFILES_DEST"
  fi

  systemctl daemon-reload
  local svc load_state
  for svc in "$SLICE_NAME" "$BROKER_SERVICE_NAME" "$RUNNER_SERVICE_NAME"; do
    load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null || true)"
    [ "$load_state" = "loaded" ] || die "Expected systemd LoadState=loaded for ${svc}, got: ${load_state}"
  done
  log "Installed and reloaded systemd slice, broker, runner units, and tmpfiles config"
}

verify_release_tree() {
  local dir="$1"
  local require_broker="${2:-1}"

  if find "$dir/runner" -maxdepth 3 -name ".env*" | grep -q .; then
    die "Unexpected .env file detected inside runner payload at ${dir}"
  fi
  [ ! -e "$dir/runner/backend" ] || die "Unexpected backend files inside runner payload at ${dir}"

  [ -f "$dir/bin/nsjail" ] && [ ! -L "$dir/bin/nsjail" ] && [ -x "$dir/bin/nsjail" ] || die "nsjail binary missing or invalid in ${dir}"
  local nsjail_ldd
  nsjail_ldd="$(ldd "$dir/bin/nsjail" 2>&1)" || die "ldd failed on nsjail"
  if printf '%s\n' "$nsjail_ldd" | grep -q "not found"; then
    die "nsjail has missing shared libraries"
  fi
  local nsjail_help
  nsjail_help="$("$dir/bin/nsjail" --help 2>&1 || true)"
  for flag in --use_cgroupv2 --cgroupv2_mount --chroot --seccomp_policy --user; do
    if ! printf '%s\n' "$nsjail_help" | grep -q -- "$flag"; then
      die "nsjail --help missing expected flag: ${flag}"
    fi
  done

  if [ "$require_broker" -eq 1 ]; then
    if ! printf '%s\n' "$nsjail_help" | grep -q -- "--broker_sync_fds"; then
      die "nsjail --help missing expected broker flag: --broker_sync_fds"
    fi
    [ -f "$dir/bin/oj-broker" ] && [ ! -L "$dir/bin/oj-broker" ] && [ -x "$dir/bin/oj-broker" ] || die "oj-broker binary missing or invalid in ${dir}"
    local broker_ldd
    broker_ldd="$(ldd "$dir/bin/oj-broker" 2>&1)" || die "ldd failed on oj-broker"
    if printf '%s\n' "$broker_ldd" | grep -q "not found"; then
      die "oj-broker has missing shared libraries"
    fi
    "$dir/bin/oj-broker" --help >/dev/null 2>&1 || die "oj-broker --help failed"
  else
    [ ! -e "$dir/bin/oj-broker" ] || die "Legacy release must not contain bin/oj-broker: ${dir}"
  fi

  declare -A expected_toolchain_bin=(
    [c]="gcc"
    [cpp]="g++"
    [python]="python3"
    [java]="javac"
    [javascript]="node"
  )

  for lang in c cpp python java javascript; do
    local rfs="${dir}/rootfs/${lang}"
    local tc="${dir}/toolchains/${lang}"
    [ -d "$rfs" ] || die "Missing rootfs directory for ${lang}"
    [ -d "$tc" ] || die "Missing toolchains directory for ${lang}"
    [ -f "$rfs/etc/passwd" ] || die "Missing /etc/passwd in rootfs/${lang}"
    [ -L "$rfs/bin" ] && [ "$(readlink "$rfs/bin")" = "usr/bin" ] || die "Invalid /bin symlink in rootfs/${lang}"
    [ -L "$rfs/lib" ] && [ "$(readlink "$rfs/lib")" = "usr/lib" ] || die "Invalid /lib symlink in rootfs/${lang}"
    [ -L "$rfs/lib64" ] && [ "$(readlink "$rfs/lib64")" = "usr/lib64" ] || die "Invalid /lib64 symlink in rootfs/${lang}"
    [ -L "$rfs/tmp" ] && [ "$(readlink "$rfs/tmp")" = "sandbox/tmp" ] || die "Invalid /tmp symlink in rootfs/${lang}"
    [ -e "$rfs/usr/lib/x86_64-linux-gnu/libc.so.6" ] || die "Missing libc.so.6 in rootfs/${lang}"
    local bin_name="${expected_toolchain_bin[$lang]}"
    [ -L "$rfs/usr/bin/$bin_name" ] || die "Missing sandbox toolchain symlink rootfs/${lang}/usr/bin/${bin_name}"
    [ "$(readlink "$rfs/usr/bin/$bin_name")" = "/opt/toolchain/bin/$bin_name" ] || die "Unexpected sandbox symlink target for rootfs/${lang}/usr/bin/${bin_name}"
    [ -x "$tc/bin/$bin_name" ] || die "Toolchain binary not executable: toolchains/${lang}/bin/${bin_name}"
  done

  [ -x "$dir/toolchains/java/bin/java" ] || die "Missing executable java binary in toolchains/java/bin/java"
  [ -d "$dir/rootfs/java/etc/java-17-openjdk" ] || die "Missing java-17-openjdk config in rootfs/java/etc"

  if find "$dir/rootfs" "$dir/toolchains" \( -type d -o -type f \) -perm /0222 | grep -q .; then
    die "Security violation: writable path found inside rootfs or toolchains"
  fi

  for policy in compile.kafel c.kafel cpp.kafel python.kafel java.kafel javascript.kafel; do
    [ -s "$dir/runner/config/seccomp/$policy" ] || die "Missing seccomp policy: $policy"
  done

  for req_js in \
    server.js \
    src/app.js \
    src/healthcheck.js \
    src/verdict.js; do
    [ -f "$dir/runner/$req_js" ] || die "Missing runner runtime module: $req_js"
    node --check "$dir/runner/$req_js"
  done

  if [ "$require_broker" -eq 1 ]; then
    for req_js in src/brokerClient.js src/brokerExecutionEngine.js; do
      [ -f "$dir/runner/$req_js" ] || die "Missing broker runner runtime module: $req_js"
      node --check "$dir/runner/$req_js"
    done
  else
    for req_js in \
      src/executionEngine.js \
      src/cgroups.js \
      src/cleanupState.js \
      src/sandboxRunner.js \
      src/seccomp.js \
      src/startupCleanup.js \
      src/workspace.js; do
      [ -f "$dir/runner/$req_js" ] || die "Missing legacy runner runtime module: $req_js"
      node --check "$dir/runner/$req_js"
    done
  fi

  [ -d "$dir/runner/node_modules/express" ] || die "Missing production dependency express"
  node -e 'require(process.argv[1])' "$dir/runner/node_modules/express"
}

validate_one_service_account_readonly() {
  local u="$1"
  local g="$2"
  local u_uid u_pgid expected_gid u_shell
  u_uid="$(id -u "$u")"
  u_pgid="$(id -g "$u")"
  expected_gid="$(getent group "$g" | cut -d: -f3)"
  [ -n "$expected_gid" ] || die "Security violation: missing expected primary group ${g} for ${u}"
  [ "$u_uid" != "0" ] || die "Security violation: ${u} must have nonzero UID"
  [ "$u_pgid" = "$expected_gid" ] || die "Security violation: ${u} primary GID (${u_pgid}) does not match ${g} (${expected_gid})"
  u_shell="$(getent passwd "$u" | cut -d: -f7)"
  if [ "$u_shell" != "/usr/sbin/nologin" ] && [ "$u_shell" != "/bin/false" ]; then
    die "Security violation: ${u} must have non-login shell (found: ${u_shell})"
  fi

  local groups_list grp
  groups_list="$(id -nG "$u")"
  for grp in $groups_list; do
    if [ "$grp" = "docker" ] || [ "$grp" = "sudo" ] || [ "$grp" = "adm" ] || [ "$grp" = "wheel" ] || [ "$grp" = "root" ]; then
      die "Security violation: ${u} must NOT belong to privileged group ${grp}"
    fi
    if [ "$u" = "$RUNNER_USER" ] && [ "$grp" = "$BROKER_GROUP" ]; then
      die "Security violation: ${RUNNER_USER} must NOT belong to ${BROKER_GROUP}"
    fi
    if [ "$u" = "$BROKER_USER" ] && [ "$grp" = "$RUNNER_GROUP" ]; then
      die "Security violation: ${BROKER_USER} must NOT belong to ${RUNNER_GROUP}"
    fi
  done
}

validate_existing_service_accounts() {
  local acct_pairs=("${RUNNER_USER}:${RUNNER_GROUP}" "${BROKER_USER}:${BROKER_GROUP}")
  local pair u g
  for pair in "${acct_pairs[@]}"; do
    u="${pair%%:*}"
    g="${pair#*:}"
    if id -u "$u" >/dev/null 2>&1; then
      validate_one_service_account_readonly "$u" "$g"
    fi
  done
  if id -u "$RUNNER_USER" >/dev/null 2>&1 && id -u "$BROKER_USER" >/dev/null 2>&1; then
    [ "$(id -u "$RUNNER_USER")" != "$(id -u "$BROKER_USER")" ] || die "Security violation: ${RUNNER_USER} and ${BROKER_USER} must have distinct UIDs"
    [ "$(id -g "$RUNNER_GROUP")" != "$(id -g "$BROKER_GROUP")" ] || die "Security violation: ${RUNNER_GROUP} and ${BROKER_GROUP} must have distinct GIDs"
  fi
}

ensure_service_accounts() {
  local acct_pairs=("${RUNNER_USER}:${RUNNER_GROUP}" "${BROKER_USER}:${BROKER_GROUP}")
  local pair u g
  for pair in "${acct_pairs[@]}"; do
    u="${pair%%:*}"
    g="${pair#*:}"
    if ! getent group "$g" >/dev/null 2>&1; then
      groupadd --system "$g"
    fi
    if ! id -u "$u" >/dev/null 2>&1; then
      useradd --system --gid "$g" --no-create-home --shell /usr/sbin/nologin "$u"
    fi
    validate_one_service_account_readonly "$u" "$g"
  done

  local r_uid b_uid r_gid b_gid
  r_uid="$(id -u "$RUNNER_USER")"
  b_uid="$(id -u "$BROKER_USER")"
  r_gid="$(id -g "$RUNNER_GROUP")"
  b_gid="$(id -g "$BROKER_GROUP")"
  [ "$r_uid" != "$b_uid" ] || die "Security violation: ${RUNNER_USER} and ${BROKER_USER} must have distinct UIDs"
  [ "$r_gid" != "$b_gid" ] || die "Security violation: ${RUNNER_GROUP} and ${BROKER_GROUP} must have distinct GIDs"
}

verify_host_dependencies() {
  for bin in docker node systemctl ldd sha256sum find cmp stat readlink pgrep df; do
    command -v "$bin" >/dev/null 2>&1 || die "Required command not found in PATH: ${bin}"
  done
  local node_bin node_ver expected_node_bin
  expected_node_bin="${HOST_NODE_BIN:-/usr/bin/node}"
  node_bin="$(command -v node)"
  [ "$node_bin" = "$expected_node_bin" ] || die "Expected ${expected_node_bin} for systemd ExecStart (found: ${node_bin})"
  node_ver="$(node -v)"
  if [[ ! "$node_ver" =~ ^v22\. ]]; then
    die "Host Node.js major version 22 is required (found: ${node_ver})"
  fi
  local ld_cache
  ld_cache="$(ldconfig -p 2>/dev/null || true)"
  for req_lib in "libprotobuf.so.32" "libnl-route-3.so.200"; do
    if ! printf '%s\n' "$ld_cache" | grep -q "$req_lib"; then
      die "Missing host shared library ${req_lib}. Install libprotobuf32t64 and libnl-route-3-200 first."
    fi
  done
}

verify_target_release_provenance() {
  local target_dir="$1"
  local require_broker="${2:-1}"
  local meta="${target_dir}/RELEASE_METADATA"
  local manifest="${target_dir}/manifest.json"

  [ -f "$meta" ] && [ ! -L "$meta" ] || die "Missing RELEASE_METADATA in ${target_dir}"
  [ -f "$manifest" ] && [ ! -L "$manifest" ] || die "Missing manifest.json in ${target_dir}"

  local meta_nsjail actual_nsjail meta_unit
  meta_nsjail="$(grep -E '^NSJAIL_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
  [ -n "$meta_nsjail" ] || die "Missing NSJAIL_SHA256 in ${meta}"
  actual_nsjail="$(sha256sum "${target_dir}/bin/nsjail" | awk '{print $1}')"
  [ "$meta_nsjail" = "$actual_nsjail" ] || die "NSJAIL_SHA256 mismatch in ${target_dir}"

  meta_unit="$(grep -E '^SYSTEMD_UNIT_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
  [ -n "$meta_unit" ] || die "Missing SYSTEMD_UNIT_SHA256 in ${meta}"

  if [ "$require_broker" -eq 1 ]; then
    local meta_broker actual_broker schema_ver cfg_ver
    meta_broker="$(grep -E '^OJ_BROKER_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
    [ -n "$meta_broker" ] || die "Missing OJ_BROKER_SHA256 in ${meta}"
    actual_broker="$(sha256sum "${target_dir}/bin/oj-broker" | awk '{print $1}')"
    [ "$meta_broker" = "$actual_broker" ] || die "OJ_BROKER_SHA256 mismatch in ${target_dir}"
    schema_ver="$(grep -E '^BROKER_SCHEMA_VERSION=' "$meta" | head -n1 | cut -d= -f2- || true)"
    [ "$schema_ver" = "$BROKER_SCHEMA_VERSION" ] || die "Incompatible BROKER_SCHEMA_VERSION=${schema_ver} in ${target_dir}"
    cfg_ver="$(grep -E '^SYSTEMD_CONFIG_VERSION=' "$meta" | head -n1 | cut -d= -f2- || true)"
    [ "$cfg_ver" = "$SYSTEMD_CONFIG_VERSION" ] || die "Incompatible SYSTEMD_CONFIG_VERSION=${cfg_ver} in ${target_dir}"
  fi

  node -e '
    const fs = require("node:fs");
    const [metaPath, manifestPath, reqBroker] = process.argv.slice(1);
    const meta = {};
    for (const line of fs.readFileSync(metaPath, "utf8").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) meta[line.slice(0, idx)] = line.slice(idx + 1);
    }
    const man = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const pairs = [
      ["RUNNER_IMAGE", "runner_image"],
      ["NSJAIL_SHA256", "nsjail_sha256"],
      ["SYSTEMD_UNIT_SHA256", "systemd_unit_sha256"],
    ];
    if (meta.ARCHITECTURE) pairs.push(["ARCHITECTURE", "architecture"]);
    if (meta.INSTALL_DIR) pairs.push(["INSTALL_DIR", "install_dir"]);
    if (reqBroker === "1") {
      pairs.push(
        ["OJ_BROKER_SHA256", "oj_broker_sha256"],
        ["SYSTEMD_CONFIG_VERSION", "systemd_config_version"],
        ["SYSTEMD_BROKER_UNIT_SHA256", "systemd_broker_unit_sha256"],
        ["SYSTEMD_SLICE_SHA256", "systemd_slice_sha256"],
        ["TMPFILES_SHA256", "tmpfiles_sha256"]
      );
      if (String(man.broker_schema_version) !== String(meta.BROKER_SCHEMA_VERSION)) {
        throw new Error("manifest/metadata broker_schema_version mismatch");
      }
    }
    for (const [mk, jk] of pairs) {
      if (!meta[mk] || !man[jk] || String(meta[mk]) !== String(man[jk])) {
        throw new Error(`manifest/metadata mismatch for ${mk} vs ${jk}`);
      }
    }
  ' "$meta" "$manifest" "$require_broker" || die "Contradictory or incomplete manifest.json vs RELEASE_METADATA in ${target_dir}"
}

validate_legacy_runner_unit_file() {
  local unit_file="$1"
  local expected_sha="${2:-}"
  [ -f "$unit_file" ] && [ ! -L "$unit_file" ] || return 1
  if grep -qE 'RUNNER_BROKER_SOCKET|onlinejudge-broker\.service' "$unit_file"; then
    return 1
  fi
  if ! grep -qE '^Delegate=.*cpu.*memory.*pids' "$unit_file"; then
    return 1
  fi
  if [ -n "$expected_sha" ]; then
    local actual_sha
    actual_sha="$(sha256sum "$unit_file" | awk '{print $1}')"
    [ "$actual_sha" = "$expected_sha" ] || return 1
  fi
  return 0
}

find_matching_backup_file() {
  local filename="$1"
  local expected_sha="$2"
  local cand
  if [ ! -d "${BASE_DIR}/backups" ]; then
    return 1
  fi
  while IFS= read -r cand; do
    [ -f "$cand" ] || continue
    local actual_sha
    actual_sha="$(sha256sum "$cand" | awk '{print $1}')"
    if [ "$actual_sha" = "$expected_sha" ]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done < <(find "${BASE_DIR}/backups" -maxdepth 2 -type f -name "$filename" 2>/dev/null | sort -r)
  return 1
}

perform_rollback() {
  require_root_linux
  command -v systemctl >/dev/null 2>&1 || die "systemctl is required"
  command -v node >/dev/null 2>&1 || die "node is required"
  acquire_deployment_locks
  validate_existing_service_accounts
  verify_installation_hierarchy
  ensure_services_stopped_for_activation

  local prev_link="${BASE_DIR}/previous"
  local cur_link="${BASE_DIR}/current"
  [ -L "$prev_link" ] || die "No previous release symlink found at ${prev_link}"
  local prev_target
  prev_target="$(readlink -f "$prev_link")"
  validate_release_target_dir "$prev_target"
  verify_root_owned_nonwritable_path "$prev_target" "previous release" 0

  [ -f "${prev_target}/bin/oj-broker" ] || die "Previous release ${prev_target} is a legacy non-broker release; use --downgrade-legacy explicitly"
  verify_release_tree "$prev_target" 1
  verify_target_release_provenance "$prev_target" 1

  local prev_rel_id
  prev_rel_id="$(basename "$prev_target")"
  "${prev_target}/bin/oj-broker" \
    --verify-release \
    --release-root "${BASE_DIR}/releases" \
    --release-id "$prev_rel_id" \
    || die "Native offline release verification failed for rollback target ${prev_target}"
  if id -u "$BROKER_USER" >/dev/null 2>&1; then
    runuser -u "$BROKER_USER" -- "${prev_target}/bin/oj-broker" \
      --verify-release \
      --release-root "${BASE_DIR}/releases" \
      --release-id "$prev_rel_id" \
      || die "Broker-identity native release verification failed for rollback target ${prev_target}"
  fi

  verify_clean_host_state_for_migration "${prev_target}/bin/oj-broker"

  local meta="${prev_target}/RELEASE_METADATA"
  local req_u req_b req_s req_t
  req_u="$(grep -E '^SYSTEMD_UNIT_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
  req_b="$(grep -E '^SYSTEMD_BROKER_UNIT_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
  req_s="$(grep -E '^SYSTEMD_SLICE_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"
  req_t="$(grep -E '^TMPFILES_SHA256=' "$meta" | head -n1 | cut -d= -f2- || true)"

  if [ "$SKIP_UNIT_INSTALL" -eq 0 ]; then
    local resolved
    for spec in \
      "UNIT_SRC:${RUNNER_SERVICE_NAME}:${req_u}" \
      "BROKER_UNIT_SRC:${BROKER_SERVICE_NAME}:${req_b}" \
      "SLICE_SRC:${SLICE_NAME}:${req_s}" \
      "TMPFILES_SRC:$(basename "$TMPFILES_DEST"):${req_t}"; do
      local var_name="${spec%%:*}"
      local rest="${spec#*:}"
      local fname="${rest%%:*}"
      local exp_sha="${rest#*:}"
      local cur_src="${!var_name}"
      [ -n "$exp_sha" ] || die "Rollback target ${prev_target} missing ${fname} SHA-256 in RELEASE_METADATA"
      if [ -f "$cur_src" ] && [ "$(sha256sum "$cur_src" | awk '{print $1}')" = "$exp_sha" ]; then
        continue
      fi
      if resolved="$(find_matching_backup_file "$fname" "$exp_sha")"; then
        printf -v "$var_name" '%s' "$resolved"
      else
        die "Cannot locate systemd template for ${fname} matching target release hash ${exp_sha}; refusing rollback"
      fi
    done
  else
    for spec in \
      "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}:${req_u}" \
      "${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}:${req_b}" \
      "${SYSTEMD_DIR}/${SLICE_NAME}:${req_s}" \
      "${TMPFILES_DEST}:${req_t}"; do
      local inst_file="${spec%%:*}"
      local exp_sha="${spec#*:}"
      [ -n "$exp_sha" ] && [ -f "$inst_file" ] || die "Refusing --skip-unit-install rollback: missing active ${inst_file}"
      [ "$(sha256sum "$inst_file" | awk '{print $1}')" = "$exp_sha" ] \
        || die "Refusing --skip-unit-install rollback: active ${inst_file} does not match target release hash"
    done
  fi

  create_migration_backup
  begin_journal_tx "rollback"
  ensure_service_accounts
  record_journal_step "preconditions_and_backup_verified"

  local old_current=""
  if [ -L "$cur_link" ]; then
    old_current="$(readlink -f "$cur_link" || true)"
  fi

  atomic_symlink_swap "$prev_target" "$cur_link"
  if [ -n "$old_current" ] && [ -d "$old_current" ] && [ "$old_current" != "$prev_target" ]; then
    validate_release_target_dir "$old_current"
    atomic_symlink_swap "$old_current" "$prev_link"
  fi
  record_journal_step "pointers_swapped"

  install_and_verify_systemd_units
  verify_installation_hierarchy
  commit_journal_tx
  log "Rolled back ${cur_link} -> ${prev_target} (services remain stopped)"
}

perform_downgrade_legacy() {
  require_root_linux
  command -v systemctl >/dev/null 2>&1 || die "systemctl is required"
  command -v node >/dev/null 2>&1 || die "node is required"
  acquire_deployment_locks
  verify_installation_hierarchy
  ensure_services_stopped_for_activation

  local prev_link="${BASE_DIR}/previous"
  local cur_link="${BASE_DIR}/current"
  [ -L "$prev_link" ] || die "No previous legacy release symlink found at ${prev_link}"
  local prev_target
  prev_target="$(readlink -f "$prev_link")"
  validate_release_target_dir "$prev_target"
  verify_root_owned_nonwritable_path "$prev_target" "legacy release" 0

  [ ! -e "${prev_target}/bin/oj-broker" ] || die "Target release ${prev_target} is a broker release; use --rollback instead of --downgrade-legacy"
  verify_release_tree "$prev_target" 0
  verify_target_release_provenance "$prev_target" 0

  local legacy_unit_sha=""
  if [ -f "${prev_target}/RELEASE_METADATA" ]; then
    legacy_unit_sha="$(grep -E '^SYSTEMD_UNIT_SHA256=' "${prev_target}/RELEASE_METADATA" | head -n1 | cut -d= -f2- || true)"
  fi

  local legacy_unit_file=""
  if [ "$SKIP_UNIT_INSTALL" -eq 0 ]; then
    if [ "$UNIT_SRC_EXPLICIT" -eq 1 ]; then
      validate_legacy_runner_unit_file "$UNIT_SRC" "$legacy_unit_sha" \
        || die "Explicit --unit-src (${UNIT_SRC}) is not a valid compatible legacy runner unit"
      legacy_unit_file="$UNIT_SRC"
    else
      local cand
      if [ -d "${BASE_DIR}/backups" ]; then
        while IFS= read -r cand; do
          if validate_legacy_runner_unit_file "$cand" "$legacy_unit_sha"; then
            legacy_unit_file="$cand"
            break
          fi
        done < <(find "${BASE_DIR}/backups" -maxdepth 2 -type f -name "${RUNNER_SERVICE_NAME}" 2>/dev/null | sort -r)
      fi
      [ -n "$legacy_unit_file" ] || die "Refusing legacy downgrade: no verified compatible legacy ${RUNNER_SERVICE_NAME} unit found in backups or --unit-src"
    fi
  else
    [ ! -e "${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}" ] || die "Refusing --skip-unit-install downgrade: ${BROKER_SERVICE_NAME} must not remain active"
    validate_legacy_runner_unit_file "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}" "$legacy_unit_sha" \
      || die "Refusing --skip-unit-install downgrade: active ${RUNNER_SERVICE_NAME} is not a compatible legacy unit"
  fi

  verify_clean_host_state_for_migration
  create_migration_backup
  begin_journal_tx "downgrade_legacy"
  record_journal_step "preconditions_and_backup_verified"

  local archive_dir="${BASE_DIR}/backups/legacy-downgrade-state-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  if [ -d "${BASE_DIR}/state" ]; then
    install -d -o root -g root -m 0700 "$archive_dir"
    cp -a "${BASE_DIR}/state/." "$archive_dir/"
    rm -f "${BASE_DIR}/state/initialized.json" "${BASE_DIR}/state/session.json" "${BASE_DIR}/state/broker.lock"
    rmdir "${BASE_DIR}/state/active" 2>/dev/null || true
  fi

  chown -hR "${RUNNER_USER}:${RUNNER_GROUP}" "${BASE_DIR}/jobs" "${BASE_DIR}/state"
  chmod 0711 "${BASE_DIR}/jobs"
  chmod 0700 "${BASE_DIR}/state"
  record_journal_step "state_downgraded"

  atomic_symlink_swap "$prev_target" "$cur_link"
  record_journal_step "pointers_swapped"

  if [ "$SKIP_UNIT_INSTALL" -eq 0 ]; then
    rm -f "${SYSTEMD_DIR}/${BROKER_SERVICE_NAME}" "${SYSTEMD_DIR}/${SLICE_NAME}" "${TMPFILES_DEST}"
    install -o root -g root -m 0644 "$legacy_unit_file" "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}"
    verify_root_owned_nonwritable_path "${SYSTEMD_DIR}/${RUNNER_SERVICE_NAME}" "legacy runner unit" 0
    systemctl daemon-reload
  fi

  verify_installation_hierarchy
  commit_journal_tx
  log "Downgraded to legacy runner release ${prev_target} (private trusted-input verification only; services remain stopped)"
}

perform_install() {
  require_root_linux
  verify_host_dependencies
  acquire_deployment_locks
  verify_installation_hierarchy
  ensure_services_stopped_for_activation

  local avail_kb
  avail_kb="$(df -Pk "$BASE_DIR" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [ -n "$avail_kb" ] && [ "$avail_kb" -lt 1048576 ]; then
    die "Insufficient free disk space under ${BASE_DIR} (need >= 1 GiB, found ${avail_kb} KiB)"
  fi

  local digest_hex="${IMAGE_REF##*@sha256:}"
  local short_sha="${digest_hex:0:12}"
  local installed_at
  installed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local release_id="runner-${short_sha}-$(date -u +%Y%m%dT%H%M%SZ)"
  local releases_dir="${BASE_DIR}/releases"
  local final_dir="${releases_dir}/${release_id}"
  local env_dir="${BASE_DIR}/env"
  local jobs_dir="${BASE_DIR}/jobs"
  local state_dir="${BASE_DIR}/state"

  install -d -o root -g root -m 0755 "$BASE_DIR" "$releases_dir"

  STAGE_DIR="${releases_dir}/.staging-${release_id}-$$"
  mkdir -p "$STAGE_DIR/bin"

  if ! docker image inspect "$IMAGE_REF" >/dev/null 2>&1; then
    log "Pulling immutable runner artifact image ${IMAGE_REF}..."
    docker pull --platform=linux/amd64 "$IMAGE_REF"
  fi

  local img_platform img_oci_rev
  img_platform="$(docker image inspect "$IMAGE_REF" --format '{{.Os}}/{{.Architecture}}')"
  [ "$img_platform" = "linux/amd64" ] || die "Image architecture mismatch: expected linux/amd64, got ${img_platform}"
  img_oci_rev="$(docker image inspect "$IMAGE_REF" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
  if [ -n "$SOURCE_REVISION" ] && [ -n "$img_oci_rev" ] && [ "$SOURCE_REVISION" != "$img_oci_rev" ]; then
    die "Image source revision mismatch: expected ${SOURCE_REVISION}, got ${img_oci_rev}"
  fi
  local resolved_revision="${SOURCE_REVISION:-$img_oci_rev}"
  [ -n "$resolved_revision" ] || resolved_revision="unspecified"

  CONTAINER_ID="$(docker create --platform=linux/amd64 "$IMAGE_REF")"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/runner" "${STAGE_DIR}/runner"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/rootfs" "${STAGE_DIR}/rootfs"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/toolchains" "${STAGE_DIR}/toolchains"
  docker cp "${CONTAINER_ID}:/usr/local/bin/nsjail" "${STAGE_DIR}/bin/nsjail"
  docker cp "${CONTAINER_ID}:/usr/local/bin/oj-broker" "${STAGE_DIR}/bin/oj-broker"
  docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  CONTAINER_ID=""

  verify_release_tree "$STAGE_DIR" 1

  local nsjail_sha256 broker_sha256 unit_sha256 broker_unit_sha256 slice_sha256 tmpfiles_sha256
  nsjail_sha256="$(sha256sum "${STAGE_DIR}/bin/nsjail" | awk '{print $1}')"
  broker_sha256="$(sha256sum "${STAGE_DIR}/bin/oj-broker" | awk '{print $1}')"
  unit_sha256="$(sha256sum "$UNIT_SRC" | awk '{print $1}')"
  broker_unit_sha256="$(sha256sum "$BROKER_UNIT_SRC" | awk '{print $1}')"
  slice_sha256="$(sha256sum "$SLICE_SRC" | awk '{print $1}')"
  tmpfiles_sha256="$(sha256sum "$TMPFILES_SRC" | awk '{print $1}')"

  cat > "${STAGE_DIR}/RELEASE_METADATA" <<EOF
RUNNER_IMAGE=${IMAGE_REF}
RUNNER_SOURCE_REVISION=${resolved_revision}
EXPECTED_BACKEND_IMAGE=${BACKEND_IMAGE_REF:-unspecified}
INSTALL_DIR=${final_dir}
SYSTEMD_CONFIG_VERSION=${SYSTEMD_CONFIG_VERSION}
SYSTEMD_UNIT_SHA256=${unit_sha256}
SYSTEMD_BROKER_UNIT_SHA256=${broker_unit_sha256}
SYSTEMD_SLICE_SHA256=${slice_sha256}
TMPFILES_SHA256=${tmpfiles_sha256}
INSTALLED_AT_UTC=${installed_at}
ARCHITECTURE=${img_platform}
NODE_VERSION=$(node -v)
NSJAIL_SHA256=${nsjail_sha256}
OJ_BROKER_SHA256=${broker_sha256}
BROKER_SCHEMA_VERSION=${BROKER_SCHEMA_VERSION}
EOF

  node -e '
    const fs = require("node:fs");
    const [outPath, runnerImage, sourceRevision, backendImage, installDir, unitVersion, unitSha, brokerUnitSha, sliceSha, tmpfilesSha, installedAt, arch, nodeVer, nsjailSha, brokerSha, schemaVer] = process.argv.slice(1);
    const manifest = {
      runner_image: runnerImage,
      runner_source_revision: sourceRevision,
      expected_backend_image: backendImage,
      install_dir: installDir,
      systemd_config_version: unitVersion,
      systemd_unit_sha256: unitSha,
      systemd_broker_unit_sha256: brokerUnitSha,
      systemd_slice_sha256: sliceSha,
      tmpfiles_sha256: tmpfilesSha,
      installed_at_utc: installedAt,
      architecture: arch,
      node_version: nodeVer,
      nsjail_sha256: nsjailSha,
      oj_broker_sha256: brokerSha,
      broker_schema_version: Number(schemaVer),
    };
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o444 });
  ' \
    "${STAGE_DIR}/manifest.json" \
    "$IMAGE_REF" \
    "$resolved_revision" \
    "${BACKEND_IMAGE_REF:-unspecified}" \
    "$final_dir" \
    "$SYSTEMD_CONFIG_VERSION" \
    "$unit_sha256" \
    "$broker_unit_sha256" \
    "$slice_sha256" \
    "$tmpfiles_sha256" \
    "$installed_at" \
    "$img_platform" \
    "$(node -v)" \
    "$nsjail_sha256" \
    "$broker_sha256" \
    "$BROKER_SCHEMA_VERSION"

  # Read-only host state & existing-account checks BEFORE any state/account mutation
  validate_existing_service_accounts
  verify_clean_host_state_for_migration "${STAGE_DIR}/bin/oj-broker"

  # Ownership & permissions matrix on staged release before activation
  chown root:root "$STAGE_DIR"
  chmod 0755 "$STAGE_DIR"
  chown -hR root:root "${STAGE_DIR}/runner" "${STAGE_DIR}/rootfs" "${STAGE_DIR}/toolchains"
  chmod -R u=rX,g=rX,o=rX "${STAGE_DIR}/runner" "${STAGE_DIR}/rootfs" "${STAGE_DIR}/toolchains"
  chown root:root "${STAGE_DIR}/RELEASE_METADATA" "${STAGE_DIR}/manifest.json"
  chmod 0444 "${STAGE_DIR}/RELEASE_METADATA" "${STAGE_DIR}/manifest.json"
  if getent group "$BROKER_GROUP" >/dev/null 2>&1; then
    chown root:"${BROKER_GROUP}" "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail" "${STAGE_DIR}/bin/oj-broker"
  else
    chown root:root "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail" "${STAGE_DIR}/bin/oj-broker"
  fi
  chmod 0750 "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail" "${STAGE_DIR}/bin/oj-broker"
  verify_target_release_provenance "$STAGE_DIR" 1

  # Pre-transaction native offline release verification (never leaves incomplete journal on bad artifact)
  local stage_rel_id
  stage_rel_id="$(basename "$STAGE_DIR")"
  "${STAGE_DIR}/bin/oj-broker" \
    --verify-release \
    --release-root "$releases_dir" \
    --release-id "$stage_rel_id" \
    || die "Native offline release verification failed for staged release ${STAGE_DIR}"

  local broker_existed_before=0
  if id -u "$BROKER_USER" >/dev/null 2>&1; then
    broker_existed_before=1
    runuser -u "$BROKER_USER" -- "${STAGE_DIR}/bin/oj-broker" \
      --verify-release \
      --release-root "$releases_dir" \
      --release-id "$stage_rel_id" \
      || die "Broker-identity native release verification failed for staged release ${STAGE_DIR}"
  fi

  # Begin transactional migration after all read-only & artifact checks pass
  create_migration_backup
  begin_journal_tx "install"
  ensure_service_accounts
  chown root:"${BROKER_GROUP}" "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail" "${STAGE_DIR}/bin/oj-broker"
  chmod 0750 "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail" "${STAGE_DIR}/bin/oj-broker"
  if [ "$broker_existed_before" -eq 0 ]; then
    runuser -u "$BROKER_USER" -- "${STAGE_DIR}/bin/oj-broker" \
      --verify-release \
      --release-root "$releases_dir" \
      --release-id "$stage_rel_id" \
      || die "Broker-identity native release verification failed for staged release ${STAGE_DIR}"
  fi
  record_journal_step "preconditions_and_artifacts_verified"

  install -d -o root -g root -m 0700 "$env_dir"
  install -d -o "${BROKER_USER}" -g "${BROKER_GROUP}" -m 0711 "$jobs_dir"
  install -d -o "${BROKER_USER}" -g "${BROKER_GROUP}" -m 0700 "$state_dir"
  chown "${BROKER_USER}:${BROKER_GROUP}" "$jobs_dir" "$state_dir"
  chmod 0711 "$jobs_dir"
  chmod 0700 "$state_dir"

  mv -T "$STAGE_DIR" "$final_dir"
  STAGE_DIR=""
  record_journal_step "release_staged"

  if [ ! -f "${state_dir}/initialized.json" ]; then
    runuser -u "$BROKER_USER" -- "${final_dir}/bin/oj-broker" \
      --init-state \
      --state-root "$state_dir" \
      --broker-user "$BROKER_USER" \
      --profile azure-small
  fi
  verify_clean_broker_state_native "$state_dir" "${final_dir}/bin/oj-broker"
  record_journal_step "state_migrated"

  local prev_target=""
  if [ -L "${BASE_DIR}/current" ]; then
    prev_target="$(readlink -f "${BASE_DIR}/current" || true)"
    if [ -n "$prev_target" ]; then
      validate_release_target_dir "$prev_target"
    fi
  fi
  if [ -n "$prev_target" ] && [ -d "$prev_target" ] && [ "$prev_target" != "$final_dir" ]; then
    atomic_symlink_swap "$prev_target" "${BASE_DIR}/previous"
  fi
  atomic_symlink_swap "$final_dir" "${BASE_DIR}/current"
  chown -h root:root "${BASE_DIR}/current"
  if [ -L "${BASE_DIR}/previous" ]; then
    chown -h root:root "${BASE_DIR}/previous"
  fi
  record_journal_step "pointers_swapped"

  install_and_verify_systemd_units
  verify_installation_hierarchy
  commit_journal_tx

  log "Installed separated broker + runner release at ${final_dir} (services remain stopped)"
}

case "$MODE" in
  rollback) perform_rollback ;;
  downgrade_legacy) perform_downgrade_legacy ;;
  *) perform_install ;;
esac
