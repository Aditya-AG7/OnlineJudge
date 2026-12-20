#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_UNIT_SRC="$(cd "${SCRIPT_DIR}/.." && pwd)/systemd/onlinejudge-runner.service"
SYSTEMD_UNIT_DEST="/etc/systemd/system/onlinejudge-runner.service"
RUNNER_SERVICE_NAME="onlinejudge-runner.service"
RUNNER_USER="oj-runner"
RUNNER_GROUP="oj-runner"

MODE="install"
IMAGE_REF=""
BACKEND_IMAGE_REF=""
SOURCE_REVISION=""
SYSTEMD_CONFIG_VERSION="phase-11.1.4d.14.10"
BASE_DIR="/opt/onlinejudge"
UNIT_SRC="${DEFAULT_UNIT_SRC}"
VALIDATE_ONLY=0
SKIP_UNIT_INSTALL=0

CONTAINER_ID=""
STAGE_DIR=""

usage() {
  cat <<'EOF'
Usage:
  install-runner.sh --image <ghcr-digest-ref> [--backend-image <ghcr-digest-ref>] [--source-revision <sha>] [--base-dir /opt/onlinejudge] [--unit-src <path>] [--skip-unit-install] [--validate-only]
  install-runner.sh --rollback [--base-dir /opt/onlinejudge] [--unit-src <path>] [--skip-unit-install] [--validate-only]

Options:
  --image <ref>             Immutable digest-pinned GHCR runner image reference (e.g. ghcr.io/owner/repo-runner@sha256:<64-hex>)
  --backend-image <ref>     Expected immutable digest-pinned backend image reference recorded in release manifest
  --source-revision <sha>   Expected Git commit revision for release manifest
  --rollback                Atomically switch /opt/onlinejudge/current back to /opt/onlinejudge/previous
  --base-dir <path>         Target installation root (default: /opt/onlinejudge)
  --unit-src <path>         Path to onlinejudge-runner.service template
  --skip-unit-install       Do not copy systemd unit or run systemctl daemon-reload
  --validate-only           Validate arguments and exit without requiring root/Docker/Linux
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
  [ "$uid" = "0" ] || die "Security violation: ${label} (${target}) must be owned by root (uid 0, found uid ${uid}). Remediate with sudo chown root:root ${target}"
  [ "$((8#$perm & 8#022))" -eq 0 ] || die "Security violation: ${label} (${target}) has group/world write permission (${perm}). Remediate with sudo chmod go-w ${target}"
}

verify_installation_hierarchy() {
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

  if [ -e "${BASE_DIR}/deploy/scripts/install-runner.sh" ]; then
    verify_root_owned_nonwritable_path "${BASE_DIR}/deploy/scripts/install-runner.sh" "installer script" 0
  fi

  local self_path
  self_path="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
  case "$self_path" in
    "${BASE_DIR}/"*)
      verify_root_owned_nonwritable_path "$self_path" "active installer script" 0
      ;;
  esac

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
    --base-dir)
      [ "$#" -ge 2 ] || die "--base-dir requires a value"
      BASE_DIR="${2%/}"
      [ -n "$BASE_DIR" ] || BASE_DIR="/"
      shift 2
      ;;
    --unit-src)
      [ "$#" -ge 2 ] || die "--unit-src requires a value"
      UNIT_SRC="$2"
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
  die "--image and --backend-image cannot be combined with --rollback"
fi

if [ "$VALIDATE_ONLY" -eq 1 ]; then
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

ensure_services_stopped_for_activation() {
  if systemctl is-active --quiet "$RUNNER_SERVICE_NAME"; then
    die "Refusing activation while ${RUNNER_SERVICE_NAME} is active. Stop runner first: sudo systemctl stop ${RUNNER_SERVICE_NAME}"
  fi
  if [ "$(systemctl show -p ActiveState --value "$RUNNER_SERVICE_NAME" 2>/dev/null || true)" = "activating" ]; then
    die "Refusing activation while ${RUNNER_SERVICE_NAME} is activating"
  fi

  local running_backend
  running_backend="$(docker ps -q --filter "label=com.docker.compose.service=backend" --filter "status=running" 2>/dev/null || true)"
  if [ -n "$running_backend" ]; then
    die "Refusing runner release change while backend container (${running_backend}) is running. Stop backend first."
  fi
}

atomic_symlink_swap() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.next.$$"
  ln -sfnT "$target" "$tmp_link"
  chown -h root:root "$tmp_link"
  mv -Tf "$tmp_link" "$link_path"
}

install_and_verify_systemd_unit() {
  if [ "$SKIP_UNIT_INSTALL" -eq 1 ]; then
    return 0
  fi
  [ -f "$UNIT_SRC" ] && [ ! -L "$UNIT_SRC" ] || die "Systemd unit template must be a regular non-symlink file: ${UNIT_SRC}"
  install -o root -g root -m 0644 "$UNIT_SRC" "$SYSTEMD_UNIT_DEST"
  cmp -s "$UNIT_SRC" "$SYSTEMD_UNIT_DEST" || die "Installed systemd unit mismatch at ${SYSTEMD_UNIT_DEST}"
  verify_root_owned_nonwritable_path "$SYSTEMD_UNIT_DEST" "installed systemd unit" 0
  systemctl daemon-reload
  local load_state
  load_state="$(systemctl show -p LoadState --value "$RUNNER_SERVICE_NAME" 2>/dev/null || true)"
  [ "$load_state" = "loaded" ] || die "Expected systemd unit LoadState=loaded for ${RUNNER_SERVICE_NAME}, got: ${load_state}"
  log "Installed and reloaded systemd unit at ${SYSTEMD_UNIT_DEST}"
}

verify_release_tree() {
  local dir="$1"

  # Reject any bundled environment files or accidental backend assets
  if find "$dir/runner" -maxdepth 3 -name ".env*" | grep -q .; then
    die "Unexpected .env file detected inside runner payload at ${dir}"
  fi
  [ ! -e "$dir/runner/backend" ] || die "Unexpected backend files inside runner payload at ${dir}"

  # Verify nsjail binary linkage and required cgroups v2 / seccomp flags
  [ -f "$dir/bin/nsjail" ] && [ ! -L "$dir/bin/nsjail" ] && [ -x "$dir/bin/nsjail" ] || die "nsjail binary is missing, symlinked, or not executable in ${dir}"
  local nsjail_ldd
  nsjail_ldd="$(ldd "$dir/bin/nsjail" 2>&1)" || die "ldd failed on nsjail"
  if printf '%s\n' "$nsjail_ldd" | grep -q "not found"; then
    printf '%s\n' "$nsjail_ldd" >&2
    die "nsjail has missing shared libraries on this host"
  fi

  local nsjail_help
  nsjail_help="$("$dir/bin/nsjail" --help 2>&1 || true)"
  for flag in --use_cgroupv2 --cgroupv2_mount --chroot --seccomp_policy --user; do
    if ! printf '%s\n' "$nsjail_help" | grep -q -- "$flag"; then
      die "nsjail --help missing expected flag: ${flag}"
    fi
  done

  # Verify 5 language toolchains, rootfs layout, and intended sandbox-internal symlinks (without dereferencing on host)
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

  # Verify seccomp policies and Node runner runtime files
  for policy in compile.kafel c.kafel cpp.kafel python.kafel java.kafel javascript.kafel; do
    [ -s "$dir/runner/config/seccomp/$policy" ] || die "Missing seccomp policy: $policy"
  done

  for req_js in \
    server.js \
    src/app.js \
    src/cgroups.js \
    src/cleanupState.js \
    src/executionEngine.js \
    src/healthcheck.js \
    src/sandboxRunner.js \
    src/seccomp.js \
    src/startupCleanup.js \
    src/workspace.js; do
    [ -f "$dir/runner/$req_js" ] || die "Missing runner runtime module: $req_js"
    node --check "$dir/runner/$req_js"
  done

  [ -d "$dir/runner/node_modules/express" ] || die "Missing production dependency express"
  node -e 'require(process.argv[1])' "$dir/runner/node_modules/express"
}

perform_rollback() {
  require_root_linux
  command -v systemctl >/dev/null 2>&1 || die "systemctl is required"
  command -v node >/dev/null 2>&1 || die "node is required"
  verify_installation_hierarchy
  ensure_services_stopped_for_activation

  local prev_link="${BASE_DIR}/previous"
  local cur_link="${BASE_DIR}/current"
  [ -L "$prev_link" ] || die "No previous release symlink found at ${prev_link} (nothing to roll back)"

  local prev_raw prev_target
  prev_raw="$(readlink "$prev_link")"
  prev_target="$(readlink -f "$prev_link")"
  validate_release_target_dir "$prev_target"
  [ "$prev_raw" = "$prev_target" ] || [ -d "$prev_target" ]

  local owner_uid owner_perm
  owner_uid="$(stat -c '%u' "$prev_target")"
  owner_perm="$(stat -c '%a' "$prev_target")"
  [ "$owner_uid" = "0" ] || die "Refusing rollback to non-root-owned release directory: ${prev_target}"
  [ "$((8#$owner_perm & 8#022))" -eq 0 ] || die "Refusing rollback to group/world-writable release directory (${owner_perm}): ${prev_target}"

  verify_release_tree "$prev_target"
  [ -f "${prev_target}/manifest.json" ] || die "Missing manifest.json in rollback target ${prev_target}"

  local old_current=""
  if [ -L "$cur_link" ]; then
    old_current="$(readlink -f "$cur_link" || true)"
  fi

  atomic_symlink_swap "$prev_target" "$cur_link"
  if [ -n "$old_current" ] && [ -d "$old_current" ] && [ "$old_current" != "$prev_target" ]; then
    validate_release_target_dir "$old_current"
    atomic_symlink_swap "$old_current" "$prev_link"
  fi

  install_and_verify_systemd_unit
  log "Rolled back ${cur_link} -> ${prev_target}"
  log "Verify systemd unit, /opt/onlinejudge/env/*.prod.env, backend image, and docker-compose.prod.yml match before starting services."
}

verify_host_dependencies() {
  for bin in docker node systemctl ldd sha256sum find cmp stat readlink; do
    command -v "$bin" >/dev/null 2>&1 || die "Required command not found in PATH: ${bin}"
  done

  local node_bin node_ver
  node_bin="$(command -v node)"
  [ "$node_bin" = "/usr/bin/node" ] || die "Expected /usr/bin/node for systemd ExecStart (found: ${node_bin})"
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

ensure_runner_account() {
  if ! getent group "$RUNNER_GROUP" >/dev/null 2>&1; then
    groupadd --system "$RUNNER_GROUP"
  fi
  if ! id -u "$RUNNER_USER" >/dev/null 2>&1; then
    useradd --system --gid "$RUNNER_GROUP" --no-create-home --shell /usr/sbin/nologin "$RUNNER_USER"
  fi
  local user_groups
  user_groups="$(id -nG "$RUNNER_USER")"
  for g in $user_groups; do
    if [ "$g" = "docker" ]; then
      die "Security violation: ${RUNNER_USER} must NOT belong to the docker group"
    fi
  done
}

perform_install() {
  require_root_linux
  verify_host_dependencies
  ensure_runner_account
  verify_installation_hierarchy
  ensure_services_stopped_for_activation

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
  install -d -o root -g root -m 0700 "$env_dir"
  install -d -o "${RUNNER_USER}" -g "${RUNNER_GROUP}" -m 0711 "$jobs_dir"
  install -d -o "${RUNNER_USER}" -g "${RUNNER_GROUP}" -m 0700 "$state_dir"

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
  local resolved_revision="${SOURCE_REVISION:-$img_oci_rev}"
  [ -n "$resolved_revision" ] || resolved_revision="unspecified"

  # Create extraction container ONLY; never start it
  CONTAINER_ID="$(docker create --platform=linux/amd64 "$IMAGE_REF")"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/runner" "${STAGE_DIR}/runner"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/rootfs" "${STAGE_DIR}/rootfs"
  docker cp "${CONTAINER_ID}:/opt/onlinejudge/toolchains" "${STAGE_DIR}/toolchains"
  docker cp "${CONTAINER_ID}:/usr/local/bin/nsjail" "${STAGE_DIR}/bin/nsjail"

  docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true
  CONTAINER_ID=""

  verify_release_tree "$STAGE_DIR"

  local nsjail_sha256 unit_sha256
  nsjail_sha256="$(sha256sum "${STAGE_DIR}/bin/nsjail" | awk '{print $1}')"
  if [ -f "$UNIT_SRC" ]; then
    unit_sha256="$(sha256sum "$UNIT_SRC" | awk '{print $1}')"
  else
    unit_sha256="skipped"
  fi

  cat > "${STAGE_DIR}/RELEASE_METADATA" <<EOF
RUNNER_IMAGE=${IMAGE_REF}
RUNNER_SOURCE_REVISION=${resolved_revision}
EXPECTED_BACKEND_IMAGE=${BACKEND_IMAGE_REF:-unspecified}
INSTALL_DIR=${final_dir}
SYSTEMD_CONFIG_VERSION=${SYSTEMD_CONFIG_VERSION}
SYSTEMD_UNIT_SHA256=${unit_sha256}
INSTALLED_AT_UTC=${installed_at}
ARCHITECTURE=${img_platform}
NODE_VERSION=$(node -v)
NSJAIL_SHA256=${nsjail_sha256}
EOF

  node -e '
    const fs = require("node:fs");
    const [outPath, runnerImage, sourceRevision, backendImage, installDir, unitVersion, unitSha, installedAt, arch, nodeVer, nsjailSha] = process.argv.slice(1);
    const manifest = {
      runner_image: runnerImage,
      runner_source_revision: sourceRevision,
      expected_backend_image: backendImage,
      install_dir: installDir,
      systemd_config_version: unitVersion,
      systemd_unit_sha256: unitSha,
      installed_at_utc: installedAt,
      architecture: arch,
      node_version: nodeVer,
      nsjail_sha256: nsjailSha,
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
    "$installed_at" \
    "$img_platform" \
    "$(node -v)" \
    "$nsjail_sha256"

  chown root:"${RUNNER_GROUP}" "$STAGE_DIR"
  chmod 0750 "$STAGE_DIR"
  chown -hR root:"${RUNNER_GROUP}" "${STAGE_DIR}/runner"
  chmod -R u=rX,g=rX,o= "${STAGE_DIR}/runner"
  chown root:"${RUNNER_GROUP}" "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail"
  chmod 0750 "${STAGE_DIR}/bin" "${STAGE_DIR}/bin/nsjail"
  chown -hR root:root "${STAGE_DIR}/rootfs" "${STAGE_DIR}/toolchains"
  chown root:"${RUNNER_GROUP}" "${STAGE_DIR}/RELEASE_METADATA" "${STAGE_DIR}/manifest.json"
  chmod 0440 "${STAGE_DIR}/RELEASE_METADATA" "${STAGE_DIR}/manifest.json"

  mv -T "$STAGE_DIR" "$final_dir"
  STAGE_DIR=""

  local prev_target=""
  if [ -L "${BASE_DIR}/current" ]; then
    prev_target="$(readlink -f "${BASE_DIR}/current" || true)"
    if [ -n "$prev_target" ]; then
      validate_release_target_dir "$prev_target"
    fi
  fi

  if [ -n "$prev_target" ] && [ -d "$prev_target" ] && [ "$prev_target" != "$final_dir" ]; then
    atomic_symlink_swap "$prev_target" "${BASE_DIR}/previous"
  else
    log "No previous host-native release exists yet (initial installation); rollback is unavailable until a subsequent release is installed."
  fi

  atomic_symlink_swap "$final_dir" "${BASE_DIR}/current"
  chown -h root:root "${BASE_DIR}/current"
  if [ -L "${BASE_DIR}/previous" ]; then
    chown -h root:root "${BASE_DIR}/previous"
  fi
  install_and_verify_systemd_unit
  verify_installation_hierarchy

  log "Installed host-native runner release at ${final_dir}"
  log "Active release symlink: ${BASE_DIR}/current -> $(readlink -f "${BASE_DIR}/current")"
  log "Existing files in ${env_dir} and ${state_dir} were preserved untouched."
}

if [ "$MODE" = "rollback" ]; then
  perform_rollback
else
  perform_install
fi
