#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
ROOTFS_DIR="$BASE_DIR/rootfs"
TOOLCHAINS_DIR="$BASE_DIR/toolchains"
JOBS_DIR="$BASE_DIR/jobs"
RUNNER_DIR="$BASE_DIR/runner"

LANGUAGES=(c cpp python java javascript)
OJ_TRUSTED_PKG_PREFIXES="${OJ_TRUSTED_PKG_PREFIXES:-/usr/lib:/lib:/lib64:/usr/bin:/usr/libexec:/usr/include:/etc/java-17-openjdk:/etc/ssl/certs/java:/usr/share/publicsuffix}"

if [ "${OJ_BUILD_ROOTFS_SOURCE_ONLY:-0}" != "1" ]; then
  mkdir -p "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR" "$JOBS_DIR"
  chown root:root "$BASE_DIR" "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR" "$JOBS_DIR"
  chmod 0755 "$BASE_DIR" "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR"
  chmod 0711 "$JOBS_DIR"
fi

map_usr_path() {
  local p="$1"
  case "$p" in
    /lib/*) printf '/usr%s\n' "$p" ;;
    /lib64/*) printf '/usr%s\n' "$p" ;;
    /bin/*) printf '/usr%s\n' "$p" ;;
    /sbin/*) printf '/usr%s\n' "$p" ;;
    *) printf '%s\n' "$p" ;;
  esac
}

die_pkg() {
  printf '[build-rootfs] ERROR: %s\n' "$*" >&2
  exit 1
}

is_trusted_source_path() {
  local resolved_abs="$1"
  local IFS=':'
  local prefix
  for prefix in $OJ_TRUSTED_PKG_PREFIXES; do
    [ -n "$prefix" ] || continue
    prefix="${prefix%/}"
    if [ "$resolved_abs" = "$prefix" ] || [[ "$resolved_abs" == "${prefix}/"* ]]; then
      return 0
    fi
  done
  return 1
}

# Copies a regular file (resolving symlinks against trusted host paths) into dest_root
# and creates a self-contained relative symlink if mapped_src != mapped_real.
copy_real_and_link() {
  local src="$1"
  local dest_root="$2"
  local mapped_override="${3:-}"
  [ -e "$src" ] || [ -L "$src" ] || return 0

  local real mapped_src mapped_real
  real="$(readlink -f "$src" 2>/dev/null || true)"
  [ -n "$real" ] && [ -f "$real" ] || die_pkg "Unresolvable or non-regular source file: ${src}"
  is_trusted_source_path "$real" || die_pkg "Disallowed canonical source path outside trusted package directories: ${real}"

  if [ -n "$mapped_override" ]; then
    mapped_src="$mapped_override"
    mapped_real="$(dirname "$mapped_override")/$(basename "$real")"
  else
    mapped_src="$(map_usr_path "$src")"
    mapped_real="$(map_usr_path "$real")"
  fi

  mkdir -p "$dest_root$(dirname "$mapped_real")" "$dest_root$(dirname "$mapped_src")"
  if [ ! -e "$dest_root$mapped_real" ]; then
    cp -p "$real" "$dest_root$mapped_real"
  fi

  if [ "$mapped_src" != "$mapped_real" ] && [ ! -e "$dest_root$mapped_src" ] && [ ! -L "$dest_root$mapped_src" ]; then
    local src_dir real_dir rel_target
    src_dir="$(dirname "$mapped_src")"
    real_dir="$(dirname "$mapped_real")"
    if [ "$src_dir" = "$real_dir" ]; then
      ln -s "$(basename "$mapped_real")" "$dest_root$mapped_src"
    else
      rel_target="$(realpath --relative-to="$src_dir" "$mapped_real")"
      ln -s "$rel_target" "$dest_root$mapped_src"
    fi
  fi
}

# Materializes a regular file directly at dest_path (no symlink).
materialize_regular_file() {
  local src="$1"
  local dest_path="$2"
  local required="${3:-1}"
  if [ ! -e "$src" ] && [ ! -L "$src" ]; then
    [ "$required" -eq 0 ] && return 0
    die_pkg "Missing required source file: ${src}"
  fi
  local real
  real="$(readlink -f "$src" 2>/dev/null || true)"
  if [ -z "$real" ] || [ ! -f "$real" ]; then
    [ "$required" -eq 0 ] && return 0
    die_pkg "Source does not resolve to a regular file: ${src}"
  fi
  is_trusted_source_path "$real" || die_pkg "Disallowed canonical source path outside trusted package directories: ${real}"
  mkdir -p "$(dirname "$dest_path")"
  rm -f "$dest_path"
  cp -p "$real" "$dest_path"
}

copy_ldd_deps() {
  local target="$1"
  local dest_root="$2"
  local ldd_out="" ldd_rc=0 dep

  if head -c 64 "$target" 2>/dev/null | grep -q 'GNU ld script'; then
    return 0
  fi

  set +e
  ldd_out="$(ldd "$target" 2>&1)"
  ldd_rc=$?
  set -e

  if [ "$ldd_rc" -ne 0 ]; then
    if printf '%s\n' "$ldd_out" | grep -qE 'not a dynamic executable|statically linked'; then
      return 0
    fi
    die_pkg "ldd failed inspecting ${target}: ${ldd_out}"
  fi

  if printf '%s\n' "$ldd_out" | grep -q 'not found'; then
    die_pkg "Unresolved dynamic dependency in ${target}: ${ldd_out}"
  fi

  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    copy_real_and_link "$dep" "$dest_root"
  done < <(printf '%s\n' "$ldd_out" | awk '/=> \// {print $3} /^\t\// {print $1}' | sort -u)
}

# Resolves any dangling or absolute symlinks inside a toolchain directory against
# trusted host system library directories (/usr/lib, /lib, /etc) so the toolchain
# tree is 100% self-contained with relative links and real regular files.
materialize_toolchain_symlinks() {
  local tc_root="$1"
  local tc_abs link link_target link_dir resolved_in_tc host_candidate host_real tmp_links
  tc_abs="$(readlink -f "$tc_root" 2>/dev/null || true)"
  [ -n "$tc_abs" ] && [ -d "$tc_abs" ] || die_pkg "Invalid toolchain root for symlink materialization: ${tc_root}"

  tmp_links="$(mktemp)"
  if ! find "$tc_abs" -type l -print0 > "$tmp_links"; then
    rm -f "$tmp_links"
    die_pkg "find failed scanning symlinks in ${tc_root}"
  fi

  while IFS= read -r -d '' link; do
    link_target="$(readlink "$link")"
    link_dir="$(dirname "$link")"

    # Check if symlink already resolves cleanly inside tc_abs
    if [[ "$link_target" != /* ]]; then
      resolved_in_tc="$(realpath -m "${link_dir}/${link_target}")"
      if [[ "$resolved_in_tc" == "${tc_abs}/"* ]] && [ -e "$resolved_in_tc" ]; then
        continue
      fi
      # Relative link points to an unpackaged target inside tc_root (e.g., ../../../x86_64-linux-gnu/libasan.so.8)
      if [[ "$resolved_in_tc" == "${tc_abs}/"* ]]; then
        local rel_under_tc="${resolved_in_tc#"${tc_abs}/"}"
        host_candidate="/usr/${rel_under_tc}"
        if [ ! -e "$host_candidate" ] && [ ! -L "$host_candidate" ]; then
          host_candidate="/${rel_under_tc}"
        fi
        if [ -e "$host_candidate" ] || [ -L "$host_candidate" ]; then
          host_real="$(readlink -f "$host_candidate" 2>/dev/null || true)"
          if [ -n "$host_real" ] && [ -f "$host_real" ]; then
            is_trusted_source_path "$host_real" || { rm -f "$tmp_links"; die_pkg "Disallowed canonical source path: ${host_real}"; }
            local target_real_in_tc
            target_real_in_tc="${tc_abs}/$(dirname "$rel_under_tc")/$(basename "$host_real")"
            mkdir -p "$(dirname "$target_real_in_tc")"
            [ -e "$target_real_in_tc" ] || cp -p "$host_real" "$target_real_in_tc"
            if [ "$resolved_in_tc" != "$target_real_in_tc" ] && [ ! -e "$resolved_in_tc" ] && [ ! -L "$resolved_in_tc" ]; then
              ln -s "$(basename "$host_real")" "$resolved_in_tc"
            fi
            continue
          fi
        fi
      fi
      rm -f "$tmp_links"
      die_pkg "Unable to resolve relative symlink inside toolchain ${tc_root}: ${link} -> ${link_target}"
    else
      # Absolute symlink inside toolchain: materialize regular target in place after trusted-source validation
      host_real="$(readlink -f "$link_target" 2>/dev/null || true)"
      if [ -n "$host_real" ] && [ -f "$host_real" ]; then
        is_trusted_source_path "$host_real" || { rm -f "$tmp_links"; die_pkg "Disallowed canonical source path: ${host_real}"; }
        rm -f "$link"
        cp -p "$host_real" "$link"
      else
        rm -f "$tmp_links"
        die_pkg "Unable to materialize absolute symlink inside toolchain ${tc_root}: ${link} -> ${link_target}"
      fi
    fi
  done < <(sort -z "$tmp_links")
  rm -f "$tmp_links"
}

init_rootfs() {
  local lang="$1"
  local rootfs="$ROOTFS_DIR/$lang"

  rm -rf "$rootfs"
  mkdir -p \
    "$rootfs/etc" \
    "$rootfs/dev" \
    "$rootfs/proc" \
    "$rootfs/opt/toolchain" \
    "$rootfs/sandbox/src" \
    "$rootfs/sandbox/build" \
    "$rootfs/sandbox/tmp" \
    "$rootfs/sandbox/app" \
    "$rootfs/usr/bin" \
    "$rootfs/usr/sbin" \
    "$rootfs/usr/lib/x86_64-linux-gnu" \
    "$rootfs/usr/lib64" \
    "$rootfs/usr/libexec"

  ln -s usr/bin "$rootfs/bin"
  ln -s usr/lib "$rootfs/lib"
  ln -s usr/lib64 "$rootfs/lib64"
  ln -s usr/sbin "$rootfs/sbin"
  ln -s sandbox/tmp "$rootfs/tmp"

  touch "$rootfs/dev/null" "$rootfs/dev/zero" "$rootfs/dev/urandom"

  cat > "$rootfs/etc/passwd" <<'EOF'
root:x:0:0:root:/root:/bin/false
nobody:x:65534:65534:nobody:/nonexistent:/bin/false
EOF

  cat > "$rootfs/etc/group" <<'EOF'
root:x:0:
nogroup:x:65534:
EOF

  cat > "$rootfs/etc/nsswitch.conf" <<'EOF'
passwd: files
group: files
EOF

  copy_real_and_link "/lib64/ld-linux-x86-64.so.2" "$rootfs"
}

build_gcc_family() {
  local lang="$1"
  local include_cpp="$2"
  local rootfs="$ROOTFS_DIR/$lang"
  local tc="$TOOLCHAINS_DIR/$lang"

  init_rootfs "$lang"
  rm -rf "$tc"
  mkdir -p \
    "$tc/bin" \
    "$tc/include" \
    "$tc/lib/gcc/x86_64-linux-gnu/13" \
    "$tc/lib/x86_64-linux-gnu" \
    "$tc/libexec/gcc/x86_64-linux-gnu/13"

  # Binaries for assembler, linker, and compiler driver (self-contained regular files / relative links)
  local bins=(gcc gcc-13 x86_64-linux-gnu-gcc-13 as x86_64-linux-gnu-as ld ld.bfd x86_64-linux-gnu-ld x86_64-linux-gnu-ld.bfd)
  if [ "$include_cpp" = "1" ]; then
    bins+=(g++ g++-13 x86_64-linux-gnu-g++-13)
  fi

  local b
  for b in "${bins[@]}"; do
    if [ -e "/usr/bin/$b" ] || [ -L "/usr/bin/$b" ]; then
      copy_real_and_link "/usr/bin/$b" "$tc" "/bin/$b"
    fi
  done

  # GCC internal compiler executables
  local libexecs=(cc1 collect2 lto-wrapper lto1 liblto_plugin.so)
  if [ "$include_cpp" = "1" ]; then
    libexecs+=(cc1plus)
  fi
  local lx
  for lx in "${libexecs[@]}"; do
    if [ -e "/usr/libexec/gcc/x86_64-linux-gnu/13/$lx" ] || [ -L "/usr/libexec/gcc/x86_64-linux-gnu/13/$lx" ]; then
      copy_real_and_link "/usr/libexec/gcc/x86_64-linux-gnu/13/$lx" "$tc" "/libexec/gcc/x86_64-linux-gnu/13/$lx"
    fi
  done

  # GCC support objects, static libs, and intrinsic headers
  cp -a /usr/lib/gcc/x86_64-linux-gnu/13/. "$tc/lib/gcc/x86_64-linux-gnu/13/"

  # System C headers (plus C++ headers only for cpp)
  local item base
  for item in /usr/include/*; do
    base="$(basename "$item")"
    if [ "$base" = "c++" ] && [ "$include_cpp" != "1" ]; then
      continue
    fi
    cp -a "$item" "$tc/include/$base"
  done
  if [ "$include_cpp" != "1" ] && [ -d "$tc/include/x86_64-linux-gnu/c++" ]; then
    rm -rf "$tc/include/x86_64-linux-gnu/c++"
  fi

  # Runtime libraries in rootfs
  local runtime_libs=(
    /lib/x86_64-linux-gnu/libc.so.6
    /lib/x86_64-linux-gnu/libm.so.6
    /lib/x86_64-linux-gnu/libmvec.so.1
    /usr/lib/x86_64-linux-gnu/libgcc_s.so.1
  )
  if [ "$include_cpp" = "1" ]; then
    runtime_libs+=(/usr/lib/x86_64-linux-gnu/libstdc++.so.6)
  fi
  local rl
  for rl in "${runtime_libs[@]}"; do
    copy_real_and_link "$rl" "$rootfs"
  done

  # Compile-time CRT objects, linker scripts, and compiler shared libs in toolchain
  local compile_files=(
    /usr/lib/x86_64-linux-gnu/crt1.o
    /usr/lib/x86_64-linux-gnu/crti.o
    /usr/lib/x86_64-linux-gnu/crtn.o
    /usr/lib/x86_64-linux-gnu/Scrt1.o
    /usr/lib/x86_64-linux-gnu/Mcrt1.o
    /usr/lib/x86_64-linux-gnu/gcrt1.o
    /usr/lib/x86_64-linux-gnu/grcrt1.o
    /usr/lib/x86_64-linux-gnu/rcrt1.o
    /usr/lib/x86_64-linux-gnu/libc.so
    /usr/lib/x86_64-linux-gnu/libc_nonshared.a
    /usr/lib/x86_64-linux-gnu/libm.so
    /usr/lib/x86_64-linux-gnu/libm.a
    /usr/lib/x86_64-linux-gnu/libmvec.so
    /usr/lib/x86_64-linux-gnu/libmvec.a
    /usr/lib/x86_64-linux-gnu/libpthread.so
    /usr/lib/x86_64-linux-gnu/libdl.so
    /usr/lib/x86_64-linux-gnu/librt.so
    /usr/lib/x86_64-linux-gnu/libmvec.so.1
    /usr/lib/x86_64-linux-gnu/libgcc_s.so.1
    /usr/lib/x86_64-linux-gnu/libcc1.so.0
  )
  if [ "$include_cpp" = "1" ]; then
    compile_files+=(/usr/lib/x86_64-linux-gnu/libstdc++.so.6)
  fi
  local cf
  for cf in "${compile_files[@]}"; do
    if [ -e "$cf" ] || [ -L "$cf" ]; then
      copy_real_and_link "$cf" "$tc" "/lib/x86_64-linux-gnu/$(basename "$cf")"
    fi
  done

  # Shared libraries needed by gcc/g++/as/ld/cc1/cc1plus/lto1 (self-contained in toolchain)
  local tmp_deps_root
  tmp_deps_root="$(mktemp -d)"
  for b in "$tc/bin/"* "$tc/libexec/gcc/x86_64-linux-gnu/13/"*; do
    [ -f "$b" ] && copy_ldd_deps "$b" "$tmp_deps_root"
  done
  if [ -d "$tmp_deps_root/usr/lib/x86_64-linux-gnu" ]; then
    for lib in "$tmp_deps_root/usr/lib/x86_64-linux-gnu/"*; do
      base="$(basename "$lib")"
      if [ ! -e "$tc/lib/x86_64-linux-gnu/$base" ] && [ ! -L "$tc/lib/x86_64-linux-gnu/$base" ]; then
        cp -a "$lib" "$tc/lib/x86_64-linux-gnu/$base"
      fi
    done
  fi
  rm -rf "$tmp_deps_root"

  # Materialize all GCC support-dir and toolchain symlinks (libasan, libatomic, libgomp,
  # libhwasan, libitm, liblsan, libquadmath, libtsan, libubsan, libstdc++, libcc1, etc.)
  materialize_toolchain_symlinks "$tc"

  # Symlink toolchain layout into rootfs paths expected by gcc/g++/ld
  for b in "$tc/bin/"*; do
    base="$(basename "$b")"
    ln -s "/opt/toolchain/bin/$base" "$rootfs/usr/bin/$base"
  done
  ln -s /opt/toolchain/libexec/gcc "$rootfs/usr/libexec/gcc"
  ln -s /opt/toolchain/lib/gcc "$rootfs/usr/lib/gcc"
  ln -s /opt/toolchain/include "$rootfs/usr/include"

  for f in "$tc/lib/x86_64-linux-gnu/"*; do
    base="$(basename "$f")"
    if [ ! -e "$rootfs/usr/lib/x86_64-linux-gnu/$base" ] && [ ! -L "$rootfs/usr/lib/x86_64-linux-gnu/$base" ]; then
      ln -s "/opt/toolchain/lib/x86_64-linux-gnu/$base" "$rootfs/usr/lib/x86_64-linux-gnu/$base"
    fi
  done
}

build_python() {
  local rootfs="$ROOTFS_DIR/python"
  local tc="$TOOLCHAINS_DIR/python"

  init_rootfs "python"
  rm -rf "$tc"
  mkdir -p "$tc/bin" "$tc/lib"

  local py_real
  py_real="$(readlink -f /usr/bin/python3)"
  cp -p "$py_real" "$tc/bin/python3.12"
  ln -s python3.12 "$tc/bin/python3"

  cp -a /usr/lib/python3.12 "$tc/lib/python3.12"
  # Ubuntu's /usr/lib/python3.12/sitecustomize.py links to /etc/python3.12/sitecustomize.py
  # (apport hook). Outside Ubuntu desktop/apport it is unnecessary for standard Python execution
  # (site.py catches ImportError on sitecustomize), so omit it rather than leaking /etc links.
  rm -f "$tc/lib/python3.12/sitecustomize.py"
  materialize_toolchain_symlinks "$tc"

  copy_ldd_deps "$py_real" "$rootfs"
  local so
  for so in /usr/lib/python3.12/lib-dynload/*.so; do
    [ -e "$so" ] && copy_ldd_deps "$so" "$rootfs"
  done

  ln -s /opt/toolchain/bin/python3 "$rootfs/usr/bin/python3"
  ln -s /opt/toolchain/bin/python3.12 "$rootfs/usr/bin/python3.12"
  ln -s /opt/toolchain/lib/python3.12 "$rootfs/usr/lib/python3.12"
}

build_java() {
  local rootfs="$ROOTFS_DIR/java"
  local tc="$TOOLCHAINS_DIR/java"
  local jvm_src="/usr/lib/jvm/java-17-openjdk-amd64"

  init_rootfs "java"
  rm -rf "$tc"
  mkdir -p "$tc"
  cp -a "$jvm_src/." "$tc/"

  # Omit optional docs, source archive, and desktop ATK accessibility wrapper
  rm -rf "$tc/docs" "$tc/lib/src.zip" "$tc/lib/libatk-wrapper.so"
  # Omit desktop-only sound/swing/accessibility config links if present
  rm -f "$tc/conf/sound.properties" "$tc/conf/swing.properties" "$tc/conf/accessibility.properties"

  # Materialize all remaining JVM configuration, policy, JFR, and certificate symlinks
  # as self-contained regular files inside the Java toolchain
  materialize_toolchain_symlinks "$tc"

  # Copy /etc/java-17-openjdk for headless runtime compatibility (materialize any symlinks)
  cp -a /etc/java-17-openjdk "$rootfs/etc/java-17-openjdk"
  materialize_toolchain_symlinks "$rootfs/etc/java-17-openjdk"

  local jvm_libjvm_real
  jvm_libjvm_real="$(readlink -f "${jvm_src}/lib/server/libjvm.so" 2>/dev/null || true)"
  [ -n "$jvm_libjvm_real" ] && [ -f "$jvm_libjvm_real" ] \
    || die_pkg "Missing or non-regular JVM shared library: ${jvm_src}/lib/server/libjvm.so"
  is_trusted_source_path "$jvm_libjvm_real" \
    || die_pkg "Disallowed canonical JVM library path: ${jvm_libjvm_real}"

  local jvm_ld_path="${jvm_src}/lib/server:${jvm_src}/lib"
  LD_LIBRARY_PATH="$jvm_ld_path" copy_ldd_deps "$jvm_src/bin/java" "$rootfs"
  LD_LIBRARY_PATH="$jvm_ld_path" copy_ldd_deps "$jvm_src/bin/javac" "$rootfs"
  LD_LIBRARY_PATH="$jvm_ld_path" copy_ldd_deps "$jvm_src/lib/server/libjvm.so" "$rootfs"
  local so
  for so in "$jvm_src/lib/"*.so; do
    [ -e "$so" ] && LD_LIBRARY_PATH="$jvm_ld_path" copy_ldd_deps "$so" "$rootfs"
  done

  ln -s /opt/toolchain/bin/java "$rootfs/usr/bin/java"
  ln -s /opt/toolchain/bin/javac "$rootfs/usr/bin/javac"
}

build_javascript() {
  local rootfs="$ROOTFS_DIR/javascript"
  local tc="$TOOLCHAINS_DIR/javascript"
  local node_real
  node_real="$(readlink -f /usr/bin/node)"

  init_rootfs "javascript"
  rm -rf "$tc"
  mkdir -p "$tc/bin"
  cp -p "$node_real" "$tc/bin/node"

  copy_ldd_deps "$node_real" "$rootfs"
  ln -s /opt/toolchain/bin/node "$rootfs/usr/bin/node"
}

audit_packaged_trees() {
  local lang tc rfs link target link_dir resolved tmp_links
  for lang in "${LANGUAGES[@]}"; do
    tc="$(readlink -f "$TOOLCHAINS_DIR/$lang")"
    rfs="$(readlink -f "$ROOTFS_DIR/$lang")"

    tmp_links="$(mktemp)"
    if ! find "$tc" -type l -print0 > "$tmp_links"; then
      rm -f "$tmp_links"
      die_pkg "find failed auditing toolchains/${lang}"
    fi
    while IFS= read -r -d '' link; do
      target="$(readlink "$link")"
      if [[ "$target" == /* ]]; then
        rm -f "$tmp_links"
        die_pkg "Unexpected absolute symlink in toolchains/${lang}: ${link} -> ${target}"
      fi
      link_dir="$(dirname "$link")"
      resolved="$(realpath -m "${link_dir}/${target}")"
      if [[ "$resolved" != "${tc}/"* ]] || [ ! -e "$resolved" ]; then
        rm -f "$tmp_links"
        die_pkg "Dangling or escaping symlink in toolchains/${lang}: ${link} -> ${target} (resolved=${resolved})"
      fi
    done < "$tmp_links"
    rm -f "$tmp_links"

    tmp_links="$(mktemp)"
    if ! find "$rfs" -type l -print0 > "$tmp_links"; then
      rm -f "$tmp_links"
      die_pkg "find failed auditing rootfs/${lang}"
    fi
    while IFS= read -r -d '' link; do
      target="$(readlink "$link")"
      if [[ "$target" == /* ]]; then
        if [[ "$target" != /opt/toolchain/* ]]; then
          rm -f "$tmp_links"
          die_pkg "Unexpected absolute symlink in rootfs/${lang}: ${link} -> ${target}"
        fi
        local tc_sub="${target#/opt/toolchain/}"
        if [ -z "$tc_sub" ] || [[ "$tc_sub" == *".."* ]]; then
          rm -f "$tmp_links"
          die_pkg "Escaping /opt/toolchain alias in rootfs/${lang}: ${link} -> ${target}"
        fi
        local tc_resolved
        tc_resolved="$(realpath -m "${tc}/${tc_sub}")"
        if [[ "$tc_resolved" != "${tc}/"* ]] || [ ! -e "$tc_resolved" ]; then
          rm -f "$tmp_links"
          die_pkg "Dangling or escaping /opt/toolchain alias in rootfs/${lang}: ${link} -> ${target}"
        fi
      else
        link_dir="$(dirname "$link")"
        resolved="$(realpath -m "${link_dir}/${target}")"
        if [[ "$resolved" != "${rfs}/"* ]]; then
          rm -f "$tmp_links"
          die_pkg "Escaping relative symlink in rootfs/${lang}: ${link} -> ${target}"
        fi
        if [ "$link" != "${rfs}/tmp" ] && [ ! -e "$resolved" ]; then
          rm -f "$tmp_links"
          die_pkg "Dangling relative symlink in rootfs/${lang}: ${link} -> ${target}"
        fi
      fi
    done < "$tmp_links"
    rm -f "$tmp_links"
  done
}

if [ "${OJ_BUILD_ROOTFS_SOURCE_ONLY:-0}" != "1" ]; then
  build_gcc_family "c" "0"
  build_gcc_family "cpp" "1"
  build_python
  build_java
  build_javascript
  audit_packaged_trees

  # Enforce root-owned, read-only permissions across all rootfs and toolchains
  chown -hR root:root "$ROOTFS_DIR" "$TOOLCHAINS_DIR"
  find "$ROOTFS_DIR" "$TOOLCHAINS_DIR" \( -type d -o -type f \) -exec chmod a-w {} +

  echo "Built rootfs and toolchains for: ${LANGUAGES[*]}"
fi
