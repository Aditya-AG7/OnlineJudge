#!/usr/bin/env bash
set -uo pipefail

NSJAIL_BIN="${NSJAIL_BIN:-nsjail}"
FAILED=0

pass() {
  echo "PASS: $1"
}

fail() {
  echo "FAIL: $1${2:+ ($2)}"
  FAILED=1
}

run_nsjail() {
  "$NSJAIL_BIN" \
    --really_quiet \
    --mode o \
    --user 65534:65534:1 \
    --group 65534:65534:1 \
    --chroot / \
    "$@"
}

# 1. Isolated process namespace
test_pid_namespace() {
  local name="Isolated process namespace"
  local outer_pid_ns inner_out inner_pid inner_pid_ns
  outer_pid_ns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"

  if ! inner_out="$(run_nsjail -- /bin/sh -c 'printf "%s|%s\n" "$$" "$(readlink /proc/self/ns/pid)"' 2>&1)"; then
    fail "$name" "nsjail exited non-zero: $inner_out"
    return
  fi

  inner_pid="${inner_out%%|*}"
  inner_pid_ns="${inner_out#*|}"

  if [ -z "$outer_pid_ns" ] || [ -z "$inner_pid_ns" ]; then
    fail "$name" "could not read pid namespace link"
  elif [ "$inner_pid" != "1" ]; then
    fail "$name" "expected jailed process PID 1, got '$inner_pid'"
  elif [ "$inner_pid_ns" = "$outer_pid_ns" ]; then
    fail "$name" "inner pid namespace matches outer ($outer_pid_ns)"
  else
    pass "$name"
  fi
}

# 2. Isolated mount namespace
test_mount_namespace() {
  local name="Isolated mount namespace"
  local outer_mnt_ns probe inner_mnt_ns
  outer_mnt_ns="$(readlink /proc/self/ns/mnt 2>/dev/null || true)"
  probe="/tmp/nsjail_mnt_probe_$$"
  rm -f "$probe"

  if ! inner_mnt_ns="$(run_nsjail --tmpfsmount /tmp -- /bin/sh -c "touch '$probe' && test -f '$probe' && readlink /proc/self/ns/mnt" 2>&1)"; then
    rm -f "$probe"
    fail "$name" "nsjail exited non-zero: $inner_mnt_ns"
    return
  fi

  if [ -e "$probe" ]; then
    rm -f "$probe"
    fail "$name" "tmpfs probe leaked to outer /tmp"
  elif [ -z "$outer_mnt_ns" ] || [ -z "$inner_mnt_ns" ]; then
    fail "$name" "could not read mnt namespace link"
  elif [ "$inner_mnt_ns" = "$outer_mnt_ns" ]; then
    fail "$name" "inner mnt namespace matches outer ($outer_mnt_ns)"
  else
    pass "$name"
  fi
}

# 3. Isolated network namespace
test_network_namespace() {
  local name="Isolated network namespace"
  local outer_net_ns inner_out inner_net_ns non_lo_ifaces
  outer_net_ns="$(readlink /proc/self/ns/net 2>/dev/null || true)"

  if ! inner_out="$(run_nsjail -- /bin/sh -c 'readlink /proc/self/ns/net; awk -F: "NR>2 {gsub(/^[ \t]+/, \"\", \$1); print \$1}" /proc/net/dev' 2>&1)"; then
    fail "$name" "nsjail exited non-zero: $inner_out"
    return
  fi

  inner_net_ns="$(printf '%s\n' "$inner_out" | head -n 1)"
  non_lo_ifaces="$(printf '%s\n' "$inner_out" | tail -n +2 | grep -v '^lo$' | grep -v '^$' || true)"

  if [ -z "$outer_net_ns" ] || [ -z "$inner_net_ns" ]; then
    fail "$name" "could not read net namespace link"
  elif [ "$inner_net_ns" = "$outer_net_ns" ]; then
    fail "$name" "inner net namespace matches outer ($outer_net_ns)"
  elif [ -n "$non_lo_ifaces" ]; then
    fail "$name" "unexpected network interfaces inside jail: $non_lo_ifaces"
  else
    pass "$name"
  fi
}

# 4. Unprivileged sandbox UID and GID (65534)
test_unprivileged_uid_gid() {
  local name="Unprivileged UID and GID (65534)"
  local inner_out
  if ! inner_out="$(run_nsjail -- /bin/sh -c 'printf "%s:%s\n" "$(id -u)" "$(id -g)"' 2>&1)"; then
    fail "$name" "nsjail exited non-zero: $inner_out"
    return
  fi

  if [ "$inner_out" != "65534:65534" ]; then
    fail "$name" "expected 65534:65534, got '$inner_out'"
    return
  fi

  if run_nsjail -- /bin/sh -c 'touch /etc/nsjail_priv_probe' >/dev/null 2>&1; then
    fail "$name" "unexpectedly able to write to /etc"
    return
  fi

  pass "$name"
}

# 5. Basic execution timeout enforcement
test_execution_timeout() {
  local name="Basic execution timeout"
  local start_s end_s elapsed rc
  start_s="$(date +%s)"

  run_nsjail --time_limit 1 -- /bin/sleep 10 >/dev/null 2>&1
  rc=$?

  end_s="$(date +%s)"
  elapsed=$((end_s - start_s))

  if [ "$rc" -eq 0 ]; then
    fail "$name" "expected non-zero exit on timeout, got 0"
  elif [ "$elapsed" -ge 5 ]; then
    fail "$name" "command took ${elapsed}s instead of timing out near 1s"
  else
    pass "$name"
  fi
}

# 6. Termination and cleanup of sandbox process
test_process_cleanup() {
  local name="Sandbox process termination and cleanup"
  local marker="nsjail_cleanup_probe_$$"
  local lingering="" pid cmd

  run_nsjail --time_limit 1 -- /bin/bash -c "(exec -a '$marker' /bin/sleep 15) & wait" >/dev/null 2>&1 || true

  # Give the kernel a brief moment to reap the terminated namespace tasks
  sleep 0.2

  for pid_dir in /proc/[0-9]*; do
    pid="${pid_dir##*/}"
    [ "$pid" = "$$" ] && continue
    [ -r "$pid_dir/cmdline" ] || continue
    cmd="$(tr '\0' ' ' < "$pid_dir/cmdline" 2>/dev/null || true)"
    case "$cmd" in
      *"$marker"*|*"$NSJAIL_BIN"*)
        lingering="${lingering:+$lingering, }pid=$pid($cmd)"
        ;;
    esac
  done

  if [ -n "$lingering" ]; then
    fail "$name" "lingering process(es) found: $lingering"
  else
    pass "$name"
  fi
}

if ! command -v "$NSJAIL_BIN" >/dev/null 2>&1; then
  echo "FAIL: nsjail binary not found ($NSJAIL_BIN)"
  exit 1
fi

test_pid_namespace
test_mount_namespace
test_network_namespace
test_unprivileged_uid_gid
test_execution_timeout
test_process_cleanup

exit "$FAILED"
