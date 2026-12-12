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
   docker compose --env-file deploy/compose.prod.env -f docker-compose.prod.yml pull backend runner
   ```
   *(Or pull explicitly via `docker pull "$BACKEND_IMAGE"` and `docker pull "$RUNNER_IMAGE"`.)*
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
5. Proceed to **Section 5 (Phase 11.1 Private Azure Verification)** and **Section 6 (Benchmarking Plan)**. **Azure VM runtime verification remains mandatory regardless of GitHub Actions results.**
