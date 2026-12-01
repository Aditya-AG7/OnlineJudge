#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="${BASE_DIR:-/opt/onlinejudge}"
ROOTFS_DIR="$BASE_DIR/rootfs"
TOOLCHAINS_DIR="$BASE_DIR/toolchains"
JOBS_DIR="$BASE_DIR/jobs"
RUNNER_DIR="$BASE_DIR/runner"

LANGUAGES=(c cpp python java javascript)

mkdir -p "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR" "$JOBS_DIR"
chown root:root "$BASE_DIR" "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR" "$JOBS_DIR"
chmod 0755 "$BASE_DIR" "$RUNNER_DIR" "$ROOTFS_DIR" "$TOOLCHAINS_DIR"
chmod 0711 "$JOBS_DIR"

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

copy_real_and_link() {
  local src="$1"
  local dest_root="$2"
  [ -e "$src" ] || return 0

  local real mapped_src mapped_real
  real="$(readlink -f "$src")"
  mapped_src="$(map_usr_path "$src")"
  mapped_real="$(map_usr_path "$real")"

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

copy_ldd_deps() {
  local target="$1"
  local dest_root="$2"
  local dep

  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    copy_real_and_link "$dep" "$dest_root"
  done < <(ldd "$target" 2>/dev/null | awk '/=> \// {print $3} /^\t\// {print $1}' | sort -u)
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

  # Binaries for assembler, linker, and compiler driver
  local bins=(gcc gcc-13 x86_64-linux-gnu-gcc-13 as x86_64-linux-gnu-as ld ld.bfd x86_64-linux-gnu-ld x86_64-linux-gnu-ld.bfd)
  if [ "$include_cpp" = "1" ]; then
    bins+=(g++ g++-13 x86_64-linux-gnu-g++-13)
  fi

  local b
  for b in "${bins[@]}"; do
    if [ -e "/usr/bin/$b" ]; then
      cp -a "/usr/bin/$b" "$tc/bin/$b"
    fi
  done

  # GCC internal compiler executables
  local libexecs=(cc1 collect2 lto-wrapper lto1 liblto_plugin.so)
  if [ "$include_cpp" = "1" ]; then
    libexecs+=(cc1plus)
  fi
  local lx
  for lx in "${libexecs[@]}"; do
    if [ -e "/usr/libexec/gcc/x86_64-linux-gnu/13/$lx" ]; then
      cp -a "/usr/libexec/gcc/x86_64-linux-gnu/13/$lx" "$tc/libexec/gcc/x86_64-linux-gnu/13/$lx"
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
  )
  local cf
  for cf in "${compile_files[@]}"; do
    if [ -e "$cf" ] || [ -L "$cf" ]; then
      cp -a "$cf" "$tc/lib/x86_64-linux-gnu/"
    fi
  done

  # Shared libraries needed by gcc/g++/as/ld/cc1/cc1plus/lto1
  local tmp_deps_root
  tmp_deps_root="$(mktemp -d)"
  for b in "$tc/bin/"* "$tc/libexec/gcc/x86_64-linux-gnu/13/"*; do
    [ -f "$b" ] && copy_ldd_deps "$b" "$tmp_deps_root"
  done
  if [ -d "$tmp_deps_root/usr/lib/x86_64-linux-gnu" ]; then
    for lib in "$tmp_deps_root/usr/lib/x86_64-linux-gnu/"*; do
      base="$(basename "$lib")"
      if [ ! -e "$rootfs/usr/lib/x86_64-linux-gnu/$base" ] && [ ! -e "$tc/lib/x86_64-linux-gnu/$base" ]; then
        cp -a "$lib" "$tc/lib/x86_64-linux-gnu/$base"
      fi
    done
  fi
  rm -rf "$tmp_deps_root"

  if [ "$include_cpp" = "1" ]; then
    ln -sf /usr/lib/x86_64-linux-gnu/libstdc++.so.6 "$tc/lib/x86_64-linux-gnu/libstdc++.so.6"
  fi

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

  # Copy /etc/java-17-openjdk so conf/security symlinks resolve inside chroot
  cp -a /etc/java-17-openjdk "$rootfs/etc/java-17-openjdk"

  copy_ldd_deps "$jvm_src/bin/java" "$rootfs"
  copy_ldd_deps "$jvm_src/bin/javac" "$rootfs"
  copy_ldd_deps "$jvm_src/lib/server/libjvm.so" "$rootfs"
  local so
  for so in "$jvm_src/lib/"*.so; do
    [ -e "$so" ] && copy_ldd_deps "$so" "$rootfs"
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

build_gcc_family "c" "0"
build_gcc_family "cpp" "1"
build_python
build_java
build_javascript

# Enforce root-owned, read-only permissions across all rootfs and toolchains
chown -hR root:root "$ROOTFS_DIR" "$TOOLCHAINS_DIR"
find "$ROOTFS_DIR" "$TOOLCHAINS_DIR" \( -type d -o -type f \) -exec chmod a-w {} +

echo "Built rootfs and toolchains for: ${LANGUAGES[*]}"
