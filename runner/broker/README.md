# OnlineJudge Native Execution Broker (Phase 11.1.7B – 11.1.7C.2.1 Foundations)

This directory contains the C++17 execution broker foundations across Phases 11.1.7B, 11.1.7B.1, 11.1.7C.1, 11.1.7C.2, and 11.1.7C.2.1:

- `unique_fd.hpp` — Move-only RAII close-on-exec file descriptor wrapper preventing copying, double-close, and leaks.
- `ipc.hpp` / `ipc.cpp` — Unix domain stream socket framing (4-byte big-endian length prefix, 4,194,304-byte maximum payload, pre-allocation frame-size rejection, incremental decoding for fragmented/coalesced/truncated frames, connection slot registry for max 2 production channels, and `poll()`-enforced deadlines).
- `protocol.hpp` / `protocol.cpp` — Strict protocol v1 request/response schemas, custom SAX JSON parser rejecting arrays, duplicate keys, keys > 64 UTF-8 bytes, total nodes > 128, nesting depth > 4, floats/unsafe integers, invalid UTF-8, and trailing data (without echoing untrusted keys or parser text), canonical Base64 codec, and bounded per-channel `RequestSequencer`.
- `lifecycle.hpp` / `lifecycle.cpp` — Pure, side-effect-free 11-state job lifecycle machine (`IDLE` through `SHUTTING_DOWN`) with CSPRNG (`getrandom()`) broker-owned UUIDv4 job identities, immutable execution overrides, latched fatal infrastructure failures (persisting across physical cleanup), and cleanup-preserving shutdown semantics.
- `filesystem.hpp` / `filesystem.cpp` — Shared Linux descriptor-relative filesystem primitives using `openat2()` (`RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV`), `STATX_MNT_ID` same-device bind-mount detection, `fstatfs` filesystem-magic checks, `O_NONBLOCK` FIFO/special-file defense, and ancestor policies (`StrictRootOnly`, `AllowStickyTestTmp`, and boundary-aware `DelegatedCgroupBoundary`).
- `state.hpp` / `state.cpp` — Crash-resistant durable persistent state store (`initialized.json`, `session.json`, `broker.lock`, `active/job-*.json`, `cleanup-failure.json`) with ancestor-verified root pinning, exclusive nonblocking `flock(broker.lock)` ownership enforced on every state mutation (`lock_fd_` + `(dev, ino)` + `mnt_id` verification while allowing locked startup failure persistence before `OPEN`), `active/<job_id>.json` content/instance validation, 6-step atomic durable writes, exception-safe cleanup verification latching, and `BrokerAdmissionCoordinator` integrated partial-resource rollback.
- `release.hpp` / `release.cpp` — Immutable `/opt/onlinejudge/releases/<release-id>` verifier aligned to `runner/Dockerfile` & `runner/scripts/build-rootfs.sh` layout, supporting merged-`/usr` and `/opt/toolchain/...` symlink chains with loop/escape/dangling detection, `S_ISUID|S_ISGID` rejection, complete 5-language compiler/runtime binary checks, `STATX_MNT_ID` bind-mount checks, `nsjail` executable descriptor retention (`O_CLOEXEC`), and bounded `100,000`-entry / `24`-depth traversal caps.
- `workspace.hpp` / `workspace.cpp` — Exclusive per-job workspace lifecycle (`0711` jobs/`<job_id>`, `0755` `src/` with `0644` source, `0733` `build/`, `0700` `meta/`), explicit `JobWorkspaceRecord` `ResourceLifecycleState` tracking across setup steps so intermediate failures roll back only created resources without touching `EEXIST` targets, compiled artifact verification requiring prior compile-process termination + empty cgroups and enforcing `65534:65534` sandbox compiler host ownership without `S_ISUID|S_ISGID`, and descriptor-relative bounded recursive cleanup (handling `0000`/`0500` subdirs safely via `O_PATH` identity verification and never modifying `jobs/` permissions).
- `limits.hpp` / `limits.cpp` — Typed native `azure-small` resource profile and language table parity-matched against `runner/src/resourceLimits.js` and `runner/src/languages.js`.
- `cgroups.hpp` / `cgroups.cpp` — Delegated cgroup v2 hierarchy manager aligned to pinned `google/nsjail` v3.4 (`runner/Dockerfile`): boundary-aware ownership (`0` slice -> `0|broker_uid` `onlinejudge-broker.service` -> `broker_uid` descendants), read-only ancestor vs delegated subtree mutation separation, exact `errno` propagation, single authoritative active phase tracking (`active_phase_` + verified `PhaseCgroupHandle`), process-free `oj-jobs/<phase>` parent with unrestricted `pids.max` and attached `NSJAIL.<pid>` leaf model (plus pre-`finishFromParent()` `snapshot_nsjail_leaf_telemetry`), typed `MemoryEventsDelta` OOM attribution, and monotonic `cgroup.kill` + bottom-up cleanup.
- `tests/` — Native test suites: `test_broker_unit.cpp` (with `--interop-server`), `test_state.cpp`, `test_filesystem.cpp`, `test_release.cpp`, `test_workspace.cpp`, `test_limits.cpp`, `test_cgroups.cpp`, and `fuzz_protocol.cpp`.

> [!IMPORTANT]
> **Phase 11.1.7C.2.1 Status Notice**
> Phase 11.1.7C.2.1 completes resource-management foundations and design corrections. Actual `nsjail` process spawning, race-free pidfd/pre-exec containment synchronization, live host cgroup mutation under production systemd delegation, production daemon startup, `SO_PEERCRED` peer authentication, socket handshake (Phase 11.1.7C.4), HTTP runner integration, systemd migration, and Azure combined-stack benchmarking are **deferred** to later phases. Do not treat this phase as production readiness or sandbox security approval.

## Validation Scope & Verification Boundary (C.2.1)

1. **Implemented source-level guarantees (Linux C++17 binaries + `run_command` builds)**:
   - Hardened `-fPIE -pie -Wl,-z,relro,-z,now -fstack-protector-strong -D_FORTIFY_SOURCE=2` builds, ASan/UBSan/LSan builds, and libFuzzer protocol harness.
2. **Deterministic mock / fault-injection validation**:
   - Delegated cgroup hierarchy (`MockCgroupTree`), slice/runner/broker/daemon/aggregate/phase/leaf OOM attribution matrix, pre-removal `NSJAIL.<pid>` snapshot flow, `FsOps` I/O/fsync/rename/unlink fault injection, subprocess `SIGKILL` crash tests, and partial workspace/cgroup rollback injection.
3. **Actual non-root & root kernel filesystem tests (isolated `/tmp` fixtures)**:
   - Real `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV)`, `STATX_MNT_ID`, `O_NONBLOCK` FIFO rejection, inaccessible `0000`/`0500` dir cleanup, symlink loop/dangling/escape release rejection, and (under root in isolated `/tmp`) `chown 65534:65534` artifact ownership and UID `0` -> delegated UID `1000` vs rogue UID `1001` boundary rejection.
4. **Actual kernel cgroup2fs validation completed**:
   - Read-only `fstatfs(CGROUP2_SUPER_MAGIC)`, `/proc/self/cgroup` unified path inspection, and non-`ENOENT` (`EPERM`) error propagation against `/sys/fs/cgroup` without mutating host cgroups.
5. **Blocked / Pending Verification**:
   - **Real Docker runner image extraction**: Blocked locally (Docker Desktop daemon pipe unavailable on Windows host; no `docker` CLI installed in WSL2 Ubuntu environment). Release verifier structure was cross-checked directly against `runner/Dockerfile`, `Dockerfile.prod`, and `runner/scripts/build-rootfs.sh`, and tested with synthetic releases.
   - **Live delegated cgroup mutation & real `nsjail 3.4` launch (`Phase C.3`)**: Deferred to Phase 11.1.7C.3; requires systemd delegated cgroup slice (`Delegate=yes`) and process launch synchronization (`NSJAIL.<pid>` telemetry capture before `finishFromParent()` `rmdir`s the leaf upon `wait4(pid)`).
   - **Production socket IPC daemon & Azure security approval (`Phase C.4+`)**: Deferred.

## Pinned `nsjail 3.4` Cgroup Topology & Phase C.3 Handoff Contract

Per `runner/Dockerfile` (`git clone --branch 3.4 https://github.com/google/nsjail.git`) and upstream `cgroup2.cc`:
- `oj-jobs/` (`0755` / broker-owned) holds aggregate limits (`memory.max=335544320`, `memory.swap.max=0`, `pids.max=64`) and remains process-free.
- Broker creates process-free phase parent `oj-jobs/<job_id>-c` or `oj-jobs/<job_id>-e-<idx>`, enables `+cpu +memory +pids` in `cgroup.subtree_control`, sets `memory.max`, `memory.swap.max=0`, and `cpu.max`, and leaves phase `pids.max=max` so trusted supervisor processes are never constrained by C/C++ `pids.max=1`.
- Broker invokes `nsjail` with `--use_cgroupv2 --cgroupv2_mount <phase_path>`. `nsjail` creates `<phase_path>/NSJAIL.<child_pid>` (`0700`), moves `<child_pid>` into `NSJAIL.<pid>/cgroup.procs`, enforces language `pids.max`, `memory.max`, `memory.swap.max`, and `cpu.max`, and immediately calls `rmdir(NSJAIL.<pid>)` inside `finishFromParent()` upon `wait4(pid)` before `nsjail` itself exits.
- **Phase C.3 Requirement**: Phase C.3 must verify and snapshot `NSJAIL.<pid>` (`attach_nsjail_leaf` + `snapshot_nsjail_leaf_telemetry` or pinned open `dirfd` read) **before** `finishFromParent()` unlinks `NSJAIL.<pid>`, passing `LeafTelemetrySnapshot` into `evaluate_phase_telemetry()`, and must provide race-free pre-execution containment verification.

## Session Establishment Deferral (Test-Only vs. Phase 11.1.7C.4)

- The current `RequestSequencer::create_trusted()` and explicit `sessionId` constructor parameter in `runner/src/brokerClient.js` are **test-only** mechanisms.
- Production session handshake, broker-issued session identity distribution, `SO_PEERCRED` peer authentication, and execution/control channel binding will be implemented in **Phase 11.1.7C.4**.

## Persistent State Layout & Durability Guarantees

Production state root: `/opt/onlinejudge/state` (owned by `oj-broker` in production; tests use isolated temporary directories owned by the test EUID):

```text
state/                (0700)
├── initialized.json  (0600) — explicit provisioning marker (version=1, profile, initialized_at)
├── session.json      (0600) — CLEAN or OPEN (broker_instance_id, boot_id, started_at, closed_at)
├── broker.lock       (0600) — exclusive nonblocking flock(LOCK_EX | LOCK_NB) held for session lifetime
├── active/           (0700) — active job-<uuidv4>.json admission markers (0600)
└── cleanup-failure.json (0600) — latched failure evidence (written with RENAME_NOREPLACE)
```

**Limits of Filesystem Durability Guarantees:**
- Atomic publication uses exclusive temp-file creation (`O_EXCL`), complete checked writes (`EINTR`/partial-write loop), file `fsync`, checked `close`, `renameat` / `renameat2(RENAME_NOREPLACE)`, and containing directory `fsync`.
- Simulated subprocess crash tests (`SIGKILL` / `_exit`) verify crash recovery logic against kernel page-cache and POSIX rename/directory semantics; they do **not** prove physical power-loss durability across hardware write caches.
- If `fsync`, directory `fsync`, `close`, or `unlinkat` fails and evidence cannot be durably persisted, the current broker process remains **fail-closed** (`durability_failed_` / `cleanup_failure_latched_`) and refuses admission. After uncertain storage outcomes (including post-`CLEAN`-rename `dir_fsync` failures) or abnormal termination (`OPEN` session or leftover `active/` markers on restart), external operator verification and recovery are required—reading a `CLEAN` `session.json` file alone never resolves a previously reported uncertain storage outcome, and dirty state is never silently cleared.

## Protocol & Contract Rules (v1)

- **Broker-Owned Job Identity**: `begin_job` requests must **not** supply `job_id` (rejected as `ERR_UNKNOWN_FIELD`). On admission, the broker generates a canonical lowercase UUIDv4 identity via Linux `getrandom()` matching `^job-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`.
- **Resource Override Contract**: Execution overrides are admitted only in `begin_job.limits` (`deadline_ms`: `1..10000`, `memory_bytes`: `1..301989888`) and stored immutably on the job; `run_phase.limits` and `rlimit_as_mb` are forbidden.
- **Bounded Parser & Schema Rules**:
  - `request_id`, `session_id`, and `query_request_id` are `1..64` ASCII chars.
  - Maximum frame size (`4,194,304` bytes) is enforced at direct public parser entry points as well as in the transport decoder.
  - JSON arrays are forbidden; object keys are capped at `64` UTF-8 bytes; total JSON values + containers per frame are capped at `128`; container nesting depth is capped at `4` (root object = `1`).
  - Forward channel sequence numbers are consumed before evaluating state-dependent conditions so rejected requests cannot become executable later.

## Vendored Third-Party Dependency

- **Library**: `nlohmann/json` (`v3.11.3`), MIT license (`third_party/nlohmann/LICENSE`), `json.hpp` SHA-256 `9bea4c8066ef4a1c206b2be5a36302f8926f7fdc6087af5d20b417d0cf103ea6` (`make verify-deps`).

## Build and Test Targets

```bash
make release   # Hardened C++17 release build (-O2, -fstack-protector-strong, -D_FORTIFY_SOURCE=2, -fPIE -pie, RELRO+NOW)
make test      # Run all 9 native test binaries (protocol, state, filesystem, release, workspace, limits, cgroups, process, sandbox)
make asan      # Run all 9 native test binaries with ASan + UBSan + LSan
make fuzz      # Build and run bounded libFuzzer target (FUZZ_SECONDS=60)
make verify-deps
```

## Phase 11.1.7C.2 / C.2.1 / C.3 Modules

- `filesystem.*`: Descriptor-relative Linux containment using `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV)`, `STATX_MNT_ID` bind-mount checks, `fstatfs(CGROUP2_SUPER_MAGIC)`, and boundary-aware delegated cgroup ownership checks.
- `release.*`: One-time immutable release pinning (`PinnedRelease`) retaining `nsjail_exec_fd` (`O_CLOEXEC`), seccomp policies, and bounded rootfs/toolchain symlink validation.
- `workspace.*`: Tracked `JobWorkspaceRecord` creation (`0711`/`0755`/`0733`/`0700`/`0644`), `65534:65534` compiled artifact verification, and bounded descriptor-relative cleanup.
- `limits.*`: Native `azure-small` resource profile & 5-language parity definitions.
- `cgroups.*`: `CgroupManager` owning `ManagedPhaseRecord` identities/limits/baselines/final snapshots, `NSJAIL.<pid>` leaf attachment (`cpu.max`, `memory.max`, `memory.swap.max`, `pids.max`), pre-removal leaf telemetry capture, typed OOM attribution, and `cgroup.kill` + `populated 0` bottom-up cleanup.
- `process.*`: `pidfd_open`, `waitid(P_PIDFD, ...)`, `pidfd_send_signal`, `close_range` fd sanitization (`0..2`, `exec_err` fd `3`, optional sync fds `4..5`, `exec_fd` fd `6` with `O_CLOEXEC`), `execveat(AT_EMPTY_PATH)`, nonblocking bounded I/O (`2 MiB` caps, `EPIPE`/`SIGPIPE` safe, bounded post-exit drain against descendant pipe retention), monotonic deadlines, and cancel-pipe wakeup.
- `sandbox.*`: Broker-owned `build_nsjail_args(...)` (porting `runner/src/sandboxRunner.js` & `languages.js` with `65534:65534` namespace mapping, seccomp, `rw` compile / `ro` execute build mounts, and `--broker_sync_fds 4:5`) plus `SandboxRunner` orchestrating admission, compile, artifact verification, execution, OOM/verdict attribution, and verified cleanup.
- `patches/nsjail-3.4-broker-sync.patch`: Narrowly scoped patch for pinned `google/nsjail 3.4` adding `--broker_sync_fds <ready_wfd>:<ack_rfd>` pre-exec (`<pid>\n` -> `'G'`) and post-exit/pre-rmdir (`"E\n"` -> `'C'`) gates so `NSJAIL.<pid>` limits are verified before user code executes and final telemetry is captured before `finishFromParent()` removes `NSJAIL.<pid>`.

## Verification Boundaries

- **Verified natively in Linux/WSL (root and non-root)**: Protocol/IPC/lifecycle (`broker_test`), persistent state + fault injection + crash tests (`test_state`), `openat2`/descriptor containment (`test_filesystem`), release pinning (`test_release`), workspace + artifact checks (`test_workspace`), `azure-small` limit parity (`test_limits`), `pidfd`/pipe/`execveat`/fd-sanitization/timeout/OLE/cancel/descendant-drain/sync-handshake (`test_process`), and ASan/UBSan/libFuzzer (`60s`).
- **Deterministic mock validation**: `test_cgroups` and `test_sandbox` exercise `CgroupManager` and `SandboxRunner` against deterministic cgroup v2 trees and mocked/supervised process launches.
- **Pending environment-gated verification**: Live host delegated `cgroup2` subtree mutation and live `nsjail 3.4` execution with `nsjail-3.4-broker-sync.patch` (no `/opt/onlinejudge` release or delegated systemd slice present in local WSL).
- **Deferred to Phase 11.1.7C.4**: Production IPC server loop, `SO_PEERCRED` peer authentication, broker-issued session distribution, HTTP runner integration, `systemd-tmpfiles`, and journaled installer migration.

## Phase 11.1.7D.2 — Packaging, Offline State Init & Systemd Integration

- **Offline state initialization**: `oj-broker --init-state --state-root <dir> [--broker-user <name>] [--profile azure-small]` invokes `initialize_state_root()` without starting the IPC server or mutating existing initialized/dirty state.
- **Offline release verification**: `oj-broker --verify-release --release-root <dir> --release-id <id>` (or `--release-symlink <path>`) runs the exact production `StrictRootOnly` release verifier (`release.cpp`) without modifying state, cgroups, workspaces, or IPC, and rejects combinations with `--init-state`, `--verify-clean-state`, `--use-current-euid`, `--allow-test-tmp`, or `--diagnostic-*`.
- **Broker `RestrictSUIDSGID=no` exception**: On Azure (`7.0.0-1020-azure` / `systemd 255.4-1ubuntu8.19`), `RestrictSUIDSGID=yes` blocks `openat2` with `ENOSYS`; `RestrictSUIDSGID=no` is applied only to the broker service while `NoNewPrivileges=yes` remains enforced and `onlinejudge-runner.service` retains `RestrictSUIDSGID=yes`.
- **Packaged artifacts (`runner/Dockerfile`)**:
  - Builds pinned `google/nsjail` `3.4` (`079d70dda4aa1edd9512cfd25ff1e47e316dc355`) with `runner/broker/patches/nsjail-3.4-broker-sync.patch` (`--broker_sync_fds`).
  - Builds hardened `oj-broker` via `make verify-deps && make release` (excludes test binaries, ASan binaries, and fuzz corpora from final image).
- **Host-native broker compatibility (`deploy/scripts/run-host-native-compat.sh --broker-mode`)**:
  - Launches isolated transient `systemd-run` broker + runner units under `/run/oj-compat-<pid>` without touching production `/opt/onlinejudge/state` or `/opt/onlinejudge/jobs`.
