# OnlineJudge

A full-stack competitive programming and automated code-evaluation platform with isolated Linux sandbox execution, coordinated systemd lifecycle management, and zero-trust privilege separation.

**Live Application:** [https://onlinejudge-aditya.vercel.app](https://onlinejudge-aditya.vercel.app)

---

## Core Capabilities

- **Multi-Language Code Execution & Judging:** Compiles and runs user submissions in **C**, **C++**, **Python**, **JavaScript**, and **Java**, enforcing strict time, memory, output, and process limits per test case.
- **Submission Evaluation & Verdicts:** Evaluates multi-test-case submissions with hidden test-case protection, normalized output comparison, and bounded diagnostics across 10 verdicts (`Accepted`, `WrongAnswer`, `CompileError`, `CompilationTimeout`, `CompilationResourceLimitExceeded`, `TimeLimitExceeded`, `MemoryLimitExceeded`, `OutputLimitExceeded`, `RuntimeError`, and `InternalError`).
- **Authentication & Role-Based Access Control:** JWT authentication with `bcrypt` password hashing, user-scoped rate limiting, and role-gated access across `user`, `problem_setter`, and `admin` roles.
- **Developer Tools:** Integrated problem editor/reader with KaTeX math rendering, code formatting (`prettier` in isolated worker threads), and optional AI-assisted hints (Google Gemini with multi-model fallback).

---

## Production Architecture

Untrusted code **never** runs inside the API container. Execution is isolated behind a dedicated Docker bridge network, an unprivileged HTTP runner, and a separate privileged C++ execution broker (`oj-broker`) communicating over a `SO_PEERCRED`-authenticated Unix domain socket.

```mermaid
flowchart LR
  User["Browser Client"] --> Vercel["Vercel Frontend (React + Vite)"]
  Vercel -->|"HTTPS"| Caddy["Caddy 2 Reverse Proxy (Docker, ports 80/443)"]
  Caddy -->|"proxy-net"| Backend["Express API Container (Docker, port 5000)"]
  Backend -->|"MongoDB Driver"| Atlas["MongoDB Atlas"]
  Backend -->|"Gemini SDK"| Gemini["Google Gemini API"]
  Backend -->|"runner-net HTTP + Bearer Auth"| Runner["Unprivileged HTTP Runner (oj-runner, no capabilities)"]
  Runner -->|"Unix Socket + SO_PEERCRED"| Broker["Native Execution Broker (oj-broker, C++17)"]
  Broker -->|"Linux Namespaces, Kafel Seccomp, cgroups v2"| Sandbox["nsjail Sandboxes (UID/GID 65534)"]
```

### Technology Stack

| Layer | Technology |
|---|---|
| **Frontend** | React 19, Vite, React Router, KaTeX, `react-markdown`, `lucide-react` (hosted on Vercel) |
| **Reverse Proxy** | Caddy 2 (`caddy:2.9.1-alpine`) with automatic TLS and strict security/CORS headers |
| **Backend API** | Node.js 22, Express 5, Mongoose, JWT, `bcrypt`, `express-rate-limit` (Docker container) |
| **Database** | MongoDB Atlas |
| **Execution Plane** | Unprivileged Node.js HTTP Runner (`oj-runner`) + C++17 Native Broker (`oj-broker`) |
| **Sandboxing** | `nsjail` with Linux user/mount/PID/network/IPC/UTS/cgroup namespaces, Kafel seccomp policies, and delegated cgroups v2 (`cpu`, `memory`, `pids`) |
| **Operations & CI/CD** | GitHub Actions (`linux/amd64` builds & verification), GHCR immutable `@sha256` releases, declarative `systemd` (`onlinejudge-stack.target`), and transactional deployment/rollback (`deploy-release.sh`) |

---

## Security & Deployment Engineering

- **Privilege Separation:** The Express API container drops all Linux capabilities (`cap_drop: ALL`, `read_only: true`). The host-native HTTP runner (`oj-runner`) runs with zero capabilities and no access to job directories, state files, or Docker. Only `oj-broker` manages `nsjail` sandboxes and delegated cgroups v2.
- **Admission & Fail-Closed Safety:** The backend verifies a fresh, `IDLE`, `CLEAN`-state runner (`jobs_started === 0`) on startup and latches `RUNNER_INTERVENTION_REQUIRED` on uncertain completion or cleanup failure—refusing silent recovery against a potentially dirty sandbox.
- **Coordinated Systemd Lifecycle:** `onlinejudge-stack.target` declaratively sequences boot startup (`preflight -> oj-broker -> oj-runner -> backend -> caddy`) and reverse-order shutdown, with `restart: "no"` on containers to prevent out-of-order restarts.
- **Immutable Releases & Transactional Rollback:** Production releases are built off-host in GitHub Actions, pinned by `@sha256` digest in GHCR, staged privately with a persistent Caddy guard (`verify-private`), verified on the target Azure host before public approval (`activate-public`), and backed by checksummed rollback (`rollback`).

---

## Repository Structure

```text
├── frontend/              # React + Vite web client
├── backend/               # Express API, MongoDB models, admission control & tests
├── runner/                # Unprivileged HTTP runner, seccomp policies, rootfs builder
│   └── broker/            # C++17 privileged execution broker (oj-broker)
├── deploy/                # Systemd units/drop-ins, Caddyfile, Compose overrides, lifecycle & deploy scripts
│   └── releases/          # Signed-off production release metadata records (e.g. v1.0.0.json)
├── docker-compose.yml     # Local development stack
└── docker-compose.prod.yml# Production Compose definitions for Caddy & Backend
```

---

## Local Development & Documentation

- **Production Deployment & Operations:** See [deploy/README.md](deploy/README.md) for host-native architecture details, coordinated `systemd` operations, transactional deployment/rollback workflows, and release verification records.
- **Local Test Suites:**
  - Backend tests: `npm --prefix backend test`
  - Runner & lifecycle tests: `npm --prefix runner test`
  - Frontend tests & lint: `npm --prefix frontend test && npm --prefix frontend run lint`
