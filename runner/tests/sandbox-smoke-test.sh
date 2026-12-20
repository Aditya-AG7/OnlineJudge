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

# Integration smoke test (Linux + nsjail + host /proc namespace inspection required).
if [ "$(uname -s)" != "Linux" ]; then
  echo "UNSUPPORTED_ENVIRONMENT: sandbox-smoke-test.sh requires Linux namespaces and nsjail" >&2
  exit 1
fi

run_nsjail() {
  "$NSJAIL_BIN" \
    --really_quiet \
    --mode o \
    --disable_proc \
    --user 65534:65534:1 \
    --group 65534:65534:1 \
    --chroot / \
    "$@"
}

# Launch a short-lived jailed process and inspect its namespaces, status, and net/dev from host /proc
with_live_nsjail_child() {
  local extra_args=("$@")
  local nsjail_pid child_pid="" i
  LIVE_CHILD_PID=""
  LIVE_NSJAIL_PID=""

  run_nsjail "${extra_args[@]}" -- /bin/sleep 3 >/dev/null 2>&1 &
  nsjail_pid=$!
  LIVE_NSJAIL_PID="$nsjail_pid"

  for i in $(seq 1 40); do
    child_pid="$(awk -v ppid="$nsjail_pid" '
      FILENAME ~ /\/proc\/[0-9]+\/stat$/ {
        split($0, a, ") ");
        split(a[2], b, " ");
        if (b[2] == ppid) { print $1; exit }
      }' /proc/[0-9]*/stat 2>/dev/null || true)"
    if [ -n "$child_pid" ] && [ -r "/proc/${child_pid}/status" ]; then
      LIVE_CHILD_PID="$child_pid"
      return 0
    fi
    sleep 0.05
  done
  return 1
}

stop_live_nsjail() {
  if [ -n "${LIVE_CHILD_PID:-}" ]; then
    kill -KILL "$LIVE_CHILD_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "${LIVE_NSJAIL_PID:-}" ]; then
    kill -TERM "$LIVE_NSJAIL_PID" >/dev/null 2>&1 || true
    wait "$LIVE_NSJAIL_PID" >/dev/null 2>&1 || true
  fi
  LIVE_CHILD_PID=""
  LIVE_NSJAIL_PID=""
}
trap stop_live_nsjail EXIT

# 1. Isolated process namespace (host-side inspection with --disable_proc)
test_pid_namespace() {
  local name="Isolated process namespace"
  local outer_pid_ns inner_pid_ns inner_nstype

  outer_pid_ns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
  if ! with_live_nsjail_child; then
    stop_live_nsjail
    fail "$name" "could not observe live nsjail child process"
    return
  fi

  inner_pid_ns="$(readlink "/proc/${LIVE_CHILD_PID}/ns/pid" 2>/dev/null || true)"
  inner_nstype="$(awk '/^NSpid:/ {print NF-1}' "/proc/${LIVE_CHILD_PID}/status" 2>/dev/null || echo 0)"
  stop_live_nsjail

  if [ -z "$outer_pid_ns" ] || [ -z "$inner_pid_ns" ]; then
    fail "$name" "could not read pid namespace link"
  elif [ "$inner_pid_ns" = "$outer_pid_ns" ]; then
    fail "$name" "inner pid namespace matches outer ($outer_pid_ns)"
  elif [ "$inner_nstype" -lt 2 ]; then
    fail "$name" "expected nested PID namespace in host /proc status, got NSpid depth=$inner_nstype"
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

  if ! with_live_nsjail_child --tmpfsmount /tmp; then
    stop_live_nsjail
    fail "$name" "could not observe live nsjail child process"
    return
  fi
  inner_mnt_ns="$(readlink "/proc/${LIVE_CHILD_PID}/ns/mnt" 2>/dev/null || true)"
  stop_live_nsjail

  if ! run_nsjail --tmpfsmount /tmp -- /bin/sh -c "touch '$probe' && test -f '$probe'" >/dev/null 2>&1; then
    rm -f "$probe"
    fail "$name" "tmpfs mount probe inside sandbox failed"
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

# 3. Isolated network namespace (host-side /proc/<pid>/ns/net and /proc/<pid>/net/dev)
test_network_namespace() {
  local name="Isolated network namespace"
  local outer_net_ns inner_net_ns non_lo_ifaces
  outer_net_ns="$(readlink /proc/self/ns/net 2>/dev/null || true)"

  if ! with_live_nsjail_child; then
    stop_live_nsjail
    fail "$name" "could not observe live nsjail child process"
    return
  fi
  inner_net_ns="$(readlink "/proc/${LIVE_CHILD_PID}/ns/net" 2>/dev/null || true)"
  non_lo_ifaces="$(awk -F: 'NR>2 {gsub(/^[ \t]+/, "", $1); print $1}' "/proc/${LIVE_CHILD_PID}/net/dev" 2>/dev/null | grep -v '^lo$' | grep -v '^$' || true)"
  stop_live_nsjail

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

# 4. Unprivileged sandbox UID/GID 65534, CapEff=0, NoNewPrivs=1, and RO filesystem
test_unprivileged_uid_gid() {
  local name="Unprivileged UID/GID (65534), zero CapEff, NoNewPrivs=1"
  local status_text

  if ! with_live_nsjail_child; then
    stop_live_nsjail
    fail "$name" "could not observe live nsjail child process"
    return
  fi
  status_text="$(cat "/proc/${LIVE_CHILD_PID}/status" 2>/dev/null || true)"
  stop_live_nsjail

  if ! printf '%s\n' "$status_text" | grep -qE '^Uid:\s+65534\s+65534\s+65534\s+65534$'; then
    fail "$name" "unexpected Uid in /proc/<pid>/status"
    return
  fi
  if ! printf '%s\n' "$status_text" | grep -qE '^Gid:\s+65534\s+65534\s+65534\s+65534$'; then
    fail "$name" "unexpected Gid in /proc/<pid>/status"
    return
  fi
  if ! printf '%s\n' "$status_text" | grep -qE '^CapEff:\s+0000000000000000$'; then
    fail "$name" "expected CapEff=0000000000000000"
    return
  fi
  if ! printf '%s\n' "$status_text" | grep -qE '^NoNewPrivs:\s+1$'; then
    fail "$name" "expected NoNewPrivs=1"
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
