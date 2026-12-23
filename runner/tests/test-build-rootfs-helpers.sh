#!/usr/bin/env bash
set -euo pipefail

# Isolated unit tests for packaging helpers in runner/scripts/build-rootfs.sh (Phase 11.1.7E.4.1).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOTFS_SH="${REPO_ROOT}/runner/scripts/build-rootfs.sh"

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf -- "$TMP_ROOT"' EXIT

TRUSTED_PKG="${TMP_ROOT}/trusted-pkg"
mkdir -p "${TRUSTED_PKG}/lib/x86_64-linux-gnu" "${TRUSTED_PKG}/etc/java-17-openjdk/security"

export OJ_BUILD_ROOTFS_SOURCE_ONLY=1
export BASE_DIR="${TMP_ROOT}/opt"
export ROOTFS_DIR="${BASE_DIR}/rootfs"
export TOOLCHAINS_DIR="${BASE_DIR}/toolchains"
export JOBS_DIR="${BASE_DIR}/jobs"
export RUNNER_DIR="${BASE_DIR}/runner"
export OJ_TRUSTED_PKG_PREFIXES="/usr/lib:/lib:/lib64:${TRUSTED_PKG}"

# shellcheck source=../scripts/build-rootfs.sh
source "$BUILD_ROOTFS_SH"

# 1. GCC-style versioned-library symlink materialization (copy_real_and_link)
printf 'ELF_LIB' > "${TRUSTED_PKG}/lib/x86_64-linux-gnu/libmvec.so.1.real"
ln -sfn "libmvec.so.1.real" "${TRUSTED_PKG}/lib/x86_64-linux-gnu/libmvec.so.1"
DEST1="${TMP_ROOT}/dest1"
mkdir -p "$DEST1"
copy_real_and_link "${TRUSTED_PKG}/lib/x86_64-linux-gnu/libmvec.so.1" "$DEST1" "/lib/x86_64-linux-gnu/libmvec.so.1"
[ -f "${DEST1}/lib/x86_64-linux-gnu/libmvec.so.1.real" ]
[ -L "${DEST1}/lib/x86_64-linux-gnu/libmvec.so.1" ]
[ "$(readlink "${DEST1}/lib/x86_64-linux-gnu/libmvec.so.1")" = "libmvec.so.1.real" ]
echo "PASS helper_1_gcc_versioned_lib_materialization"

# 2. Missing required source file fails closed
set +e
OUT2="$(materialize_regular_file "${TRUSTED_PKG}/missing.cfg" "${TMP_ROOT}/out2.cfg" 1 2>&1)"
RC2=$?
set -e
[ "$RC2" -ne 0 ] || { echo "FAIL: missing required source file did not fail" >&2; exit 1; }
printf '%s\n' "$OUT2" | grep -q 'Missing required source file'
echo "PASS helper_2_missing_required_source_rejected"

# 3. Disallowed canonical source path fails closed
EVIL_FILE="${TMP_ROOT}/untrusted.so"
printf 'EVIL' > "$EVIL_FILE"
set +e
OUT3="$(copy_real_and_link "$EVIL_FILE" "$DEST1" "/lib/x86_64-linux-gnu/untrusted.so" 2>&1)"
RC3=$?
set -e
[ "$RC3" -ne 0 ] || { echo "FAIL: disallowed canonical source path was accepted" >&2; exit 1; }
printf '%s\n' "$OUT3" | grep -q 'Disallowed canonical source path'
echo "PASS helper_3_disallowed_canonical_source_rejected"

# 4. Failed tree inspection (nonexistent directory / find failure) propagates
set +e
OUT4="$(materialize_toolchain_symlinks "${TMP_ROOT}/nonexistent-tc" 2>&1)"
RC4=$?
set -e
[ "$RC4" -ne 0 ] || { echo "FAIL: nonexistent tree did not fail" >&2; exit 1; }
printf '%s\n' "$OUT4" | grep -q 'Invalid toolchain root'
echo "PASS helper_4_failed_tree_inspection_propagates"

# 5. Escaping symlink rejected by audit_packaged_trees
LANGUAGES=(c)
mkdir -p "${TOOLCHAINS_DIR}/c/bin" "${ROOTFS_DIR}/c/usr/bin"
printf '#!/bin/sh\nexit 0\n' > "${TOOLCHAINS_DIR}/c/bin/gcc"
ln -sfn "/opt/toolchain/../../etc/passwd" "${ROOTFS_DIR}/c/usr/bin/escape"
set +e
OUT5="$(audit_packaged_trees 2>&1)"
RC5=$?
set -e
[ "$RC5" -ne 0 ] || { echo "FAIL: escaping /opt/toolchain alias was accepted" >&2; exit 1; }
printf '%s\n' "$OUT5" | grep -q 'Escaping /opt/toolchain alias'
echo "PASS helper_5_escaping_symlink_rejected"

# 6. Valid Java configuration materialization via materialize_toolchain_symlinks
printf 'java.security=ok\n' > "${TRUSTED_PKG}/etc/java-17-openjdk/security/java.security"
TC_JAVA="${TMP_ROOT}/tc-java"
mkdir -p "${TC_JAVA}/conf/security"
ln -sfn "${TRUSTED_PKG}/etc/java-17-openjdk/security/java.security" "${TC_JAVA}/conf/security/java.security"
materialize_toolchain_symlinks "$TC_JAVA"
[ -f "${TC_JAVA}/conf/security/java.security" ] && [ ! -L "${TC_JAVA}/conf/security/java.security" ]
grep -q 'java.security=ok' "${TC_JAVA}/conf/security/java.security"
echo "PASS helper_6_valid_java_config_materialization"

# 7. Missing required dynamic dependency rejected by copy_ldd_deps (and GNU ld script accepted)
LD_SCRIPT="${TMP_ROOT}/libc.so"
printf '/* GNU ld script\n   Use the shared library */\n' > "$LD_SCRIPT"
copy_ldd_deps "$LD_SCRIPT" "$DEST1"

STUB_LDD_DIR="${TMP_ROOT}/stub-ldd"
mkdir -p "$STUB_LDD_DIR"
cat > "${STUB_LDD_DIR}/ldd" <<'EOF'
#!/usr/bin/env bash
echo "	libmissing.so.9 => not found"
exit 0
EOF
chmod +x "${STUB_LDD_DIR}/ldd"
set +e
OUT7="$(PATH="${STUB_LDD_DIR}:${PATH}" copy_ldd_deps "/bin/sh" "$DEST1" 2>&1)"
RC7=$?
set -e
[ "$RC7" -ne 0 ] || { echo "FAIL: unresolved ldd dependency was accepted" >&2; exit 1; }
printf '%s\n' "$OUT7" | grep -q 'Unresolved dynamic dependency'
echo "PASS helper_7_missing_dynamic_dependency_rejected"
