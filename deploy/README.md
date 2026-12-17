# Production Deployment & Operations Guide (`v1.0`)

This guide prepares the **Online Judge** stack (`caddy` + `backend` + `runner`) for deployment on the provisioned Azure VM (`online-judge-server`, Ubuntu 24.04 LTS x86_64, ~836 MiB usable RAM, 2 GiB swap, host swappiness 10) alongside Vercel Hobby (frontend), MongoDB Atlas, and Google Gemini API.

> [!WARNING]
> **Baseline Resource Notice — Private Benchmarking Required Before Public Deployment**
> - The baseline `docker-compose.prod.yml` intentionally removes unverified service-level `mem_limit` and `cpus` caps (a 320 MiB runner limit would break the Java sandbox's 512 MiB cgroup memory allowance) and preserves provisional V8 heap flags (`NODE_OPTIONS=--max-old-space-size=112` on `backend`, `--max-old-space-size=80` on `runner`).
> - Removing outer Compose limits does **not** weaken per-sandbox nsjail/cgroup v2 limits (`resourceLimits.js`: 128–512 MiB memory, `swap=0`, CPU, PIDs, deadlines, output caps), single-job concurrency (`RUNNER_MAX_CONCURRENT_JOBS=1`), queue limits (`3`, `15000ms`), or evaluation budget (`180000ms`).
> - **Do not assume 2 GiB of host swap guarantees successful Java compilation/execution.** While outer limits are unset, the 836 MiB host remains susceptible to host/container OOM if aggregate service memory exceeds available resources.
> - **Public deployment is blocked** until Phase 11.1 private benchmarking measures actual memory/CPU consumption and establishes verified container-level resource limits.

---

## 1. Architecture, Proxy Trust & Runner Privileges

| Component | Host | Exposed Public Ports | Internal Network & Trust |
|---|---|---|---|
| **Frontend (React + Vite)** | Vercel Hobby | HTTPS (Vercel edge) | Talks to `https://<API_DOMAIN>` (`VITE_API_URL`) |
| **Caddy 2 (`caddy`)** | Azure VM | `80/tcp`, `443/tcp` | Fixed IP `CADDY_PROXY_IP` (`172.30.240.10`) on `proxy-net` -> `backend:5000` |
| **Express API (`backend`)** | Azure VM | None | `proxy-net`, `runner-internal`; trusts **only** `TRUSTED_PROXY_IPS` (`172.30.240.10`) |
| **Secure Runner (`runner`)** | Azure VM | None | `runner-internal` (`internal: true`, no internet/IMDS route) |

### Peer-Specific Proxy Trust & Subnet Collision Check
- `backend` attaches to both `proxy-net` and `runner-internal`, so `trust proxy = 1` would allow peers on `runner-internal` or loopback to spoof `X-Forwarded-For`.
- `docker-compose.prod.yml` assigns `proxy-net` a configurable private subnet (`PROXY_NET_SUBNET=172.30.240.0/28`), pins `caddy` to `CADDY_PROXY_IP=172.30.240.10`, and configures `backend` with `TRUSTED_PROXY_IPS=172.30.240.10`.
- Before first startup on Ubuntu, confirm `PROXY_NET_SUBNET` does not collide with Azure VNet (`172.16.0.0/16`) or existing Docker bridges:
  ```bash
  ip route
  docker network ls
  ```

### Runner Privileges & Security Boundaries (Deferred to Phase 11.1 Runtime Verification)
- `runner` retains `cap_add: [SYS_ADMIN]` and `cgroup: private`, drops `AUDIT_WRITE`, `MKNOD`, `NET_RAW`, and mounts its private cgroup namespace writable at boot (`mount -o remount,rw /sys/fs/cgroup && exec node server.js`).
- **Required Linux mechanisms**:
  - **Writable cgroups v2 & `cgroup: private`**: gives the runner container its own isolated `/sys/fs/cgroup` namespace so `cgroups.js` (`CGROUP_PROFILE=local`) can evacuate internal daemon PIDs to `oj-daemon` and enforce `cpu`/`memory`/`pids` controllers on per-job `oj-jobs` cgroups without touching host or `backend` cgroups.
  - **Mount namespace & `CAP_SYS_ADMIN` / `SYS_CHROOT` / `SETUID` / `SETGID`**: required for `nsjail` to unshare namespaces, mount chroot/rootfs read-only, map `--user 65534:65534:1`, create `/sandbox/tmp`, and clean up job cgroups (`KILL`, `DAC_OVERRIDE`, `FOWNER`).
  - **Docker default seccomp & AppArmor**: retained intact (neither `privileged: true`, `pid: host`, `network_mode: host`, `/var/run/docker.sock`, host-wide writable cgroups, `seccomp:unconfined`, nor `apparmor:unconfined` is added).
- **Important**: The remount command and container sandbox behavior have **not** been executed on Linux in this environment (Docker Engine is unavailable on this Windows host); runtime verification is mandatory in Phase 11.1.

---

## 2. Runner Health Semantics

| State | Mechanism | Meaning |
|---|---|---|
| **1. Process Liveness** | `GET /health` | Unauthenticated HTTP `200`; indicates Express process is up, not sandbox readiness. |
| **2. Operational Health** | Compose `node src/healthcheck.js` -> `GET /api/v1/status` | Authenticated (reads `RUNNER_API_SECRET` from `process.env`, 3s timeout < 5s limit); passes iff `status === 'ok'`, `startup_cleanup_verified === true`, `cleanup_failed === false`, and valid schema. |
| **3. Fresh Coordinated Startup** | Backend `verifyStartupRunnerState()` | Stricter check on backend boot requiring `jobs_started === 0` alongside operational health. |
| **4. Temporary Execution Capacity** | `active_jobs > 0` / `accepting_jobs === false` / `cleanup_pending === true` | Runner stays **healthy** in Docker during legitimate running jobs or brief cleanup so Compose does not misclassify active work as unhealthy. |
| **5. Latched Cleanup Failure** | `cleanup_failed === true` | Runner fails its Compose health check and `backend` latches `RUNNER_INTERVENTION_REQUIRED` until operator coordinated recovery. |

---

## 3. Azure VM Prerequisites, Env Setup & Caddy Setup

Verify unified cgroups v2 on Ubuntu 24.04:
```bash
stat -fc %T /sys/fs/cgroup            # Expected: cgroup2fs
cat /sys/fs/cgroup/cgroup.controllers # Expected to include: cpu memory pids
```

Prepare server-only env files (outside git; never commit secrets):
```bash
cp deploy/compose.prod.env.example deploy/compose.prod.env
cp deploy/backend.prod.env.example deploy/backend.prod.env
cp deploy/runner.prod.env.example deploy/runner.prod.env
chmod 600 deploy/compose.prod.env deploy/backend.prod.env deploy/runner.prod.env
```
- Keep `CGROUP_PROFILE=local` in `deploy/runner.prod.env`. Never place `MONGO_URI`, `JWT_SECRET`, or `GEMINI_API_KEY` in `deploy/runner.prod.env`.
- Keep `FORMAT_ENABLE_NATIVE=false` and `FORMAT_ENABLE_PYTHON=false` in `deploy/backend.prod.env`.
- **Firewall**: During Phase 11.1 private verification, keep Azure NSG/UFW closed for `80`, `443`, `5000`, `8080`, `2019`. Only after Phase 11.1 benchmarking passes, open `80` and `443` for Caddy (`5000` and `8080` stay permanently unpublished/closed).

---

## 4. Restart Policies & Coordinated Operator Recovery

- **Restart policies**: `caddy` uses `restart: unless-stopped`; `backend` and `runner` use `restart: "no"`.
- **Consequences**:
  - `backend` and `runner` do **not** auto-restart on crash/OOM/exit, and a VM reboot requires manual/coordinated stack startup rather than letting `backend` or `runner` restart independently in an uncertain state.
  - `caddy` remains running during backend downtime (returning `502`/`503` cleanly without dropping ACME state).
  - Never try to recover an unhealthy or `RUNNER_INTERVENTION_REQUIRED` backend by restarting `backend` alone (`verifyStartupRunnerState()` will fail closed again if `runner` has `jobs_started > 0` or `cleanup_failed: true`).
  - **Known shutdown limitation**: `runner/server.js` calls `server.close(() => process.exit(0))` without an active sandbox job termination hook or bounded shutdown timeout, so an active long evaluation exceeding `stop_grace_period: 20s` relies on Docker `SIGKILL` plus host inspection and `runner/src/startupCleanup.js` on the next coordinated start.

### Coordinated Recovery & Startup Procedure
```bash
# 1. Stop application services cleanly
docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml down

# 2. Verify no lingering nsjail/sandbox processes or orphaned cgroups on host
ps aux | grep -E 'nsjail|oj-jobs'
ls -la /sys/fs/cgroup/ 2>/dev/null || true

# 3. Inspect prior failure logs if recovering from an incident
docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml logs --tail=200 backend runner

# 4. Start fresh coordinated lifecycle (runner healthy first -> backend -> caddy)
docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml up -d
```

---

## 5. Phase 11.1 Private Azure Verification (No Public Ports)

Use [`deploy/docker-compose.verify.yml`](file:///c:/Users/adigo/OnlineJudge/deploy/docker-compose.verify.yml) **only** for private Phase 11.1 verification (never include it in public deployment commands). Caddy does **not** start during initial private verification.

```bash
# On Azure VM: start ONLY runner and backend (backend bound solely to 127.0.0.1:5000)
docker compose --env-file deploy/compose.prod.env \
  -f docker-compose.prod.yml \
  -f deploy/docker-compose.verify.yml \
  up -d runner backend
```

From the developer workstation, create an SSH tunnel without opening Azure NSG ports `80`, `443`, `5000`, or `8080`:
```bash
ssh -N -L 5000:127.0.0.1:5000 azureuser@104.214.168.44
```
- Because `TRUSTED_PROXY_IPS` remains set to Caddy's private IP (`172.30.240.10`), requests arriving over the SSH loopback forward come from the Docker bridge gateway (untrusted peer) and cannot spoof `X-Forwarded-For`.
- **Browser / CORS note**: Production `FRONTEND_URL` validation strictly enforces `https://` origins. Do **not** weaken `env.js` or `FRONTEND_URL` to `http://localhost` for private testing. Use `curl` / API integration scripts against `http://127.0.0.1:5000` over SSH forwarding during private verification, and defer live browser CORS verification with the Vercel origin until Caddy HTTPS is verified on a restricted/staged DNS cutover (or test UI flows separately against a local dev backend).

---

## 6. Phase 11.1 Concrete Resource Benchmarking Plan

Execute this read-only monitoring & workload sequence on `online-judge-server` while running `runner` + `backend` (and then `caddy` during final proxy staging):

### Live Monitoring Terminals
```bash
# Terminal 1: Host memory, swap & CPU pressure (1s interval)
vmstat 1

# Terminal 2: Container RSS / CPU% snapshots
watch -n 2 'free -h && echo "---" && docker stats --no-stream'
```

### Step-by-Step Benchmark Sequence
1. **Baseline host idle memory** (before starting containers):
   ```bash
   free -h
   df -h
   docker system df
   ```
2. **Backend + Runner idle baseline** (after `up -d runner backend` via `docker-compose.verify.yml`):
   ```bash
   free -h
   docker stats --no-stream
   ```
3. **Caddy idle baseline** (when staging full proxy): capture `docker stats --no-stream` with `caddy` running.
4. **Workload probes** (capture `docker stats --no-stream`, `free -h`, and read-only cgroup stats after each step):
   - **JavaScript Prettier formatting** (100 KB input -> measures backend worker `64m` heap overhead).
   - **Single Run & Compile benchmarks across all 5 languages**:
     1. `c` compile + execute
     2. `cpp` compile + execute (e.g., `<bits/stdc++.h>` + `std::sort` on 100k ints)
     3. `python` execute
     4. `javascript` execute
     5. `java` compilation (`javac`) peak memory
     6. `java` execution (`java`) peak memory (up to 512 MiB sandbox ceiling)
   - **Full multi-test-case evaluation** (e.g., 20–50 test cases in C++ and Java under `RUNNER_MAX_EVAL_TIMEOUT_MS=180000`).
   - **Maximum payload test**: ~256 KiB source + 256 KiB stdin, and ~4 MiB evaluation response boundary.
   - **Queue saturation**: submit 5 concurrent Run requests from different test users -> confirm 1 active, 3 queued (`QUEUE_FULL` 503 on 5th), clean queue drain.
   - **Repeated sequential runs**: 20 consecutive C++/Java runs -> verify RSS stabilizes and zero workspace leak.

### Read-Only Kernel, Cgroup & Disk Inspection
```bash
# Kernel OOM events (run with sudo if dmesg is restricted)
dmesg -T | grep -iE 'oom|killed process' || journalctl -k --no-pager | grep -iE 'oom|killed process'

# Read-only runner container cgroup memory events & CPU throttling (replace <cid> with runner container ID)
CID=$(docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml ps -q runner)
docker exec "$CID" sh -c 'cat /sys/fs/cgroup/memory.events 2>/dev/null; echo "---"; cat /sys/fs/cgroup/cpu.stat 2>/dev/null; echo "---"; ls -la /opt/onlinejudge/jobs /sys/fs/cgroup/oj-jobs 2>/dev/null'

# Disk & Docker usage
df -h
docker system df
```

### Mandatory Phase 11.1 Pass Criteria (Before Public Deployment)
- Zero host or container OOM kills (`oom_kill 0` in kernel logs and `memory.events`).
- Zero unexpected `backend` or `runner` container exits (`docker compose ps` shows clean running/healthy state throughout).
- Zero lost, hung, or orphaned sandbox jobs (`ls -la /opt/onlinejudge/jobs` and `/sys/fs/cgroup/oj-jobs` contain no leftover `job-*` directories after completion).
- No persistent workspace disk growth across repeated runs.
- No unexplained execution timeouts under normal VM CPU credit levels (record `cpu.stat` `nr_throttled` / `throttled_usec`).
- All 5 languages (`c`, `cpp`, `python`, `java`, `javascript`) compile and pass end-to-end Run & Submit checks cleanly (if Java or another runtime threatens host stability at 836 MiB RAM, keep it disabled before opening public traffic).
- Host retains sufficient free/available operational RAM headroom (not thrashing swap) and measured peaks yield justified container-level `mem_limit` / `cpus` values to add back into `docker-compose.prod.yml` before public launch.

---

## 7. Production Image Build & GHCR Publishing Pipeline (Phase 11.1.2)

Because the Azure VM has ~836 MiB usable physical RAM, production `linux/amd64` images are built off-host in GitHub Actions via [`.github/workflows/build-production.yml`](../.github/workflows/build-production.yml) and published to **GitHub Container Registry (`ghcr.io`)**. The workflow is **build-and-publish only**; it never connects to or deploys to Azure.

### Trigger Conditions & Modes
- **Automatic push build (`push` on `release/v1.0`)**:
  - Runs automatically on pushes to `release/v1.0`, skipping documentation-only commits (`**/*.md`, `docs/**`).
  - Runs in **`strict`** mode by default: if Linux sandbox runtime verification fails (`environment_restriction`, `application_defect`, or `unknown`), image publication is blocked.
  - **Observed GitHub-hosted runner limitation**: GitHub-hosted `ubuntu-24.04` runners block remounting the private cgroup v2 filesystem read-write during `runner-linux-runtime` `Phase 0` preflight (`PREFLIGHT_FAILED_STEP=Remounting private cgroup filesystem`, `PREFLIGHT_STEP_EXIT_CODE=32`: `mount: /sys/fs/cgroup: cannot remount cgroup read-write, is write-protected.`).
  - **Temporary release-branch authorization (`[publish-unverified]`)**: Because `workflow_dispatch` is unavailable until the workflow exists on the default branch (`main`), an explicitly authorized push on `release/v1.0` may publish private `-unverified` verification images **only when all** of the following hold:
    - Event is `push` on `refs/heads/release/v1.0` in the non-fork `Aditya-AG7/OnlineJudge` repository.
    - The head commit message contains `[publish-unverified]`.
    - All application regression tests, `oxlint`, Vite production build, both `linux/amd64` Docker builds, and both image-content verification jobs pass.
    - `runner-linux-runtime` executes its full preflight (never skipped) and fails specifically at `Remounting private cgroup filesystem` with the observed write-protected cgroup remount error and `environment_restriction` classification (no application defects, failed security assertions, or `unknown` failures).
  - Images published through this path use the `<full-commit-sha>-unverified` tag, are authorized **only** for private Azure VM verification, and are **never** approved for public deployment until mandatory Azure runtime and security verification (Sections 5 & 6) passes.
  - **Phase 12 cleanup requirement**: This temporary `[publish-unverified]` push-based authorization mechanism must be removed during Phase 12 CI/CD hardening once the default-branch workflow and runner verification strategy are finalized.
- **Manual build (`workflow_dispatch`)**:
  - **GitHub default-branch requirement**: GitHub Actions only enables `workflow_dispatch` in the UI/API once the workflow file exists on the repository's **default branch** (typically `main`). While the workflow exists only on `release/v1.0`, manual `workflow_dispatch` is **not** immediately triggerable.
  - Once `workflow_dispatch` is available, it runs regardless of path filters and exposes `publish_mode`:
    - `strict` (default): blocks publishing unless all tests, builds, image-content checks, and Linux runtime sandbox tests pass.
    - `build-only-unverified`: allows publishing **private verification images** (`<commit-sha>-unverified`) **only** when an independent bounded environment preflight in `runner-linux-runtime` confirms a hosted-runner `environment_restriction` (and never when `failure_classification` is `application_defect` or `unknown`). Application unit tests, lint, frontend production build, image builds, and image-content verification are **never** bypassed. Images published in this mode are explicitly flagged as requiring Linux/Azure runtime verification before public deployment.

### Job Pipeline, Permissions & Cost Controls
1. **`regression-tests`**: Installs `frontend`, `backend`, and `runner` dependencies with `npm ci` (cached on Node.js 22), runs `frontend test`, `frontend run lint`, `VITE_API_URL=https://api.example.com npm --prefix frontend run build`, `backend test`, and `runner test`.
2. **`build-and-verify-backend`** & **`build-and-verify-runner`** (parallel after `regression-tests`): Build `linux/amd64` images via Docker Buildx with separate GHA build-cache scopes (`scope=backend` and `scope=runner`, `mode=max`), verify image contents/entrypoints/toolchains/absence of secrets, and export the exact verified images as short-lived (1-day) workflow artifacts so `publish` never rebuilds unverified images.
3. **`runner-linux-runtime`**: Loads the verified runner image, confirms the loaded Image ID matches `build-and-verify-runner`, and runs a bounded environment preflight (`cgroups v2`, `--cgroupns=private`, `mount -o remount,rw /sys/fs/cgroup`, `cpu`/`memory`/`pids` controller delegation, and a standalone `nsjail` namespace probe) under production capabilities and default Docker AppArmor/seccomp. Only if the preflight passes does it run production-equivalent container startup, authenticated `/api/v1/status`, `src/healthcheck.js`, all 5 language executions, `CompileError`, timeout, job cleanup, and all 6 `runner/tests/*-smoke-test.sh` scripts. Failures are classified strictly as `environment_restriction` (preflight-confirmed), `application_defect`, or `unknown` (default).
4. **`publish`**: Uses `GITHUB_TOKEN` with `packages: write` scoped strictly to this job (all other jobs have `contents: read` only). Verifies loaded Image IDs, checks GHCR for existing tag conflicts **before** pushing either image, pushes the release pair, verifies each remote manifest and digest directly from GHCR against the verified Image ID, reports partial or unverified pair states without deleting remote tags/packages, and prints digest-pinned `BACKEND_IMAGE` / `RUNNER_IMAGE` references.

> [!NOTE]
> **GitHub Actions & GHCR Usage Allowances**
> Standard `ubuntu-24.04` GitHub-hosted runners are used with bounded timeouts, separate Buildx cache scopes, and 1-day artifact retention. On private repositories, GitHub Actions runner minutes, artifact storage, build cache storage, and GHCR storage/data transfer are subject to account-dependent allowances and billing quotas — do not assume unlimited free private-repository usage or enable paid infrastructure/visibility changes automatically.

### Required GitHub Repository Settings
1. **Actions enabled**: `Settings -> Actions -> General -> Actions permissions` must allow repository/GitHub-owned actions (or the SHA-pinned `actions/*` and `docker/*` actions used in the workflow).
2. **Workflow `GITHUB_TOKEN` permissions**: Under `Settings -> Actions -> General -> Workflow permissions`, keep the default minimal setting or allow explicit workflow `permissions:` blocks so the `publish` job can exercise `packages: write` via `GITHUB_TOKEN` (no PAT or Azure/SSH credentials required).
3. **Linked repository access (if packages remain private)**: In GitHub Packages settings for both `<repo>-backend` and `<repo>-runner`, verify the repository is linked with appropriate read/write access.

### GHCR Image Naming, Tags & Digest Strategy
- Repository names are normalized to lowercase from the GitHub repository owner and name:
  - `ghcr.io/<owner>/<repository>-backend`
  - `ghcr.io/<owner>/<repository>-runner`
- **Tags**:
  - Runtime-verified builds publish with the full 40-character Git commit SHA: `:<git-sha>`.
  - Manual `build-only-unverified` builds publish with `:<git-sha>-unverified`.
  - Mutable `:latest` tags are never used.
  - Re-running on the same commit SHA detects existing remote tags: identical image content is preserved without overwriting, and differing content triggers an explicit conflict failure without overwriting the tag.
- **OCI labels**: Images include `org.opencontainers.image.source`, `org.opencontainers.image.revision`, `org.opencontainers.image.created`, `org.opencontainers.image.version`, `org.opencontainers.image.title`, and `org.opencontainers.image.description`.

### Inspecting Workflow Logs & Retrieving Image References
1. Open **GitHub -> Actions -> Production Image Build and Publish** and select the target workflow run (or run `gh run list --workflow=build-production.yml` and `gh run view <run-id>`).
2. Inspect each job's logs — in particular `runner-linux-runtime` (to confirm whether hosted-runner sandbox verification passed or hit an environment restriction) and `publish`.
3. Copy the exact digest-pinned lines from the **`publish` job Summary** (or logs):
   ```text
   BACKEND_IMAGE=ghcr.io/<owner>/<repository>-backend@sha256:<digest>
   RUNNER_IMAGE=ghcr.io/<owner>/<repository>-runner@sha256:<digest>
   ```

### Inspecting Package Visibility (Public vs. Private)
1. On GitHub, navigate to your user/organization **Packages** tab (or the **Packages** sidebar on the repository home page) and open `<repository>-backend` and `<repository>-runner`.
2. Open **Package settings** to check whether each package is **Private** or **Public**:
   - **Private packages** (recommended during Phase 11.1 verification and mandatory for `-unverified` builds): require read-only registry authentication from the Azure VM before `docker pull` and count against private account storage/transfer quotas.
   - **Public packages**: allow unauthenticated pulls from the Azure VM, but make image layers readable to anyone on the internet. Only make packages public deliberately after confirming zero secrets exist in any layer and runtime verification is complete. (Never automate changing package visibility in CI.)

### Authenticating the Azure VM for Private GHCR Pulls (Least-Privilege)
If the GHCR packages are **private**, authenticate Docker on the Azure VM using a dedicated **read-only** Personal Access Token (`read:packages` scope **only** — no `write:packages`, `repo`, or `admin` scopes):
1. Generate the read-only `read:packages` token in GitHub Settings -> Developer settings (for an account with read access to the private packages) without saving it into git or `.env` files.
2. On the Azure VM, log in interactively via stdin so the token never appears in shell arguments, process lists, or command history:
   ```bash
   printf '%s' "Enter GHCR read-only token: " >&2
   IFS= read -rs GHCR_READ_TOKEN
   printf '\n' >&2
   printf '%s\n' "$GHCR_READ_TOKEN" | docker login ghcr.io -u <github-username> --password-stdin
   unset GHCR_READ_TOKEN
   chmod 600 ~/.docker/config.json
   ```

### Pulling, Verifying & Configuring Pinned Images on the Azure VM
1. Populate `deploy/compose.prod.env` on the Azure VM (never commit this file) using the exact `@sha256:` references from the workflow summary:
   ```bash
   BACKEND_IMAGE=ghcr.io/<owner>/<repository>-backend@sha256:<backend-digest>
   RUNNER_IMAGE=ghcr.io/<owner>/<repository>-runner@sha256:<runner-digest>
   ```
2. Pull the digest-pinned images cleanly onto the Azure VM:
   ```bash
   docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml pull backend
   docker pull --platform=linux/amd64 "$RUNNER_IMAGE"
   ```
   *(Because the execution runner now runs host-natively via `onlinejudge-runner.service`, `docker-compose.prod.yml` manages `backend` and `caddy`, while `deploy/scripts/install-runner.sh` extracts runner artifacts from `RUNNER_IMAGE`.)*
3. Confirm both pulled images target `linux/amd64`:
   ```bash
   set -a && . ./deploy/compose.prod.env && set +a
   docker image inspect "$BACKEND_IMAGE" --format '{{.Os}}/{{.Architecture}}'
   docker image inspect "$RUNNER_IMAGE" --format '{{.Os}}/{{.Architecture}}'
   # Expected for both: linux/amd64
   ```
4. Verify the pulled image digests match the workflow summary:
   ```bash
   docker image inspect "$BACKEND_IMAGE" --format '{{json .RepoDigests}}'
   docker image inspect "$RUNNER_IMAGE" --format '{{json .RepoDigests}}'
   ```
5. Proceed to **Section 5 (Phase 11.1 Private Azure Verification)**, **Section 6 (Benchmarking Plan)**, and **Section 7 (Host-Native Systemd Runner Deployment & Verification)**. **Azure VM runtime verification remains mandatory regardless of GitHub Actions results.**

---

## 7. Host-Native Production Runner (Phase 11.1.4C)

### Architecture Overview
Containerized `runner` execution is blocked in Docker on GitHub-hosted Linux and Azure (`mount: /sys/fs/cgroup: cannot remount cgroup read-write, is write-protected.`). Production uses:

```text
Caddy (Docker, proxy-net 172.30.240.10)
  -> Express Backend (Docker, proxy-net + runner-net 172.30.241.2)
       -> Private authenticated HTTP (http://172.30.241.1:8080, Bearer secret)
            -> onlinejudge-runner.service (Host-native systemd, User=oj-runner, Delegate=cpu memory pids)
                 -> nsjail (/opt/onlinejudge/current/bin/nsjail)
                      -> Language rootfs + read-only toolchains + Kafel seccomp
```

- **Local development** (`docker-compose.yml`) remains unchanged (`CGROUP_PROFILE=local`).
- **Production Compose** (`docker-compose.prod.yml`) runs only `backend` and `caddy`; `runner` is installed atomically from the pinned `RUNNER_IMAGE` artifact on the Azure host.

### Host Prerequisites (Azure Ubuntu 24.04 x86_64)
1. Required runtime libraries for `nsjail`:
   ```bash
   sudo apt-get update
   sudo apt-get install -y --no-install-recommends libprotobuf32t64 libnl-route-3-200
   ```
2. Reproducible Node.js 22 provisioning (NodeSource APT + GPG keyring, matching `runner/Dockerfile.prod`; never use unverified `curl | bash`):
   ```bash
   sudo apt-get update
   sudo apt-get install -y --no-install-recommends ca-certificates curl gnupg
   sudo install -d -m 0755 /etc/apt/keyrings
   curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
   echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
   sudo apt-get update
   sudo apt-get install -y --no-install-recommends nodejs
   node -v   # Must print v22.x.y
   which node  # Expected: /usr/bin/node
   ```

### Privilege Model, Security Gate (Phase 11.1.7) & Bounded Azure Verification
- **Daemon identity**: Runs under dedicated non-login system account `oj-runner:oj-runner` (not `root`, and never added to the `docker` group).
- **Capabilities**: `CapabilityBoundingSet` and `AmbientCapabilities` are restricted to `CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL` so `nsjail` can create mount/PID/net/user/cgroup namespaces and map UID/GID `65534:65534` under Ubuntu 24.04 (`kernel.apparmor_restrict_unprivileged_userns=1`) while keeping `NoNewPrivileges=yes` enabled and omitting `CAP_DAC_OVERRIDE` / `CAP_DAC_READ_SEARCH`.
- **Credential & Docker isolation**: `/opt/onlinejudge/env/backend.prod.env` (`0600 root:root`), `/opt/onlinejudge/env/runner.prod.env` (`0600 root:root`), and `/opt/onlinejudge/env/compose.prod.env` (`0600 root:root`) reside in `/opt/onlinejudge/env` (`0700 root:root`) and are additionally masked via `InaccessiblePaths=-/opt/onlinejudge/env/backend.prod.env -/run/docker.sock -/var/run/docker.sock -/var/lib/docker -/root -/home`. `runner.prod.env` must never contain `MONGO_URI`, `JWT_SECRET`, or `GEMINI_API_KEY`.
- **Public approval blockers (Phase 11.1.7 gate before Phase 11.1.10)**:
  - **Ambient `CAP_SYS_ADMIN` exposure**: Conditionally acceptable **only for private Azure verification with trusted diagnostic/test programs**. Because Node.js holds `CAP_SYS_ADMIN`, `ProtectSystem=strict`, `ProtectHome=yes`, and `InaccessiblePaths=` are defense-in-depth only and **not** a complete isolation boundary against a compromised Node.js daemon. **Phase 11.1.7 must evaluate and implement a narrowly scoped privileged execution broker or alternative privilege separation before Phase 11.1.10 public deployment approval.**
  - **Abrupt termination / crash recovery**: `cleanup-failure.json` is written during handled startup, execution, or graceful `SIGTERM` failures, and **may not be persisted on abrupt `SIGKILL`, OOM kill, or storage failure**. During controlled private verification, abnormal runner termination requires **mandatory manual host inspection** (check processes, `oj-jobs` cgroups, and `/opt/onlinejudge/jobs`). Phase 11.1.7 crash-recovery hardening must evaluate writing a persistent dirty-state marker *before* execution admission.

**Standalone bounded Azure verification procedure for `oj-runner` capability & hardening compatibility** (trusted diagnostics only; uses `/opt/toolchain/bin/python3` inside `/opt/onlinejudge/current/rootfs/python` + `python.kafel` — do not weaken capabilities, systemd hardening, AppArmor, or seccomp):
```bash
PRIV_UNIT="oj-priv-verify-$(date +%s)-$$"
sudo systemd-run --wait --pipe --collect \
  -u "${PRIV_UNIT}.service" \
  -p User=oj-runner -p Group=oj-runner \
  -p Delegate="cpu memory pids" \
  -p CPUAccounting=yes -p MemoryAccounting=yes -p TasksAccounting=yes \
  -p RuntimeMaxSec=30s -p TimeoutStopSec=10s \
  -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes \
  -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes \
  -p ProtectKernelTunables=yes -p ProtectKernelModules=yes -p ProtectKernelLogs=yes \
  -p ProtectControlGroups=no -p LockPersonality=yes -p RestrictRealtime=yes \
  -p ReadOnlyPaths="/opt/onlinejudge/releases /opt/onlinejudge/current" \
  -p ReadWritePaths="/opt/onlinejudge/jobs /opt/onlinejudge/state" \
  -p InaccessiblePaths="-/opt/onlinejudge/env/backend.prod.env -/run/docker.sock -/var/run/docker.sock -/var/lib/docker -/root -/home" \
  -p CapabilityBoundingSet="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
  -p AmbientCapabilities="CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL" \
  -p RestrictAddressFamilies="AF_UNIX AF_INET AF_INET6 AF_NETLINK" \
  /bin/bash -s -- "${PRIV_UNIT}.service" <<'EOF'
set -euo pipefail
EXPECTED_UNIT="$1"
echo "=== 1. Identity, Capabilities & Hardening ==="
id
grep -E '^(Uid|Gid|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):' /proc/self/status

echo "=== 2. Delegated Cgroup Hierarchy ==="
CG_REL="$(cut -d: -f3 /proc/self/cgroup)"
[ "$CG_REL" = "/system.slice/${EXPECTED_UNIT}" ] || { echo "Unexpected cgroup path: $CG_REL" >&2; exit 1; }
CG_BASE="/sys/fs/cgroup${CG_REL}"
[ -w "${CG_BASE}/cgroup.procs" ] || { echo "Delegated cgroup not writable: ${CG_BASE}" >&2; exit 1; }
mkdir -p "${CG_BASE}/oj-daemon" "${CG_BASE}/oj-jobs"
echo $$ > "${CG_BASE}/oj-daemon/cgroup.procs"
REMAINING_PROCS="$(tr -d ' \n' < "${CG_BASE}/cgroup.procs")"
[ -z "$REMAINING_PROCS" ] || { echo "Parent cgroup not process-free: $REMAINING_PROCS" >&2; exit 1; }
echo "+cpu +memory +pids" > "${CG_BASE}/cgroup.subtree_control"
echo "+cpu +memory +pids" > "${CG_BASE}/oj-jobs/cgroup.subtree_control"

JOB_CG="${CG_BASE}/oj-jobs/job-priv-1"
mkdir -p "$JOB_CG"
for c in cpu memory pids; do
  grep -qw "$c" "${JOB_CG}/cgroup.controllers" || { echo "Missing controller $c in ${JOB_CG}" >&2; exit 1; }
done
echo "+cpu +memory +pids" > "${JOB_CG}/cgroup.subtree_control"

echo "=== 3. Production Rootfs/Seccomp Probe & Live Cgroup Readback ==="
PROBE_OUT="$(mktemp)"
trap 'rm -f "$PROBE_OUT"; rmdir "${JOB_CG}"/NSJAIL.* 2>/dev/null || true; rmdir "$JOB_CG" 2>/dev/null || true' EXIT
/opt/onlinejudge/current/bin/nsjail \
  --really_quiet \
  --mode o \
  --user 65534:65534:1 \
  --group 65534:65534:1 \
  --chroot /opt/onlinejudge/current/rootfs/python \
  --cwd /sandbox \
  --use_cgroupv2 --cgroupv2_mount "$JOB_CG" \
  --cgroup_mem_max 67108864 --cgroup_mem_swap_max 0 \
  --cgroup_pids_max 4 --cgroup_cpu_ms_per_sec 500 \
  --rlimit_as 256 --rlimit_fsize 16 --rlimit_stack 64 --rlimit_nofile 256 \
  --time_limit 5 \
  --seccomp_policy /opt/onlinejudge/current/runner/config/seccomp/python.kafel \
  --env PATH=/opt/toolchain/bin:/usr/bin:/bin \
  --bindmount /dev/null:/dev/null \
  --bindmount_ro /dev/urandom:/dev/urandom \
  --bindmount_ro /opt/onlinejudge/current/toolchains/python:/opt/toolchain \
  --tmpfsmount /sandbox/tmp \
  -- /opt/toolchain/bin/python3 -c 'import os, time; print("SANDBOX_IDS", os.getuid(), os.geteuid(), os.getgid(), os.getegid(), flush=True); time.sleep(2)' >"$PROBE_OUT" &
NSJAIL_PID=$!

LIVE_READ=0
for _ in $(seq 1 20); do
  NSJAIL_SUB="$(find "$JOB_CG" -mindepth 1 -maxdepth 1 -type d -name 'NSJAIL.*' | head -n 1 || true)"
  if [ -n "$NSJAIL_SUB" ] && [ -s "${NSJAIL_SUB}/cgroup.procs" ]; then
    echo "LIVE_CGROUP_DIR=${NSJAIL_SUB}"
    echo "memory.max=$(cat "${NSJAIL_SUB}/memory.max")"
    echo "memory.swap.max=$(cat "${NSJAIL_SUB}/memory.swap.max")"
    echo "pids.max=$(cat "${NSJAIL_SUB}/pids.max")"
    echo "cpu.max=$(cat "${NSJAIL_SUB}/cpu.max")"
    LIVE_READ=1
    break
  fi
  sleep 0.1
done
wait "$NSJAIL_PID"
cat "$PROBE_OUT"
grep -q '^SANDBOX_IDS 65534 65534 65534 65534$' "$PROBE_OUT"
[ "$LIVE_READ" -eq 1 ] || { echo "Failed to observe live NSJAIL child cgroup limits" >&2; exit 1; }
for child in "$JOB_CG"/NSJAIL.*; do
  [ -e "$child" ] && rmdir "$child"
done
rmdir "$JOB_CG"
trap - EXIT
rm -f "$PROBE_OUT"
echo "PASS: Privilege & live cgroup probe succeeded"
EOF
# Confirm no residual diagnostic unit or sandbox processes exist
systemctl is-active "${PRIV_UNIT}.service" >/dev/null 2>&1 && { echo "Residual diagnostic unit active" >&2; exit 1; } || echo "OK: diagnostic unit cleaned"
pgrep -a nsjail || echo "OK: no residual nsjail processes"
```

### SCP Deployment Layout, Protected Directory Hierarchy & Staging Workflow
Because `/opt/onlinejudge` was previously initialized under `azureuser`, establish root-owned protection explicitly with `sudo install` (do **not** rely on `chmod` to fix ownership and do **not** transfer local `.env` files or overwrite `/opt/onlinejudge/env/*.prod.env`):

1. **Stage files from local workstation into `$HOME/oj-stage` on Azure** (never SCP directly into `/opt/onlinejudge`):
   ```bash
   ssh <azure-user>@<azure-host> 'mkdir -p ~/oj-stage/deploy/scripts ~/oj-stage/deploy/systemd'
   scp docker-compose.prod.yml <azure-user>@<azure-host>:~/oj-stage/docker-compose.prod.yml
   scp deploy/docker-compose.verify.yml deploy/Caddyfile deploy/README.md \
     <azure-user>@<azure-host>:~/oj-stage/deploy/
   scp deploy/scripts/install-runner.sh \
     <azure-user>@<azure-host>:~/oj-stage/deploy/scripts/install-runner.sh
   scp deploy/systemd/onlinejudge-runner.service \
     <azure-user>@<azure-host>:~/oj-stage/deploy/systemd/onlinejudge-runner.service
   ```
2. **Protect hierarchy & install staged files as `root` on Azure**:
   ```bash
   sudo chown root:root /opt/onlinejudge
   sudo chmod 0755 /opt/onlinejudge
   sudo install -d -o root -g root -m 0755 /opt/onlinejudge/releases /opt/onlinejudge/deploy /opt/onlinejudge/deploy/scripts /opt/onlinejudge/deploy/systemd
   sudo install -d -o root -g root -m 0700 /opt/onlinejudge/env
   sudo install -d -o oj-runner -g oj-runner -m 0711 /opt/onlinejudge/jobs
   sudo install -d -o oj-runner -g oj-runner -m 0700 /opt/onlinejudge/state

   sudo install -o root -g root -m 0644 ~/oj-stage/docker-compose.prod.yml /opt/onlinejudge/docker-compose.prod.yml
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/docker-compose.verify.yml /opt/onlinejudge/deploy/docker-compose.verify.yml
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/Caddyfile /opt/onlinejudge/deploy/Caddyfile
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/README.md /opt/onlinejudge/deploy/README.md
   sudo install -o root -g root -m 0750 ~/oj-stage/deploy/scripts/install-runner.sh /opt/onlinejudge/deploy/scripts/install-runner.sh
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/systemd/onlinejudge-runner.service /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
   rm -rf ~/oj-stage
   ```

### Secret-Preserving Atomic Environment Migration
Creates protected backups (`0700`/`0600 root:root`), rejects duplicate keys, atomically replaces `/opt/onlinejudge/env/{backend,runner,compose}.prod.env` via `fsync` + `os.replace`, preserves all secrets (`MONGO_URI`, `JWT_SECRET`, `GEMINI_API_KEY`, `RUNNER_API_SECRET`, etc.), and prints PASS/FAIL only:
```bash
sudo python3 - <<'PY'
import os, re, shutil, sys, tempfile
from datetime import datetime, timezone

ENV_DIR = "/opt/onlinejudge/env"
PATHS = {
    "backend": os.path.join(ENV_DIR, "backend.prod.env"),
    "runner": os.path.join(ENV_DIR, "runner.prod.env"),
    "compose": os.path.join(ENV_DIR, "compose.prod.env"),
}

os.chown(ENV_DIR, 0, 0)
os.chmod(ENV_DIR, 0o700)
ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
backup_dir = os.path.join(ENV_DIR, "backups", ts)
os.makedirs(backup_dir, mode=0o700, exist_ok=True)
os.chown(os.path.dirname(backup_dir), 0, 0)
os.chmod(os.path.dirname(backup_dir), 0o700)
os.chown(backup_dir, 0, 0)
os.chmod(backup_dir, 0o700)

def parse_env_lines(path):
    lines = open(path, "r", encoding="utf-8").read().splitlines()
    seen = {}
    for idx, line in enumerate(lines, 1):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "=" not in line:
            raise ValueError(f"Malformed line {idx} in {path}")
        key = line.split("=", 1)[0].strip()
        if key in seen:
            raise ValueError(f"Duplicate key '{key}' in {path} (lines {seen[key]} and {idx})")
        seen[key] = idx
    return lines

def atomic_write_env(path, new_lines):
    dir_name = os.path.dirname(path)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=dir_name, prefix=".env.tmp.", delete=False) as tf:
            tmp_path = tf.name
            os.fchown(tf.fileno(), 0, 0)
            os.fchmod(tf.fileno(), 0o600)
            tf.write("\n".join(new_lines) + "\n")
            tf.flush()
            os.fsync(tf.fileno())
        os.replace(tmp_path, path)
        os.chown(path, 0, 0)
        os.chmod(path, 0o600)
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise

def upsert_env(lines, updates, remove_keys=()):
    out = []
    remaining = dict(updates)
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            out.append(line)
            continue
        k = line.split("=", 1)[0].strip()
        if k in remove_keys:
            continue
        if k in remaining:
            out.append(f"{k}={remaining.pop(k)}")
        else:
            out.append(line)
    for k, v in remaining.items():
        out.append(f"{k}={v}")
    return out

for name, p in PATHS.items():
    st = os.lstat(p)
    if os.path.islink(p):
        raise ValueError(f"Refusing symlink env file: {p}")
    bak = os.path.join(backup_dir, os.path.basename(p))
    shutil.copy2(p, bak)
    os.chown(bak, 0, 0)
    os.chmod(bak, 0o600)

b_lines = parse_env_lines(PATHS["backend"])
r_lines = parse_env_lines(PATHS["runner"])
c_lines = parse_env_lines(PATHS["compose"])

b_new = upsert_env(b_lines, {"RUNNER_BASE_URL": "http://172.30.241.1:8080"})
r_new = upsert_env(r_lines, {
    "CGROUP_PROFILE": "ec2",
    "RUNNER_HOST": "172.30.241.1",
    "EC2_CGROUP_SERVICE_PATH": "/system.slice/onlinejudge-runner.service",
    "ONLINEJUDGE_BASE_DIR": "/opt/onlinejudge/current",
    "NSJAIL_BIN": "/opt/onlinejudge/current/bin/nsjail",
    "JOBS_DIR": "/opt/onlinejudge/jobs",
    "RUNNER_STATE_DIR": "/opt/onlinejudge/state",
    "RUNNER_SHUTDOWN_GRACE_MS": "15000",
})
c_new = upsert_env(c_lines, {
    "BACKEND_ENV_FILE": "/opt/onlinejudge/env/backend.prod.env",
    "RUNNER_DOCKER_NETWORK": "onlinejudge-runner-net",
    "RUNNER_BRIDGE_SUBNET": "172.30.241.0/29",
    "RUNNER_BRIDGE_GATEWAY": "172.30.241.1",
    "BACKEND_RUNNER_IP": "172.30.241.2",
    "RUNNER_BASE_URL": "http://172.30.241.1:8080",
}, remove_keys=("RUNNER_ENV_FILE",))

atomic_write_env(PATHS["backend"], b_new)
atomic_write_env(PATHS["runner"], r_new)
atomic_write_env(PATHS["compose"], c_new)

def to_map(lines):
    m = {}
    for l in lines:
        s = l.strip()
        if s and not s.startswith("#"):
            k, v = l.split("=", 1)
            m[k.strip()] = v.strip()
    return m

bm, rm, cm = to_map(parse_env_lines(PATHS["backend"])), to_map(parse_env_lines(PATHS["runner"])), to_map(parse_env_lines(PATHS["compose"]))
checks = [
    ("Matching non-empty RUNNER_API_SECRET", bool(bm.get("RUNNER_API_SECRET")) and bm.get("RUNNER_API_SECRET") == rm.get("RUNNER_API_SECRET")),
    ("JWT_SECRET distinct from RUNNER_API_SECRET", bool(bm.get("JWT_SECRET")) and bm.get("JWT_SECRET") != bm.get("RUNNER_API_SECRET")),
    ("MONGO_URI and GEMINI_API_KEY preserved", bm.get("MONGO_URI", "").startswith("mongodb") and bool(bm.get("GEMINI_API_KEY"))),
    ("Architecture vars set", bm.get("RUNNER_BASE_URL") == "http://172.30.241.1:8080" and rm.get("CGROUP_PROFILE") == "ec2" and rm.get("RUNNER_HOST") == "172.30.241.1" and cm.get("BACKEND_ENV_FILE") == "/opt/onlinejudge/env/backend.prod.env"),
    ("Obsolete Docker runner vars removed", "RUNNER_ENV_FILE" not in cm),
    ("Restrictive 0600 root:root permissions", all((os.stat(p).st_uid == 0 and (os.stat(p).st_mode & 0o777) == 0o600) for p in PATHS.values())),
]
failed = False
for label, ok in checks:
    print(f"{'PASS' if ok else 'FAIL'}: {label}")
    if not ok:
        failed = True
sys.exit(1 if failed else 0)
PY
```

### Persistent Runner Network Validation & Host Firewall
Validate subnet non-overlap, create or strictly verify `onlinejudge-runner-net` (rejecting mismatched driver/subnet/gateway), and verify UFW `INPUT` filtering:
```bash
# Check existing routes/Docker subnets before creating 172.30.241.0/29
ip route show
sudo docker network ls -q | xargs -r sudo docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{end}}'

if ! sudo docker network inspect onlinejudge-runner-net >/dev/null 2>&1; then
  sudo docker network create --driver bridge --subnet 172.30.241.0/29 --gateway 172.30.241.1 onlinejudge-runner-net
fi
sudo docker network inspect onlinejudge-runner-net --format '{{.Driver}} {{(index .IPAM.Config 0).Subnet}} {{(index .IPAM.Config 0).Gateway}}'
# Must print: bridge 172.30.241.0/29 172.30.241.1

RUNNER_BR_IF="br-$(sudo docker network inspect onlinejudge-runner-net --format '{{.Id}}' | cut -c1-12)"
ip -4 addr show dev "$RUNNER_BR_IF" | grep -F "172.30.241.1"
sudo ufw default deny incoming
sudo ufw allow in on "$RUNNER_BR_IF" proto tcp from 172.30.241.2 to 172.30.241.1 port 8080 comment 'backend-to-host-runner'
sudo ufw status numbered
```
- `onlinejudge-runner.service` enforces `ExecStartPre=/usr/bin/node /opt/onlinejudge/current/runner/server.js --preflight`, verifying `172.30.241.1` is actively assigned on a host interface before startup (`After=docker.service` alone is insufficient).
- **Authenticated backend-to-runner & negative connectivity checks** (uses existing `RUNNER_API_SECRET` inside the running `backend` container; never exposes the secret in shell arguments or output):
  ```bash
  # 1. Positive /health + /api/v1/status auth matrix from backend (172.30.241.2 -> 172.30.241.1:8080)
  sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml exec -T backend node -e '
    const assert = require("node:assert/strict");
    (async () => {
      const base = process.env.RUNNER_BASE_URL;
      const secret = process.env.RUNNER_API_SECRET;
      assert.equal((await fetch(`${base}/health`)).status, 200);
      assert.equal((await fetch(`${base}/api/v1/status`)).status, 401);
      assert.equal((await fetch(`${base}/api/v1/status`, { headers: { Authorization: "Bearer wrong-secret" } })).status, 401);
      const okRes = await fetch(`${base}/api/v1/status`, { headers: { Authorization: `Bearer ${secret}` } });
      assert.equal(okRes.status, 200);
      const st = await okRes.json();
      assert.equal(st.status, "ok");
      assert.equal(st.startup_cleanup_verified, true);
      assert.equal(st.cleanup_failed, false);
      assert.equal(st.accepting_jobs, true);
      assert.equal(st.active_jobs, 0);
      assert.equal(st.cleanup_pending, false);
      assert.equal(st.jobs_started, 0);
      assert.equal(typeof st.runner_instance_id, "string");
      console.log("PASS: backend -> runner /health (200), unauth/bad-auth (401), valid auth (200) & lifecycle fields");
    })().catch((e) => { console.error(e); process.exit(1); });
  '
  # 2. Negative checks: bind specificity, network isolation, no published runner port, external/NSG closed
  ss -tlnp | grep ':8080'
  sudo docker network inspect onlinejudge-runner-net --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{println}}{{end}}'
  sudo docker run --rm --network onlinejudge_proxy-net alpine/curl:8.11.1 -sS --max-time 3 http://172.30.241.1:8080/health && { echo "FAIL: proxy-net reached runner" >&2; exit 1; } || echo "PASS: proxy-net blocked from runner 8080"
  ```

### Atomic Installation & Coordinated Rollback
- Stop `backend` and `onlinejudge-runner.service` first (`install-runner.sh` refuses activation if either is active):
  ```bash
  sudo bash /opt/onlinejudge/deploy/scripts/install-runner.sh \
    --image "$RUNNER_IMAGE" \
    --backend-image "$BACKEND_IMAGE" \
    --unit-src /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
  ```
- Coordinated rollback (restores prior runner release, unit/config/backend image/Compose — without altering `/opt/onlinejudge/env/*.prod.env` secrets or restoring the broken Docker cgroup remount architecture):
  ```bash
  sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml stop backend
  sudo systemctl stop onlinejudge-runner.service
  sudo bash /opt/onlinejudge/deploy/scripts/install-runner.sh --rollback --unit-src /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
  # Verify /opt/onlinejudge/env/{runner,backend,compose}.prod.env and docker-compose.prod.yml match the target revision before starting services
  ```

### Persistent Cleanup-Failure State & 8-Step Operator Recovery
Unresolved cleanup failures during startup, execution, or graceful shutdown are persisted atomically to `/opt/onlinejudge/state/cleanup-failure.json` (`0600 oj-runner:oj-runner`, containing no source code, hidden tests, or credentials). Ordinary `systemctl restart` or release swaps **do not** clear this file and keep admission blocked (`cleanup_failed: true`). (Abrupt `SIGKILL` or power loss can bypass shutdown persistence; startup verification still inspects live leftover cgroups and workspaces.)

Required 8-step recovery procedure:
1. Stop backend (`sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml stop backend`).
2. Stop runner (`sudo systemctl stop onlinejudge-runner.service`).
3. Inspect for residual sandbox processes (`ps -ef | grep -E 'nsjail|65534'`).
4. Inspect and clean delegated job cgroups (`ls -la /sys/fs/cgroup/system.slice/onlinejudge-runner.service/oj-jobs`).
5. Inspect and clean leftover workspaces (`ls -la /opt/onlinejudge/jobs`).
6. Inspect `/opt/onlinejudge/state/cleanup-failure.json` and confirm the underlying failure is resolved.
7. Explicitly acknowledge clean host recovery (refuses if any `job-*` cgroup or workspace remains):
   ```bash
   sudo -u oj-runner env RUNNER_STATE_DIR=/opt/onlinejudge/state JOBS_DIR=/opt/onlinejudge/jobs \
     CGROUP_PROFILE=ec2 EC2_CGROUP_SERVICE_PATH=/system.slice/onlinejudge-runner.service \
     node /opt/onlinejudge/current/runner/src/cleanupState.js --acknowledge-recovery --confirm-clean-host
   ```
8. Start runner first, verify authenticated health (`node /opt/onlinejudge/current/runner/src/healthcheck.js`), then start `backend` (`docker-compose.verify.yml`).
