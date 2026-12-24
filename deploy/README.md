# Production Deployment & Operations Guide (`v1.0`)

This guide documents the **Online Judge** production stack (`caddy` container + `backend` container + host-native `onlinejudge-runner.service` + host-native `onlinejudge-broker.service`, coordinated via `onlinejudge-stack.target`) on the provisioned Azure VM (`online-judge-server`, Ubuntu 24.04 LTS x86_64, ~836 MiB usable RAM, 2 GiB swap, host swappiness 10) alongside Vercel (frontend), MongoDB Atlas, and Google Gemini API.

> [!NOTE]
> **Document Structure (Current Lifecycle vs. Historical Migration)**
> - **Current Production Operations:** See **Phase 11.1.7D.2** (separated broker architecture), **Phase 12.2** (`onlinejudge-stack.target` coordinated startup/shutdown), **Phase 12.3** (`deploy-release.sh` transactional deployment/rollback), and **Phase 12.4** (formal release records & CI metadata).
> - **Historical Setup & Pre-12.2 References:** Sections 1, 4, 5, 6, and 8 below retain the original Phase 11.1 provisioning, security benchmarking, and pre-broker/pre-target migration procedures for audit traceability. Where those earlier sections mention `caddy` `unless-stopped` or direct single-service `onlinejudge-runner.service` startup, the **Phase 12.2 / 12.3** lifecycle supersedes them.

---

## 1. Architecture, Proxy Trust & Runner Privileges

> [!NOTE]
> The diagram and privilege summary below reflect the pre-broker Phase 11.1 layout. Production now uses the separated broker architecture (**Phase 11.1.7D.2**: `onlinejudge-runner.service` runs unprivileged with zero capabilities and communicates over `/run/onlinejudge-broker/broker.sock` to `onlinejudge-broker.service`) coordinated by `onlinejudge-stack.target` (**Phase 12.2**).

```text
Frontend (Vercel Hobby)
    |
Caddy 2 container (proxy-net 172.30.240.10, ports 80/443)
    |
Express Backend container (proxy-net + onlinejudge-runner-net 172.30.241.2:5000)
    |
Dedicated Docker bridge (onlinejudge-runner-net, 172.30.241.0/29)
    |
Host-native systemd runner (onlinejudge-runner.service, 172.30.241.1:8080, User=oj-runner)
    |
nsjail execution sandboxes (UID/GID 65534, --disable_proc, per-job cgroups v2, Kafel seccomp)
```

| Component | Deployment Form | Exposed Public Ports | Internal Network & Trust |
|---|---|---|---|
| **Frontend (React + Vite)** | Vercel Hobby | HTTPS (Vercel edge) | Talks to `https://<API_DOMAIN>` (`VITE_API_URL`) |
| **Caddy 2 (`caddy`)** | Docker container (`docker-compose.prod.yml`) | `80/tcp`, `443/tcp` | Fixed IP `CADDY_PROXY_IP` (`172.30.240.10`) on `proxy-net` -> `backend:5000` |
| **Express API (`backend`)** | Docker container (`docker-compose.prod.yml`) | None | `proxy-net`, `onlinejudge-runner-net` (`172.30.241.2`); trusts **only** `TRUSTED_PROXY_IPS` (`172.30.240.10`) |
| **Secure Runner (`onlinejudge-runner.service`)** | Host-native `systemd` service (extracted from `RUNNER_IMAGE`) | None | Binds **only** `172.30.241.1:8080` (`onlinejudge-runner-net` bridge gateway); `CGROUP_PROFILE=ec2` |

> [!NOTE]
> **Obsolete Containerized Production Runner Architecture (Replaced in Phase 11.1.4C)**
> Earlier drafts ran `runner` inside Docker Compose using `CGROUP_PROFILE=local`, `runner-internal`, and `mount -o remount,rw /sys/fs/cgroup`. Both GitHub-hosted Linux and Azure Docker block that remount (`mount: /sys/fs/cgroup: cannot remount cgroup read-write, is write-protected.`). Production now runs `runner` host-natively via `onlinejudge-runner.service` (`CGROUP_PROFILE=ec2`), while `docker-compose.yml` preserves `CGROUP_PROFILE=local` strictly for local development and `RUNNER_IMAGE` serves as a versioned **distribution artifact** extracted by `deploy/scripts/install-runner.sh` (never started as a production Compose service).

### Peer-Specific Proxy Trust & Subnet Collision Check
- `backend` attaches to both `proxy-net` (`PROXY_NET_SUBNET=172.30.240.0/28`) and `onlinejudge-runner-net` (`172.30.241.0/29`), so `trust proxy = 1` would allow unintended peers to spoof `X-Forwarded-For`. `TRUSTED_PROXY_IPS=172.30.240.10` restricts trusted proxy headers exclusively to `caddy`.
- Confirm neither `172.30.240.0/28` nor `172.30.241.0/29` collides with Azure VNet routes or existing Docker bridges:
  ```bash
  ip route
  docker network ls
  ```

### Runner Privileges & Security Boundaries (Private Verification vs. Public Gate)
- **Systemd service identity**: `onlinejudge-runner.service` executes as unprivileged account `oj-runner:oj-runner` (never `root`, never in the `docker` group) with `Delegate=cpu memory pids`, `NoNewPrivileges=yes`, and restricted `CapabilityBoundingSet` / `AmbientCapabilities` (`CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL`) to support `nsjail` namespaces, UID/GID `65534` mapping, read-only rootfs/toolchain mounts, and job cgroup cleanup.
- **Public blocker**: Retaining ambient `CAP_SYS_ADMIN` in an HTTP-facing Node.js process is approved **only** for private Azure verification with trusted inputs; full privilege separation is mandatory before public deployment (see Section 8).

---

## 2. Runner Health Semantics

| State | Mechanism | Meaning |
|---|---|---|
| **1. Process Liveness** | `GET http://172.30.241.1:8080/health` | Unauthenticated HTTP `200`; indicates Express process is up, not sandbox readiness. |
| **2. Operational Health** | `node /opt/onlinejudge/current/runner/src/healthcheck.js` -> `GET /api/v1/status` | Authenticated (reads `RUNNER_API_SECRET` from env, bound to `RUNNER_HOST=172.30.241.1`); passes iff `status === 'ok'`, `startup_cleanup_verified === true`, `cleanup_failed === false`, and valid schema. |
| **3. Fresh Coordinated Startup** | Backend `verifyStartupRunnerState()` | Stricter check on backend boot requiring `jobs_started === 0` alongside operational health. |
| **4. Temporary Execution Capacity** | `active_jobs > 0` / `accepting_jobs === false` / `cleanup_pending === true` | Runner stays operationally healthy during legitimate running jobs or brief cleanup. |
| **5. Latched Cleanup Failure** | `cleanup_failed === true` / persistent `/opt/onlinejudge/state/cleanup-failure.json` | Health check fails, admission remains latched closed across restarts, and `backend` latches `RUNNER_INTERVENTION_REQUIRED` until explicit 8-step operator recovery. |

---

## 3. Azure VM Prerequisites, Env Setup & Caddy Setup

Verify unified cgroups v2 on Ubuntu 24.04:
```bash
stat -fc %T /sys/fs/cgroup            # Expected: cgroup2fs
cat /sys/fs/cgroup/cgroup.controllers # Expected to include: cpu memory pids
```

Production environment files live strictly in `/opt/onlinejudge/env/` (`0700 root:root`, files `0600 root:root`; never commit secrets and never overwrite existing production files with examples during updates):
- `/opt/onlinejudge/env/compose.prod.env` (contains `BACKEND_ENV_FILE=/opt/onlinejudge/env/backend.prod.env`, `RUNNER_BASE_URL=http://172.30.241.1:8080`, `RUNNER_DOCKER_NETWORK=onlinejudge-runner-net`, `RUNNER_BRIDGE_SUBNET=172.30.241.0/29`, `RUNNER_BRIDGE_GATEWAY=172.30.241.1`, `BACKEND_RUNNER_IP=172.30.241.2`).
- `/opt/onlinejudge/env/backend.prod.env` (`FORMAT_ENABLE_NATIVE=false`, `FORMAT_ENABLE_PYTHON=false`, `RUNNER_BASE_URL=http://172.30.241.1:8080`, `TRUSTED_PROXY_IPS=172.30.240.10`, plus `MONGO_URI`, `JWT_SECRET`, `GEMINI_API_KEY`, matching `RUNNER_API_SECRET`).
- `/opt/onlinejudge/env/runner.prod.env` (`CGROUP_PROFILE=ec2`, `RUNNER_HOST=172.30.241.1`, `EC2_CGROUP_SERVICE_PATH=/system.slice/onlinejudge-runner.service`, `ONLINEJUDGE_BASE_DIR=/opt/onlinejudge/current`, `NSJAIL_BIN=/opt/onlinejudge/current/bin/nsjail`, `JOBS_DIR=/opt/onlinejudge/jobs`, `RUNNER_STATE_DIR=/opt/onlinejudge/state`, `RUNNER_SHUTDOWN_GRACE_MS=15000`, matching `RUNNER_API_SECRET`; never place `MONGO_URI`, `JWT_SECRET`, or `GEMINI_API_KEY` here).
- **Firewall**: Keep Azure NSG and UFW closed for `80`, `443`, `5000`, `8080`, `2019` during private verification; UFW should permit `tcp` port `8080` **only** from `172.30.241.2` on the `onlinejudge-runner-net` bridge interface (`br-<id>`). Only after public deployment approval may `80` and `443` open for Caddy (`5000` and `8080` stay permanently private).

---

## 4. Restart Policies, Bounded Shutdown & Coordinated Operator Recovery *(Pre-12.2 Baseline; Superseded by Phase 12.2)*

- **Current Phase 12.2 restart policies**: Both `caddy` and `backend` in `docker-compose.prod.yml` use `restart: "no"`, `onlinejudge-runner.service` and `onlinejudge-broker.service` use `Restart=no`, and `onlinejudge-stack.target` is the sole unit enabled for boot. *(Historically, `caddy` used `restart: unless-stopped` prior to Phase 12.2.)*
- **Bounded runner shutdown**: `runner/server.js` enforces bounded graceful shutdown (`RUNNER_SHUTDOWN_GRACE_MS=15000` < systemd `TimeoutStopSec=30s`), rejects new requests with `503` during drain, and delegates active job termination/cleanup to `oj-broker` (`session.json` / `cleanup-failure.json`).
- **Why independent backend restarts are unsafe**: On boot, `backend` (`executionAdmission.js`) calls `verifyStartupRunnerState()` and requires `jobs_started === 0`, `active_jobs === 0`, `cleanup_pending === false`, and `cleanup_failed === false`. Restarting `backend` independently against a previously used runner (`jobs_started > 0`) or uncertain runner latches `RUNNER_INTERVENTION_REQUIRED` and refuses execution until a coordinated clean stack restart (`systemctl restart onlinejudge-stack.target` after clean-state verification).
- **Fail-closed dirty broker state**: Never delete `/opt/onlinejudge/state/cleanup-failure.json`, `/opt/onlinejudge/state/session.json` (`OPEN`), or leftover job directories/cgroups to force startup. `onlinejudge-preflight.service` (`oj-broker --verify-clean-state`) fails closed until an operator inspects and resolves the underlying cause.

---

## 5. Historical Private Azure Verification (Phase 11.1 Reference)

Use [`deploy/docker-compose.verify.yml`](../deploy/docker-compose.verify.yml) **only** for private Phase 11.1 verification (never in public deployment). Caddy does **not** start during initial private verification.

```bash
# 1. Start the host-native runner first and verify operational health (loads secret via protected systemd EnvironmentFile; never expand secrets into CLI arguments)
sudo systemctl start onlinejudge-runner.service
sudo systemd-run --wait --pipe --collect \
  -p User=oj-runner -p Group=oj-runner \
  -p EnvironmentFile=/opt/onlinejudge/env/runner.prod.env \
  -p Environment="PORT=8080" \
  -p Environment="RUNNER_HOST=172.30.241.1" \
  -p Environment="RUNNER_HEALTHCHECK_HOST=172.30.241.1" \
  /usr/bin/node /opt/onlinejudge/current/runner/src/healthcheck.js

# 2. Start ONLY backend bound solely to 127.0.0.1:5000
sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env \
  -f /opt/onlinejudge/docker-compose.prod.yml \
  -f /opt/onlinejudge/deploy/docker-compose.verify.yml \
  up -d --no-deps backend
```

From the developer workstation, create an SSH tunnel without opening Azure NSG ports `80`, `443`, `5000`, or `8080`:
```bash
ssh -N -L 5000:127.0.0.1:5000 azureuser@<azure-host>
```
- Because `TRUSTED_PROXY_IPS` remains Caddy's private IP (`172.30.240.10`), requests over the SSH tunnel arrive from the Docker gateway (untrusted) and cannot spoof `X-Forwarded-For`.
- **Browser / CORS note**: Production `FRONTEND_URL` validation enforces `https://` origins. Do **not** weaken `env.js` or `FRONTEND_URL` to `http://localhost` for private testing; use `curl`/scripts over the SSH tunnel until Caddy HTTPS staging.

---

## 6. Phase 11.1 Concrete Resource Benchmarking Plan

Execute this read-only monitoring & workload sequence on `online-judge-server` while running `onlinejudge-runner.service` + `backend` (and then `caddy` during final proxy staging):

### Live Monitoring Terminals
```bash
# Terminal 1: Host memory, swap & CPU pressure (1s interval)
vmstat 1

# Terminal 2: Host RAM + backend/caddy container stats + runner daemon RSS
watch -n 2 'free -h && echo "---" && sudo docker stats --no-stream && echo "---" && ps -o pid,rss,vsz,comm -u oj-runner'
```

### Step-by-Step Benchmark Sequence
1. **Baseline host idle memory** (before starting services): `free -h`, `df -h`, `sudo docker system df`.
2. **Runner + Backend idle baseline** (after starting `onlinejudge-runner.service` + `backend` via `docker-compose.verify.yml`).
3. **Caddy idle baseline** (when staging proxy): capture `docker stats --no-stream`.
4. **Workload probes**:
   - **JavaScript Prettier formatting** (100 KB input -> measures backend worker `64m` heap overhead).
   - **All 5 languages** (`c`, `cpp`, `python`, `javascript`, `java` compile `javac` + `java` up to 512 MiB sandbox limit).
   - **Multi-test-case evaluation** (20–50 cases under `RUNNER_MAX_EVAL_TIMEOUT_MS=180000`), **max payload (~256 KiB src/stdin, ~4 MiB eval)**, **queue saturation (5 concurrent requests)**, and **20 sequential runs** (confirming stable RSS and zero workspace/cgroup leaks).

### Read-Only Kernel, Cgroup & Disk Inspection
```bash
sudo dmesg -T | grep -iE 'oom|killed process' || sudo journalctl -k --no-pager | grep -iE 'oom|killed process'
ls -la /opt/onlinejudge/jobs /sys/fs/cgroup/system.slice/onlinejudge-runner.service/oj-jobs 2>/dev/null
cat /sys/fs/cgroup/system.slice/onlinejudge-runner.service/memory.peak /sys/fs/cgroup/system.slice/onlinejudge-runner.service/memory.events 2>/dev/null
cat /sys/fs/cgroup/system.slice/onlinejudge-runner.service/cpu.stat 2>/dev/null
df -h
```

### Mandatory Phase 11.1 Pass Criteria (Before Public Deployment)
- Zero host, service, or container OOM kills (except intentional sandbox OOM tests where only the sandboxed child reports `oom_kill` in its job cgroup and is cleanly reaped).
- Zero unexpected `backend` container or `onlinejudge-runner.service` exits.
- Zero orphaned workspaces (`/opt/onlinejudge/jobs`), zero orphaned cgroups (`.../oj-jobs`), and zero residual `nsjail` processes.
- Stable memory headroom across repeated runs yielding measured container `mem_limit`/`cpus` and systemd `MemoryMax`/`CPUQuota` limits.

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

### Pulling & Verifying Pinned Images on the Azure VM
1. Populate `/opt/onlinejudge/env/compose.prod.env` on the Azure VM (never commit this file or copy local `.env` files) using the exact `@sha256:` references from the workflow summary:
   ```text
   BACKEND_IMAGE=ghcr.io/<owner>/<repository>-backend@sha256:<backend-digest>
   RUNNER_IMAGE=ghcr.io/<owner>/<repository>-runner@sha256:<runner-digest>
   ```
2. Pull the digest-pinned `backend` image for Compose and pull the `RUNNER_IMAGE` **distribution artifact** solely so `deploy/scripts/install-runner.sh` can extract its host-native runner files (do **not** start `RUNNER_IMAGE` as a container):
   ```bash
   sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml pull backend
   RUNNER_IMAGE="$(sudo awk -F= '/^RUNNER_IMAGE=/{print substr($0, index($0,$2))}' /opt/onlinejudge/env/compose.prod.env)"
   BACKEND_IMAGE="$(sudo awk -F= '/^BACKEND_IMAGE=/{print substr($0, index($0,$2))}' /opt/onlinejudge/env/compose.prod.env)"
   sudo docker pull --platform=linux/amd64 "$RUNNER_IMAGE"
   ```
3. Confirm both pulled images target `linux/amd64` and inspect `.RepoDigests`:
   ```bash
   sudo docker image inspect "$BACKEND_IMAGE" --format '{{.Os}}/{{.Architecture}} {{json .RepoDigests}}'
   sudo docker image inspect "$RUNNER_IMAGE" --format '{{.Os}}/{{.Architecture}} {{json .RepoDigests}}'
   ```
4. Proceed to **Section 8 (Host-Native Production Runner)** and then **Sections 5 & 6**. **Azure VM runtime verification remains mandatory regardless of GitHub Actions results.**

---

## 8. Host-Native Production Runner (Phase 11.1.4C & 11.1.4D.11D)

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
- **Production Compose** (`docker-compose.prod.yml`) runs only `backend` and `caddy`; `runner` is installed atomically from the pinned `RUNNER_IMAGE` **distribution artifact** on the Azure host (never started as a container).

### Verified Host-Native Compatibility Corrections (Phase 11.1.4D.11D)
1. **Disable nsjail procfs mount (`--disable_proc`)**: `runner/src/sandboxRunner.js` (`buildNsjailArgs()`) passes `--disable_proc` for every compilation and execution invocation across all five languages. Systemd kernel protection settings mask portions of host `/proc`, causing `mount('/proc', ...) failed: Operation not permitted` inside user namespaces; `--disable_proc` resolves this without relaxing systemd protections or disabling user/PID/net/mount/IPC/UTS/cgroup namespaces.
2. **Java dynamic library search path (`LD_LIBRARY_PATH=/opt/toolchain/lib`)**: When procfs is disabled, OpenJDK binaries (`javac`/`java`) fail dynamic library resolution (`exit 127`). `buildNsjailArgs()` injects `--env LD_LIBRARY_PATH=/opt/toolchain/lib` strictly for `language === 'java'` (compile and execute), never globally on the daemon or other languages, and rejects loader overrides (`LD_PRELOAD`, `LD_AUDIT`, `LD_LIBRARY_PATH`) via `extraEnv` or HTTP requests.
3. **Traversable job directory permissions (`JOB_DIR = 0o711`)**: `runner/src/workspace.js` sets `PERMISSIONS.JOB_DIR` to `0o711` (`JOBS_DIR` `0o711`, `SRC_DIR` `0o755`, `SRC_FILE` `0o644`, `BUILD_DIR` `0o733`, `META_DIR` `0o700` unmounted) with exclusive non-recursive `mkdir`, symlink rejection, and runner ownership preservation. This allows mapped sandbox UID/GID `65534` processes to traverse `oj-runner`-owned job directories during nsjail bind-mount initialization. **Security note**: mode `0711` permits traversal only and does not independently guarantee cross-job confidentiality; cross-job isolation must continue to rely on restricted mount namespaces, non-enumerable paths, and mandatory live confidentiality verification.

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
- **Mandatory public deployment blockers (must all pass before Phase 11.1.10 public approval)**:
  1. **Privilege separation**: Ambient `CAP_SYS_ADMIN` (plus `SETUID`/`SETGID`/`SYS_CHROOT`/`CHOWN`/`FOWNER`/`KILL`) in an HTTP-facing Node.js daemon is conditionally acceptable **only for private Azure verification with trusted inputs**. Because Node.js holds `CAP_SYS_ADMIN`, `ProtectSystem=strict`, `ProtectHome=yes`, and `InaccessiblePaths=` are defense-in-depth only and do not isolate a compromised root-capable runtime; Phase 11.1.7 must evaluate and implement privilege separation or a narrowly scoped execution broker.
  2. **Crash-resistant persistent dirty-state tracking**: `/opt/onlinejudge/state/cleanup-failure.json` is written on handled startup, execution, and graceful `SIGTERM` failures, and may not be written on abrupt `SIGKILL`, OOM kill, or storage failure (requiring manual host inspection after abnormal termination during private verification). Phase 11.1.7 must evaluate a persistent dirty-state marker established *before* execution admission.
  3. **Comprehensive live sandbox isolation & resource enforcement tests**: Full `seccomp-smoke-test.sh`, `rootfs-smoke-test.sh`, `sandbox-smoke-test.sh`, `resource-limits-smoke-test.sh`, `execution-engine-smoke-test.sh`, and `api-smoke-test.sh` verification on Azure (testing blocked syscalls, OOM kills, swap=0, PID caps, CPU quotas, timeouts, and read-only enforcement).
  4. **Cross-job confidentiality verification**: Live verification that `0o711` job directories + mount namespaces prevent cross-job or `meta/` reads/writes from inside sandboxes.
  5. **Combined stack resource benchmarking**: Measured peak RAM, swap, and CPU telemetry across concurrent `caddy`, `backend`, `onlinejudge-runner.service`, and heavy C++/Java workloads on the 836 MiB Azure VM.
  6. **Measured outer service resource limits**: Verified container-level `mem_limit`/`cpus` (`docker-compose.prod.yml`) and systemd `MemoryMax`/`CPUQuota` (`onlinejudge-runner.service`).
  7. **Network isolation & firewall verification**: Verified loopback/bridge binding (`172.30.241.1:8080`), `onlinejudge-runner-net` peer isolation, UFW `INPUT` filtering, and closed Azure NSG ports `5000`/`8080`.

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
  --disable_proc \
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
   ssh <azure-user>@<azure-host> 'mkdir -p ~/oj-stage/deploy/scripts ~/oj-stage/deploy/systemd ~/oj-stage/deploy/tests'
   scp docker-compose.prod.yml <azure-user>@<azure-host>:~/oj-stage/docker-compose.prod.yml
   scp deploy/docker-compose.verify.yml deploy/Caddyfile deploy/README.md \
     <azure-user>@<azure-host>:~/oj-stage/deploy/
   scp deploy/scripts/install-runner.sh deploy/scripts/run-host-native-compat.sh \
     <azure-user>@<azure-host>:~/oj-stage/deploy/scripts/
   scp deploy/systemd/onlinejudge-runner.service \
     <azure-user>@<azure-host>:~/oj-stage/deploy/systemd/onlinejudge-runner.service
   scp runner/tests/host-native-compat.js \
     <azure-user>@<azure-host>:~/oj-stage/deploy/tests/host-native-compat.js
   ```
2. **Protect hierarchy & install staged files as `root` on Azure**:
   ```bash
   sudo chown root:root /opt/onlinejudge
   sudo chmod 0755 /opt/onlinejudge
   sudo install -d -o root -g root -m 0755 /opt/onlinejudge/releases /opt/onlinejudge/deploy /opt/onlinejudge/deploy/scripts /opt/onlinejudge/deploy/systemd /opt/onlinejudge/deploy/tests
   sudo install -d -o root -g root -m 0700 /opt/onlinejudge/env
   sudo install -d -o oj-runner -g oj-runner -m 0711 /opt/onlinejudge/jobs
   sudo install -d -o oj-runner -g oj-runner -m 0700 /opt/onlinejudge/state

   sudo install -o root -g root -m 0644 ~/oj-stage/docker-compose.prod.yml /opt/onlinejudge/docker-compose.prod.yml
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/docker-compose.verify.yml /opt/onlinejudge/deploy/docker-compose.verify.yml
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/Caddyfile /opt/onlinejudge/deploy/Caddyfile
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/README.md /opt/onlinejudge/deploy/README.md
   sudo install -o root -g root -m 0750 ~/oj-stage/deploy/scripts/install-runner.sh /opt/onlinejudge/deploy/scripts/install-runner.sh
   sudo install -o root -g root -m 0750 ~/oj-stage/deploy/scripts/run-host-native-compat.sh /opt/onlinejudge/deploy/scripts/run-host-native-compat.sh
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/systemd/onlinejudge-runner.service /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
   sudo install -o root -g root -m 0644 ~/oj-stage/deploy/tests/host-native-compat.js /opt/onlinejudge/deploy/tests/host-native-compat.js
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
- `onlinejudge-runner.service` enforces `ExecStartPre=/usr/bin/node /opt/onlinejudge/current/runner/server.js --preflight` (`After=docker.service` alone is insufficient). Because an empty Docker bridge (`onlinejudge-runner-net`) can be administratively `UP` (`NO-CARRIER`) while operationally `down`, `os.networkInterfaces()` may omit `172.30.241.1`; the preflight therefore uses interface enumeration strictly as diagnostic metadata and verifies bind availability using an actual temporary TCP bind (`{ host: '172.30.241.1', port: 0, exclusive: true }`) followed by clean socket closure. This allows `onlinejudge-runner.service` to start cleanly before `backend` without any bridge activation container, while keeping the live HTTP listener strictly restricted to `172.30.241.1:8080`. Live Azure startup verification remains mandatory.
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
      assert.equal(st.resource_profile, "azure-small");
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
- Stop `backend` and `onlinejudge-runner.service` first (`install-runner.sh` refuses activation if either is active). Always pass `--image`, `--backend-image`, and `--source-revision` (note: the prior deployed release recorded `EXPECTED_BACKEND_IMAGE=unspecified` because `--backend-image` was omitted at that time; do not manually edit existing immutable release metadata):
  ```bash
  sudo bash /opt/onlinejudge/deploy/scripts/install-runner.sh \
    --image "$RUNNER_IMAGE" \
    --backend-image "$BACKEND_IMAGE" \
    --source-revision "$SOURCE_REVISION" \
    --unit-src /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
  ```
- Coordinated rollback (restores prior runner release, unit/config/backend image/Compose — without altering `/opt/onlinejudge/env/*.prod.env` secrets or restoring the broken Docker cgroup remount architecture):
  ```bash
  sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml stop backend
  sudo systemctl stop onlinejudge-runner.service
  sudo bash /opt/onlinejudge/deploy/scripts/install-runner.sh --rollback --unit-src /opt/onlinejudge/deploy/systemd/onlinejudge-runner.service
  # Verify /opt/onlinejudge/env/{runner,backend,compose}.prod.env and docker-compose.prod.yml match the target revision before starting services
  ```

### Azure Small-VM Resource Profile (`RUNNER_RESOURCE_PROFILE=azure-small`)
| Layer | `standard` (default) | `azure-small` (Azure 836 MiB VM) |
|---|---|---|
| **Backend (`services.backend`)** | No outer Compose cap | `mem_limit: 224m`, `memswap_limit: 224m`, `cpus: 0.75`, `pids_limit: 64`, `NODE_OPTIONS=--max-old-space-size=112` |
| **Runner (`onlinejudge-runner.service`)** | Uncapped systemd service | `MemoryHigh=384M` (`402653184`), `MemoryMax=448M` (`469762048`), `MemorySwapMax=0`, `CPUQuota=125%`, `CPUQuotaPeriodSec=100ms`, `TasksMax=128`, `OOMPolicy=continue` |
| **Aggregate `oj-jobs` Cgroup** | No `azure-small` cap | `memory.max=335544320` (320 MiB), `memory.swap.max=0`, `pids.max=64` |
| **Concurrency (`RUNNER_MAX_CONCURRENT_JOBS`)** | Default `2` | Strictly `1` (startup fails on missing/malformed/`!= 1`) |
| **C / C++ Execution** | `134217728` (128 MiB), `pidsMax=1` | `134217728` (128 MiB), `pidsMax=1` |
| **Python Execution** | `268435456` (256 MiB), `pidsMax=5` | `268435456` (256 MiB), `pidsMax=5` |
| **JavaScript Execution** | `268435456` (256 MiB), `pidsMax=30` | `268435456` (256 MiB), `pidsMax=30` |
| **Java Execution** | `536870912` (512 MiB), `pidsMax=30` | `301989888` (288 MiB), `pidsMax=30`; JVM `-Xmx192m -Xms32m -XX:ActiveProcessorCount=1` |
| **Compilation (C/C++/Java)** | `536870912` (512 MiB), `pidsMax=32` | `301989888` (288 MiB), `pidsMax=32`; `javac` `-J-Xmx192m -J-Xms32m -J-XX:ActiveProcessorCount=1` |

- **Template scope**: The checked-in [docker-compose.prod.yml](../docker-compose.prod.yml) and [onlinejudge-runner.service](systemd/onlinejudge-runner.service) templates are specifically sized and configured for `azure-small`. Selecting `RUNNER_RESOURCE_PROFILE=standard` in an environment file does **not** convert these templates into a standard-sized deployment (and startup fails closed if `standard` is combined with smaller systemd limits).
- **Effective memory limit**: Each run/submission uses `min(problem.memory_limit_kb * 1024, selected profile/language ceiling)` (stored MongoDB problem records remain unchanged).
- **Startup ordering & rejections**: Startup validates the delegated `ec2` service hierarchy, service-parent limits, and `oj-daemon` evacuation; cleans residual job cgroups and workspaces first; confirms `oj-jobs` is empty and process-free; **then** initializes and reads back `azure-small` aggregate limits (`320 MiB` / `swap=0` / `pids=64`); and verifies clean `memory.events.local` telemetry across service, `oj-jobs`, and `oj-daemon` before marking startup verified. Startup rejects unknown/empty/`null` `RUNNER_RESOURCE_PROFILE`, `CGROUP_PROFILE=local` under `azure-small`, invalid or `!= 1` `RUNNER_MAX_CONCURRENT_JOBS`, `EnvironmentFile` `standard` overrides under smaller systemd `memory.max`, or missing/mismatched limits.
- **Strict parent telemetry & OOM separation**: Sandbox-local `memory.events` (`oom`/`oom_kill`) returns `MemoryLimitExceeded` without degrading the runner. Under `azure-small`, `memory.events.local` is mandatory in the service, `oj-jobs`, and `oj-daemon` cgroups both before and after every compile/execute phase: missing, unreadable, malformed, or nonzero parent-local OOM counters (`oom > 0` even with `oom_kill=0`) fail closed as `InternalError` (`CGROUP_PARENT_TELEMETRY_*`, `AGGREGATE_CGROUP_OOM`, or `DAEMON_CGROUP_OOM`), halt remaining phases, return HTTP `500`, latch admission unavailable (`503` thereafter), and never persist as contestant verdicts.
- **Operator limit & profile readback commands**:
  ```bash
  # Systemd service & aggregate oj-jobs cgroup limits
  systemctl show onlinejudge-runner.service -p MemoryHigh -p MemoryMax -p MemorySwapMax -p CPUQuotaPerSecUSec -p TasksMax -p OOMPolicy
  CG_SVC="/sys/fs/cgroup/system.slice/onlinejudge-runner.service"
  grep -H . "$CG_SVC"/{memory.max,memory.high,memory.swap.max,pids.max,cpu.max}
  grep -H . "$CG_SVC/oj-jobs"/{memory.max,memory.swap.max,pids.max}

  # Backend container limits & effective runner status resource_profile
  sudo docker inspect "$(sudo docker compose --env-file /opt/onlinejudge/env/compose.prod.env -f /opt/onlinejudge/docker-compose.prod.yml ps -q backend)" \
    --format 'mem={{.HostConfig.Memory}} swap={{.HostConfig.MemorySwap}} nanoCpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}}'
  ```
- **Caveats**: `164 MiB` (`836 - (224 + 448)`) is nominal headroom rather than reserved kernel RAM; the `320 MiB` `oj-jobs` cap is nested inside the `448 MiB` runner cap; CPU quotas (`0.75` + `125%`) do not reserve OS CPU time; baseline benchmarks exclude Caddy; and resource budgeting does not substitute for sandbox security approval.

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

### Reusable Host-Native Compatibility Integration Test
Run the 9-program compatibility suite (`runner/tests/host-native-compat.js`) through `deploy/scripts/run-host-native-compat.sh` under a unique, bounded `systemd-run` transient service (`User=oj-runner`, `Delegate=cpu memory pids`, `RuntimeMaxSec=240s`, `TimeoutStopSec=30s`, `KillMode=mixed`, production capabilities, and systemd hardening):
```bash
sudo bash /opt/onlinejudge/deploy/scripts/run-host-native-compat.sh
```
- **Preconditions & locking**: Starting or restarting `onlinejudge-runner.service` is **prohibited** while this diagnostic runs. The launcher rejects any `active`, `activating`, `reloading`, `deactivating`, or unresolved `failed` state on `onlinejudge-runner.service`, acquires a non-blocking exclusive `/run/lock/onlinejudge-host-compat.lock` held until post-execution cleanup verification completes, and refuses to run if conflicting diagnostic units, residual `jobs/` entries, residual `oj-jobs` cgroups, unresolved `/opt/onlinejudge/state/cleanup-failure.json`, or non-root-owned/runner-writable paths exist.
- **Coverage**: Uses the actual `executeJob()` pipeline across all five languages (`c-stdin`, `cpp-stdin`, `python-stdin`, `javascript-stdin`, `java-stdin`, `c-memory`, `python-stdlib-tmp`, `java-threads`, `javascript-workers`), asserting compilation/execution success, exact stdout, zero timeouts/OOM/signals, immediate stop on cleanup failure, zero residual workspaces, and `verifyJobCgroupsRemoved()`.
- **Scope boundary**: Passing this integration test establishes **runtime compatibility only** with trusted programs under the current systemd configuration. It does **not** substitute for comprehensive live sandbox security testing (blocked syscalls, symlink/path escapes, cross-job confidentiality, resource exhaustion caps, and privilege separation).

---

## Phase 11.1.7D.2 — Separated Native Execution Broker Architecture

### Service Separation & Combined Resource Budget
- **Shared Slice (`deploy/systemd/onlinejudge.slice`)**: `/sys/fs/cgroup/onlinejudge.slice` enforces `CPUQuota=125%`, `CPUQuotaPeriodSec=100ms`, `MemoryHigh=384M`, `MemoryMax=448M`, `MemorySwapMax=0`, `TasksMax=128` across both host-native services.
- **Privileged Native Broker (`deploy/systemd/onlinejudge-broker.service`)**:
  - Account: `oj-broker:oj-broker` (`--system --no-create-home --shell /usr/sbin/nologin`).
  - `Type=notify`, `NotifyAccess=main`, `Delegate=cpu memory pids`, `OOMPolicy=continue`, `Restart=no`.
  - Retains `CAP_SYS_ADMIN CAP_SETUID CAP_SETGID CAP_SYS_CHROOT CAP_CHOWN CAP_FOWNER CAP_KILL` (pending live minimization verification; systemd hardening does not contain a compromised `CAP_SYS_ADMIN` process).
  - No TCP port; communicates strictly over `/run/onlinejudge-broker/broker.sock` (`0660 oj-broker:oj-runner`) inside `/run/onlinejudge-broker` (`0750 oj-broker:oj-runner` via `/etc/tmpfiles.d/onlinejudge-broker.conf`), authenticating peers via `SO_PEERCRED` (`oj-runner` UID).
  - Read/write access restricted to `/opt/onlinejudge/jobs`, `/opt/onlinejudge/state`, and `/run/onlinejudge-broker`. `/opt/onlinejudge/env`, Docker sockets, `/root`, and `/home` are inaccessible.
- **Unprivileged HTTP Runner (`deploy/systemd/onlinejudge-runner.service`)**:
  - Account: `oj-runner:oj-runner` (`Delegate=no`, `CapabilityBoundingSet=`, `AmbientCapabilities=`).
  - `MemoryMax=128M` (provisional until live maximum-payload Azure verification), `TasksMax=32`, `Wants=onlinejudge-broker.service`, `After=onlinejudge-broker.service network-online.target`.
  - Connects to `RUNNER_BROKER_SOCKET=/run/onlinejudge-broker/broker.sock` on `http://172.30.241.1:8080`.
  - Fails closed (`status=unavailable`, HTTP `503` on `/api/v1/run` and `/api/v1/evaluate`) when the broker is absent or degraded; never falls back to legacy execution in `NODE_ENV=production`.

### Release Directory Ownership Matrix
- `/opt/onlinejudge/releases/<release-id>/`: `0755 root:root`
- `bin/` (`oj-broker`, patched `nsjail`): `0750 root:oj-broker` (not executable by `oj-runner`)
- `runner/`, `rootfs/`, `toolchains/`: `root:root` read-only (`u=rX,g=rX,o=rX`)
- `/opt/onlinejudge/jobs`: `0711 oj-broker:oj-broker`
- `/opt/onlinejudge/state`: `0700 oj-broker:oj-broker` (initialized offline via `oj-broker --init-state`)

### Coordinated Startup & Shutdown Order
**Startup:**
1. Verify clean host and installed configuration (`manifest.json`, `initialized.json`, `session.json == CLEAN`).
2. `sudo systemctl start onlinejudge-broker.service` (systemd `READY=1` confirms IPC listener + clean startup state; execution admission readiness additionally requires `onlinejudge-runner.service` cgroup presence).
3. Verify native broker readiness.
4. `sudo systemctl start onlinejudge-runner.service`
5. Verify authenticated runner operational health (`/api/v1/status`).
6. Start backend with private verification override (`docker compose ... -f deploy/docker-compose.verify.yml up -d --no-deps backend`).
7. Verify backend-to-runner connectivity.

**Shutdown:**
1. Stop backend container (`docker compose ... stop backend`).
2. `sudo systemctl stop onlinejudge-runner.service` (drains/cancels active work, awaits broker cleanup).
3. `sudo systemctl stop onlinejudge-broker.service` (verifies zero residual workspaces/cgroups and durably publishes `CLEAN` `session.json`).
4. Verify absence of residual sandbox resources.

### Rollback, Legacy Downgrade & Manual Recovery
- **Broker -> Broker Rollback**: `sudo deploy/scripts/install-runner.sh --rollback` (refuses if services are active, `session.json` is `OPEN`, `active/` is non-empty, `cleanup-failure.json` exists, or residual jobs/cgroups/nsjail processes exist; note `session.json` with `state == "CLEAN"` is valid).
- **Broker -> Legacy Downgrade (Private Verification Only)**: `sudo deploy/scripts/install-runner.sh --downgrade-legacy` (archives clean broker state before restoring `oj-runner` ownership).
- **Manual Dirty-State Recovery**: Inspect `/opt/onlinejudge/state/cleanup-failure.json`, `/opt/onlinejudge/state/session.json`, `/opt/onlinejudge/state/active/`, `/opt/onlinejudge/jobs/`, and `/sys/fs/cgroup/onlinejudge.slice/onlinejudge-broker.service/oj-jobs/` before clearing verified dead resources; never run blind `rm -rf` on unresolved production state.

---

## Phase 11.1.7E.4 — Packaging Closure, Offline Release Verification & Systemd Exception

- **Self-Contained Toolchain & Rootfs Packaging (`runner/scripts/build-rootfs.sh`)**:
  - Resolves required C/C++ compiler/sanitizer shared libraries (`libasan.so.8`, `libatomic.so.1`, `libgomp.so.1`, `libhwasan.so.0`, `libitm.so.1`, `liblsan.so.0`, `libquadmath.so.0`, `libtsan.so.2`, `libubsan.so.1`, `libcc1.so.0`, `libmvec.so.1`, `libstdc++.so.6`), Python stdlib, and Java headless configuration/certificates against explicitly permitted package directories and materializes them inside each toolchain so zero dangling, escaping, or unexpected host-absolute symlinks exist (`audit_packaged_trees()`).
- **Mandatory Pre-Transaction Native Release Verification**:
  - `oj-broker --verify-release --release-root <dir> --release-id <id>` (or `--release-symlink <path>`) runs the exact production `StrictRootOnly` release verifier offline without initializing state, cgroups, workspaces, or IPC.
  - `deploy/scripts/install-runner.sh` invokes `--verify-release` **before** opening `state-migration.journal` (`TX_BEGIN`) or mutating host accounts/state/pointers, and again under `oj-broker` identity before activation; `--rollback` also re-verifies target releases natively.
- **Actual Production Artifact CI Verification**:
  - `.github/workflows/build-production.yml` (`build-and-verify-runner`) extracts the actual built production runner image into an isolated `root:root` layout with `0750 root:oj-broker` binary permissions and runs `oj-broker --verify-release` as `oj-broker` independently of `runner-linux-runtime`.
- **Broker-Only `RestrictSUIDSGID=no` Exception**:
  - Confirmed on Azure (`7.0.0-1020-azure` / `systemd 255.4-1ubuntu8.19`) that `RestrictSUIDSGID=yes` causes `openat2` to fail with `ENOSYS`. `RestrictSUIDSGID=no` is set **only** on `onlinejudge-broker.service` and the diagnostic broker transient unit (`NoNewPrivileges=yes` and capability bounds remain enforced); `onlinejudge-runner.service` and legacy diagnostics retain `RestrictSUIDSGID=yes`.
- **Verification vs. Runtime Security Approval**:
  - Passing offline `--verify-release` and CI image-extraction checks establishes immutable release packaging and containment integrity only; it does **not** by itself constitute live runtime sandbox security approval on the target Azure host.

---

## Phase 12.2 — Coordinated Production Startup & Shutdown (`onlinejudge-stack.target`)

Production lifecycle is coordinated declaratively via `onlinejudge-stack.target` without nested `systemctl` calls or independent container auto-restarts (`restart: "no"` on both `backend` and `caddy`).

### Systemd Units & Drop-Ins
- **`onlinejudge-stack.target`** (`WantedBy=multi-user.target`): Only unit enabled for boot. Pulls in and orders all stack services.
- **`onlinejudge-preflight.service`** (`After=docker.service network-online.target`): Validates `/opt/onlinejudge/current` via `oj-broker --verify-release`, verifies `CLEAN` broker state via `oj-broker --verify-clean-state`, rejects leftover workspaces/diagnostic units/cgroups/processes, and waits (bounded) for Docker + `onlinejudge-runner-net` (`172.30.241.1`).
- **`onlinejudge-broker.service.d/10-onlinejudge-stack.conf`** & **`onlinejudge-runner.service.d/10-onlinejudge-stack.conf`**: Add `onlinejudge-preflight.service` ordering, `PartOf=onlinejudge-stack.target`, and `BindsTo=onlinejudge-broker.service` on the runner without modifying base unit files or `install-runner.sh` hashes.
- **`onlinejudge-backend.service`** (`Type=notify`, `BindsTo=onlinejudge-runner.service`, `Restart=no`): `ExecStartPre` verifies `onlinejudge-backend-1` (`restart=no`, configured `BACKEND_IMAGE`) and gates on `GET http://172.30.241.1:8080/api/v1/status` (`jobs_started === 0`, `startup_cleanup_verified === true`, `active_jobs === 0`, `cleanup_pending === false`, `cleanup_failed === false`, `accepting_jobs === true`, `broker_connected === true`, `broker_ready === true`, `broker_state === "IDLE"`). `ExecStart` starts `onlinejudge-backend-1`, waits for container healthcheck + `GET http://127.0.0.1:5000/health` (`status === "ok"`, `database === "connected"`), notifies `READY=1`, and tracks `docker wait`.
- **`onlinejudge-caddy.service`** (`Type=notify`, `BindsTo=onlinejudge-backend.service`, `Restart=no`): Starts `onlinejudge-caddy-1` only after backend is healthy, waits for Caddy healthcheck, notifies `READY=1`, and tracks `docker wait`.

### Installation, Migration & Daily Operation
1. **Validate & install (non-disruptive)**:
   ```bash
   sudo /opt/onlinejudge/deploy/scripts/install-stack.sh --validate-only
   sudo /opt/onlinejudge/deploy/scripts/install-stack.sh
   ```
2. **One-time controlled maintenance migration from manual deployment**:
   ```bash
   # Stop running containers and native services in reverse order
   sudo docker stop -t 15 onlinejudge-caddy-1
   sudo docker stop -t 20 onlinejudge-backend-1
   sudo systemctl stop onlinejudge-runner.service onlinejudge-broker.service

   # Update existing Caddy container restart policy without recreating it (preserves TLS volumes)
   sudo docker update --restart=no onlinejudge-caddy-1

   # Ensure only onlinejudge-stack.target is enabled for boot
   sudo systemctl disable onlinejudge-broker.service onlinejudge-runner.service 2>/dev/null || true
   sudo systemctl enable onlinejudge-stack.target

   # Start coordinated stack
   sudo systemctl start onlinejudge-stack.target
   ```
3. **Manual stack control (routine production operations)**:
   ```bash
   sudo systemctl status onlinejudge-stack.target
   sudo systemctl start onlinejudge-stack.target
   sudo systemctl stop onlinejudge-stack.target
   sudo systemctl restart onlinejudge-stack.target
   ```
   > [!IMPORTANT]
   > Always operate the stack via `onlinejudge-stack.target` (never restart `onlinejudge-backend-1` or `onlinejudge-backend.service` independently against a previously used runner, as `jobs_started > 0` triggers `RUNNER_INTERVENTION_REQUIRED`). If `onlinejudge-preflight.service` fails due to dirty broker state (`session.json` not `CLEAN`, `cleanup-failure.json`, or residual workspaces/cgroups), inspect and preserve evidence rather than clearing state automatically.

### Failure & Recovery Guarantees
- **Clean reboot**: `onlinejudge-stack.target` verifies `CLEAN` state and starts services in strict order (`preflight -> broker -> runner -> backend -> caddy`).
- **Abrupt power loss / crash**: If broker state is `OPEN` or `cleanup-failure.json` / leftover workspaces / cgroups exist, `onlinejudge-preflight.service` fails closed and preserves evidence until manual operator inspection. Automatic crash recovery is **not** performed.
- **Runtime failure**: `BindsTo=` + `Restart=no` stops downstream services (`caddy -> backend`) if `broker` or `runner` exits, preventing `backend` from restarting against a used or uncertain runner (`RUNNER_INTERVENTION_REQUIRED`).

---

## Phase 12.3 — Transactional Deployment Automation & Rollback (`deploy-release.sh`)

[`deploy/scripts/deploy-release.sh`](scripts/deploy-release.sh) orchestrates candidate verification, full protected backup, persistent public activation guarding, coordinated downtime, native release installation, loopback-preserving backend updates, private staging, evidence-gated public activation, and rollback.

### Supported Operations
- `--operation verify-private`: Validates exact `ghcr.io/aditya-ag7/onlinejudge-backend` and `ghcr.io/aditya-ag7/onlinejudge-runner` SHA-256 digests, verifies disk space before and after pulls, backs up release/env/Compose/scripts/systemd/tmpfiles with SHA-256 checksums, installs the persistent Caddy guard drop-in (`10-public-activation-guard.conf`) and `/opt/onlinejudge/deployments/public-activation.blocked`, disables `onlinejudge-stack.target`, stops the stack, verifies broker `CLEAN` state, installs via `install-runner.sh` + `install-stack.sh --skip-deploy-script`, recreates `onlinejudge-backend-1` with both `docker-compose.prod.yml` and `deploy/docker-compose.verify.yml` (`127.0.0.1:5000`), starts `onlinejudge-backend.service` privately with Caddy stopped, and records `pending-candidate.json` (`staged: true`, `health_verified: true`, `public_approved: false`).
- `--operation activate-public --approve-public --evidence-file <path>`: Requires explicit `--approve-public` and a root-owned candidate verification evidence JSON referencing matching revision/digests and passed native runtime compatibility, native security, and authenticated backend execution checks. Cleanly stops the private stack, verifies `CLEAN` state, clears `public-activation.blocked`, starts `onlinejudge-stack.target`, verifies health, and restores stack enablement.
- `--operation rollback`: Stops all stack services, verifies `CLEAN` state and empty workspaces/cgroups/processes, verifies backup checksums and that `previous` matches the captured baseline, restores backed-up env/Compose/scripts/systemd/tmpfiles before invoking `install-runner.sh --rollback --skip-unit-install` (so old native unit hashes match), recreates backend from the restored configuration even if the digest is unchanged, and restarts `onlinejudge-stack.target` (or aborts with `OPERATOR INTERVENTION REQUIRED` keeping the public guard active if state is dirty or uncertain).


### Operational notes
- Install management updates only while no deployment transaction is pending. The standalone installer holds the release-deployment lock for the duration of its work.
- `--validate-only` checks arguments and trusted staged templates; it does not pull images, perform live security verification, or exercise a real rollout.
- The operator's evidence JSON is an explicit attestation referencing actual verification results, not a substitute for those tests. The script preserves a copy with the transaction before public activation.
- For a manual rollback, the public activation guard and boot disablement are applied before stopping services. An uncertain rollback must remain blocked until an operator resolves it.
- The fixture suite simulates systemd, Docker, native installation, and health checks. A fixture pass does not establish successful rollback on the actual Azure VM.

---

## Phase 12.4 — Formal Release Records, CI Metadata & Tag Strategy

### Identifying the Approved Deployed Application
- Authoritative versioned release records live under `deploy/releases/` (for `v1.0.0`, see [`deploy/releases/v1.0.0.json`](releases/v1.0.0.json)).
- On the Azure host, the currently active native release is pinned at `/opt/onlinejudge/current/RELEASE_METADATA`, and the active container digests are configured in `/opt/onlinejudge/env/compose.prod.env`.

### Reading CI Publication Metadata
- Every successful `publish` job in [`.github/workflows/build-production.yml`](../.github/workflows/build-production.yml) uploads a `publication-metadata` workflow artifact (`publication-metadata.json`) containing `source_revision`, `backend_image`, `runner_image`, `publication_tag`, `image_build_verified`, `ci_runtime_verified`, `ci_runtime_failure_classification`, `architecture`, and `github_run_id`.
- Fields are populated directly from actual job outputs — CI never hardcodes runtime verification success or treats an OCI version label or commit SHA as proof of security approval.

### Verification Distinctions (Build vs. CI Runtime vs. Azure Approval)
1. **Image Build Verification (`ci_image_build_verified`)**: Confirms regression tests, `linux/amd64` Docker builds, and image content/entrypoint/toolchain checks passed in CI.
2. **CI Runtime Verification (`ci_runtime_verified`)**: Containerized sandbox probe in GitHub Actions. When hosted runners fail at `Remounting private cgroup filesystem`, CI records `ci_runtime_verified: false` and `ci_runtime_failure_classification: "environment_restriction"`.
3. **Azure Host-Native Verification & Public Approval**: Mandatory on the target Azure host via `deploy-release.sh --operation verify-private`, followed by verified runtime compatibility, security, and backend execution evidence before `deploy-release.sh --operation activate-public --approve-public`.

### Candidate Promotion & Git Tag Strategy
- Future candidates move strictly through:
  `CI build & publication metadata` -> `deploy-release.sh --operation verify-private` -> `Azure host-native verification & evidence record` -> `deploy-release.sh --operation activate-public --approve-public` (or `--operation rollback` on failure).
- **Release Tag Strategy**: The `v1.0.0` Git tag points strictly to the verified application image commit (`3356877ada40adf4ffda4acdf4f7446629a9a816`). Subsequent deployment-management updates (Phase 12.1–12.4) are repository operational changes on `release/v1.0` and do not alter the `v1.0.0` application image revision.
