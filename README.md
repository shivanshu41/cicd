# Dunlin CI/CD

A modular CI/CD deployment toolkit that **automatically detects your project type** and runs the matching deployment workflow—supporting remote VPS/EC2 deployments (SSH streaming, PM2 supervision, Nginx + Let's Encrypt SSL) as well as local development deployments with HTTPS (`Caddy` + `mkcert`) and optional Cloudflare Tunnel (`cloudflared`) public HTTPS URLs.

> [!NOTE]
> **Supported Project Types (Extensible):**
> Currently supported: **`containerized`** and **`non-containerized`**.
> The detection engine (`scripts/project-types.js`) uses a central registry so additional project types can be introduced in future releases without rewriting the orchestrator.

Repository: [https://github.com/shivanshu41/cicd.git](https://github.com/shivanshu41/cicd.git)

---

## Project Type Detection

The pipeline automatically detects whether your repository is **`containerized`** or **`non-containerized`** and adjusts Step 1 (env sync), Step 3 (build & start), and server prerequisites accordingly.

### Resolution Priority
1. **CLI flag** — `--project-type=<type>` (alias `--type=<type>`)
2. **Environment variable** — `PROJECT_TYPE=<type>` in process env or `.env.cicd`
3. **Auto-detection** (default when `PROJECT_TYPE=auto` or unset)

### Currently Supported Types

| Type | Aliases | How It Is Auto-Detected | Build & Runtime Behavior |
| :--- | :--- | :--- | :--- |
| **`containerized`** | `docker`, `compose`, `docker-compose`, `container` | Any Compose file (`docker-compose.yml`, `docker-compose.prod.yml`, `docker-compose.yaml`, `compose.yaml`, `compose.yml`) or `Dockerfile*` in the repo root or a service directory | Syncs `env*.docker` files; installs Docker/Compose on remote host; builds and starts containers via `docker compose` (with PM2 supervision config). |
| **`non-containerized`** | `native`, `bare-metal`, `pm2`, `node`, `static`, `non_containerized` | No container manifest found, AND any native marker (`package.json`, `ecosystem.config.*`, `requirements.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `index.html`) or native service fields (`cwd`, `installCmd`, `buildCmd`, `startCmd`, `entry`, `serveDir`, `pm2Name`) in `cicd.services.json` | Skips `env*.docker` and skips Docker installation on remote host; runs per-service install/build commands and starts/reloads processes natively with **PM2** (Node apps, custom commands, or static SPAs via `pm2 serve`). |

*More project types will be added to `scripts/project-types.js` in the future. Passing an unsupported value fails fast with the list of currently supported types.*

### Example: Override Project Type
```bash
npm run cicd:dry -- --project-type=containerized
npm run cicd:dry -- --project-type=non-containerized
# Or in .env.cicd:
PROJECT_TYPE=auto   # auto | containerized | non-containerized
```

---

## Architecture Overview

```text
scripts/
├── samples/                             # Ready-to-use template configs & samples
│   ├── .env.cicd                        # Starter .env.cicd configuration
│   ├── .env.cicd.example                # Full documented .env.cicd reference
│   ├── cicd.services.json               # Service discovery & routing template
│   ├── cicd.services.annotated.jsonc    # Annotated service config reference
│   ├── docker-compose.sample.yml        # Parameterized Docker Compose template
│   ├── env.docker.sample                # Docker container env template
│   ├── package.sample.json              # NPM scripts & devDependencies snippet
│   └── README.md                        # Samples quickstart
├── project-types.js                     # Extensible project type registry & auto-detector
├── run-cicd.js                          # Master pipeline orchestrator
├── upload-to-server.js                  # SSH/SFTP streaming & incremental sync
├── start-server-pm2.js                  # Remote runtime runner (Docker Compose or native PM2)
├── setup-ssl-domain.js                  # Remote Nginx reverse proxy & Certbot SSL
├── setup-local-ssl.js                   # Local Caddy + mkcert HTTPS reverse proxy
├── local-tunnel.js                      # Cloudflared HTTPS tunnel manager (Docker)
├── validate-env.js                      # Environment file integrity validator
├── harden-ec2-host.sh                   # EC2 Docker/Seccomp/AppArmor/iptables hardening
└── ... (SSH diagnostics & test utilities)
```

---

## Quick Start (Integrating into a Project)

### 1. Add the Submodule

From the root of your main repository:

```bash
git submodule add -b main https://github.com/shivanshu41/cicd.git scripts
```

For teammates cloning the repository:

```bash
git clone --recurse-submodules <YOUR_REPO_URL>
# Or in an existing clone:
git submodule update --init --recursive
```

### 2. Install `ssh2` & Add NPM Scripts

The scripts run on Node.js (v18+) and use `ssh2` for SSH/SFTP uploads, remote management, and self-hosted reverse tunneling.

```bash
npm install --save-dev ssh2
```

Add these scripts to your root `package.json`:

```json
{
  "scripts": {
    "cicd": "node scripts/run-cicd.js",
    "cicd:domain": "node scripts/run-cicd.js --mode=domain",
    "cicd:free": "node scripts/run-cicd.js --mode=free",
    "cicd:local": "node scripts/run-cicd.js --mode=local",
    "cicd:local:tunnel": "node scripts/run-cicd.js --mode=local --tunnel",
    "cicd:tunnel": "node scripts/local-tunnel.js",
    "cicd:sync": "node scripts/run-cicd.js --sync-only",
    "cicd:dry": "node scripts/run-cicd.js --dry-run",
    "submodule:init": "git submodule update --init --recursive",
    "submodule:update": "git submodule update --remote --merge"
  }
}
```

### 3. Configure `.env.cicd` & `cicd.services.json`

Copy the templates into your project root:

```bash
cp scripts/samples/.env.cicd .env.cicd
cp scripts/samples/cicd.services.json cicd.services.json
```

> [!IMPORTANT]
> Add `.env.cicd` and `.cicd-local/` to your root `.gitignore` so private keys, server IPs, and generated local certs are never committed.

#### `cicd.services.json`

Define your exposed services, ports, and subdomains:

```json
[
  {
    "service": "web",
    "name": "Feedback Dashboard & API",
    "port": 3000,
    "subdomain": "feedback",
    "isApex": true,
    "clientMaxBodySize": "60M",
    "enabled": true
  },
  {
    "service": "agent-backend",
    "name": "Agent Sandbox Service",
    "port": 4000,
    "subdomain": "agent",
    "isApex": false,
    "enabled": true
  },
  {
    "service": "widget-test",
    "name": "Widget Test Playground",
    "port": 5173,
    "subdomain": "widget",
    "isApex": false,
    "enabled": true
  }
]
```

If `SERVICES_FILE` is omitted, `run-cicd.js` falls back to inline `SERVICES` (e.g. `web:3000@feedback, agent:4000@agent`), auto-discovers exposed ports from `docker-compose.yml` (for `containerized` projects), or falls back to a single service from root `package.json` (for `non-containerized` projects).

#### Optional Non-Containerized Service Fields (`cicd.services.json`)

When running a **`non-containerized`** project, each service entry may also specify native runtime fields (all optional; missing values are auto-detected from `package.json` and project files):

```json
[
  {
    "service": "api",
    "name": "Backend API",
    "port": 5000,
    "subdomain": "api",
    "path": "/api",
    "cwd": "backend",
    "installCmd": "npm ci",
    "buildCmd": "",
    "entry": "server.js",
    "pm2Name": "my-api",
    "enabled": true
  },
  {
    "service": "web",
    "name": "Frontend SPA",
    "port": 3000,
    "subdomain": "app",
    "isApex": true,
    "cwd": "frontend",
    "buildCmd": "npm run build",
    "serveDir": "dist",
    "spa": true,
    "enabled": true
  }
]
```

- `cwd` (alias `dir` / `root`): Service directory relative to the repo root (default: `.`). Note that `path` remains the **public URL prefix**, not a filesystem path.
- `installCmd`: Dependency install command (auto-detected as `npm ci` or `npm install` when `package.json` exists).
- `buildCmd`: Build command (auto-detected as `npm run build` when `package.json` defines a `build` script; set `""` to skip).
- `startCmd`: Custom start command executed via PM2 (e.g. `"npm run start"`).
- `entry`: Script entry file executed by PM2 (e.g. `"server.js"`).
- `serveDir` (alias `outputDir`): Static build directory served via `pm2 serve` (e.g. `"dist"`, `"build"`, `"out"`).
- `spa`: Enable SPA fallback for `serveDir` (default: `true`).
- `pm2Name`: Custom PM2 process name (default: `<repo>-<service>`).

---

## Domain & Deployment Modes (`DOMAIN_MODE`)

`run-cicd.js` supports three modes via `DOMAIN_MODE` in `.env.cicd` or CLI flags:

| Mode | CLI Flag | Target | SSL Provider | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **`domain`** | `--mode=domain` | Remote VPS/EC2 | Let's Encrypt (Certbot + Nginx) | Production (`https://dunlin.io`, `https://agent.dunlin.io`) |
| **`free`** | `--mode=free` | Remote VPS/EC2 | Let's Encrypt via `sslip.io` | Zero-DNS staging/QA (`https://feedback-<IP>.sslip.io`) |
| **`local`** | `--mode=local` | Local Docker | Caddy + `mkcert` (or internal CA) + optional SSH tunnel | Local development & self-hosted previews |

---

## Local Mode (`DOMAIN_MODE=local`)

`DOMAIN_MODE=local` (`npm run cicd:local`) deploys directly to Docker on your local machine—skipping SSH file upload and PM2—and provisions local HTTPS.

### Option A: Local-Only HTTPS (`https://localhost`, `https://<subdomain>.localhost`)

`setup-local-ssl.js` generates `.cicd-local/Caddyfile` and `.cicd-local/docker-compose.local-ssl.yml` and runs a Caddy reverse proxy container (`dunlin-local-ssl`).

- **Recommended — Trusted Local Certs with `mkcert` (Windows / macOS / Linux):**
  - Install `mkcert` once on your dev machine:
    - **Windows:** `winget install FiloSottile.mkcert`
    - **macOS:** `brew install mkcert`
    - **Linux:** install `mkcert` via your package manager
  - On the next `npm run cicd:local`, `setup-local-ssl.js` automatically detects `mkcert`, runs `mkcert -install`, and generates a trusted SAN certificate in `.cicd-local/certs/`.
- **Fallback — Caddy Internal CA (when `mkcert` is not installed):**
  - Caddy uses `tls internal`, which works immediately over HTTPS but shows a self-signed browser warning until you trust Caddy's root CA on your machine:
    ```powershell
    # Windows (PowerShell / Git Bash)
    docker cp dunlin-local-ssl:/data/caddy/pki/authorities/local/root.crt .cicd-local/caddy-root.crt
    certutil -user -addstore Root ".cicd-local/caddy-root.crt"
    ```
- **Port Conflicts (`80` / `443`):**
  - If host port `80` is already allocated (e.g., Windows `HTTP.sys` or Traefik), `setup-local-ssl.js` automatically skips binding `:80` and binds HTTPS only.
  - If port `443` is also occupied, set `LOCAL_HTTPS_PORT=8443` in `.env.cicd` (or pass `--local-https-port=8443`) and access your services at `https://localhost:8443`, `https://agent.localhost:8443`, etc.

### Option B: Public HTTPS Tunnel via `cloudflared` (`--tunnel` / `LOCAL_TUNNEL=true`)

Browsers on **arbitrary Windows, Mac, Linux, or mobile devices** only trust certificates signed by a public CA out of the box—which cannot be issued for `localhost`.

Use `cloudflared` (running inside Docker—no local binary install needed and no `SSH_HOST` required):

```bash
npm run cicd:local:tunnel
```

1. **Quick Tunnel (Zero Config, No Token Needed):**
   - Leave `CLOUDFLARE_TUNNEL_TOKEN` empty in `.env.cicd`.
   - `local-tunnel.js` spins up `cloudflare/cloudflared:latest` containers, captures the `https://<random>.trycloudflare.com` URLs, and syncs them into `.env` before `docker compose up -d`.
2. **Named Tunnel (Recommended for Stable URLs & SSE):**
   - Create a tunnel in Cloudflare Zero Trust (**Networks → Tunnels**) and map your public hostnames to `http://host.docker.internal:3000`, `http://host.docker.internal:4000`, and `http://host.docker.internal:5173`.
   - Set `CLOUDFLARE_TUNNEL_TOKEN` (and `CLOUDFLARE_TUNNEL_DOMAIN` / `CLOUDFLARE_TUNNEL_SUBDOMAIN_PREFIX`) in `.env.cicd`.

You can also run the tunnel standalone anytime:

```bash
npm run cicd:tunnel
```

---

## Remote Server Requirements (`domain` / `free`)

1. **OS:** Ubuntu 20.04+ or Debian 11+
2. **Firewall / Security Group Ports:**
   - `22` (SSH)
   - `80` (HTTP — Nginx & Let's Encrypt HTTP-01 challenge)
   - `443` (HTTPS)
3. **Permissions:** `SSH_USER` must have `sudo` privileges.
4. **SSH Key:** Place your `.pem` / private key in the project root or set `SSH_KEY_PATH` in `.env.cicd` (`chmod 400 your-key.pem` on Unix).

---

## Configuration Reference (`.env.cicd`)

### 1. Environment & Domain Routing

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PROJECT_TYPE` | No | `auto` | Project type: `auto` (detect automatically), `containerized`, or `non-containerized` (more types planned). |
| `DEPLOY_ENV` | No | `dev` | `dev` (`docker-compose.yml`) or `prod` / `production` (`docker-compose.prod.yml`). |
| `NODE_ENV` | No | `development` | Node environment (`development` or `production`). |
| `DOMAIN_MODE` | No | `free` | Routing mode: `domain` (custom domain), `free` (`sslip.io`), or `local` (local Docker + SSL). |
| `TARGET_DOMAIN` | If `DOMAIN_MODE=domain` | `dunlin.io` | Base apex domain for `domain` mode (e.g., `dunlin.io`). |
| `SSL_EMAIL` | If `DOMAIN_MODE=domain` | `admin@<TARGET_DOMAIN>` | Email used for Let's Encrypt / Certbot registration & renewal notices. |

### 2. Local Mode & Cloudflared Tunnel (`DOMAIN_MODE=local`)

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `LOCAL_DOMAIN` | No | `localhost` | Local domain suffix (`https://<subdomain>.<LOCAL_DOMAIN>`). |
| `LOCAL_HTTP_PORT` | No | `80` | Host HTTP port for local Caddy proxy (skipped automatically if already in use). |
| `LOCAL_HTTPS_PORT` | No | `443` | Host HTTPS port for local Caddy proxy (e.g., set `8443` if `443` is busy). |
| `LOCAL_TUNNEL` | No | `false` | Set `true` (or pass `--tunnel`) to expose local Docker over `cloudflared` HTTPS. |
| `CLOUDFLARE_TUNNEL_TOKEN` | No | *(empty)* | Named tunnel token from Cloudflare Zero Trust. Leave empty for Quick Tunnels (`*.trycloudflare.com`). |
| `CLOUDFLARE_TUNNEL_DOMAIN` | If token set | `<TARGET_DOMAIN>` | Domain mapped to your Named Cloudflare Tunnel (e.g., `dunlin.io`). |
| `CLOUDFLARE_TUNNEL_SUBDOMAIN_PREFIX` | No | *(empty)* | Optional prefix for Named Tunnel subdomains (e.g., `local-` → `local-feedback.dunlin.io`). |

```env
# Explicit Local Setup
# LOCAL_DOMAIN=localhost
# LOCAL_HTTP_PORT=80
# LOCAL_HTTPS_PORT=8443
# LOCAL_TUNNEL=true     # if true will spawn a cloudflare tunnel
# CLOUDFLARE_TUNNEL_TOKEN=
# CLOUDFLARE_TUNNEL_DOMAIN=dunlin.io
# CLOUDFLARE_TUNNEL_SUBDOMAIN_PREFIX=local-
```

### 3. Remote Server SSH (`DOMAIN_MODE=domain` or `free`)

*Not required when `DOMAIN_MODE=local`.*

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SSH_HOST` | Remote modes | — | Public IPv4 address or hostname of target VPS/EC2. |
| `SSH_PORT` | No | `22` | SSH daemon port. |
| `SSH_USER` | Remote modes | — | Remote sudo user (`ubuntu`, `debian`, `ec2-user`, `root`). |
| `SSH_KEY_PATH` | Key auth | — | Path to private key (`.pem` / `id_rsa`). Required unless `SSH_PASS` is set. |
| `SSH_PASS` | Password auth | *(empty)* | SSH password if not using `SSH_KEY_PATH`. |
| `REMOTE_DIR` | No | `/home/<SSH_USER>/phc_commerce` | Target deployment directory on the remote server. |
| `SSH_KEEP_ALIVE` | No | `7200000` | SSH keep-alive interval in ms (supports `2h`, `120m`, `7200s`). |

### 4. Service Discovery & Pipeline Flags

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `SERVICES_FILE` | No | `cicd.services.json` | Path to JSON file defining services, ports, and subdomains. |
| `SERVICES` | No | *(auto)* | Inline shorthand (e.g., `web:3000@feedback, agent:4000@agent`) if no JSON file is used. |
| `<SERVICE>_PORT` / `_SUBDOMAIN` / `_ENABLED` / `_PATH` | No | — | Per-service env overrides (e.g., `WEB_PORT=3000`, `AGENT_BACKEND_ENABLED=false`). |
| `CLEAN_DEPLOY` | No | `true` | Clean remote `REMOTE_DIR` before extracting new archive (remote modes). |
| `DOCKER_BUILD` | No | `true` | Pass `--build` to `docker compose up -d`. |
| `QUICK_SYNC` | No | `false` | Upload only modified files via SFTP instead of full tar stream (remote modes). |
| `SETUP_SSL` | No | `true` | Provision Nginx + Certbot (remote) or Caddy + `mkcert` (local). |
| `VERBOSE` | No | `false` | Print detailed execution traces. |

---

## Pipeline Execution Flow

```mermaid
flowchart TD
    A["Read .env.cicd & CLI flags"] --> P["Detect Project Type (project-types.js)"]
    P --> B["Step 1: Sync .env & CORS origins"]
    B --> C{"DOMAIN_MODE"}
    C -- "domain / free" --> D["Step 2: Stream upload via SSH (upload-to-server.js)"]
    D --> T{"Project Type"}
    T -- "containerized" --> E["Step 3: Remote Docker Compose + PM2 (start-server-pm2.js)"]
    T -- "non-containerized" --> N["Step 3: Native install/build + PM2 (start-server-pm2.js)"]
    E --> F["Step 4: Nginx + Let's Encrypt SSL (setup-ssl-domain.js)"]
    N --> F
    C -- "local" --> LT{"Project Type"}
    LT -- "containerized" --> G["Step 3: Local docker compose up -d"]
    LT -- "non-containerized" --> LN["Step 3: Local install/build + PM2"]
    G --> H["Step 4: Local Caddy + mkcert SSL (setup-local-ssl.js)"]
    LN --> H
    H --> I{"LOCAL_TUNNEL=true?"}
    I -- "Yes" --> J["Step 5: Cloudflared tunnel (local-tunnel.js)"]
    I -- "No" --> K["Done (https://localhost)"]
```

### Common CLI Overrides

```bash
npm run cicd:dry                                          # Preview detected project type, URLs & ports
npm run cicd -- --project-type=containerized              # Force containerized mode
npm run cicd -- --project-type=non-containerized          # Force non-containerized (native PM2) mode
npm run cicd:sync                                         # Sync .env files only
npm run cicd -- --mode=local --no-build                   # Local deploy without rebuilding images/apps
npm run cicd -- --mode=local --local-https-port=8443      # Local HTTPS on custom port
npm run cicd -- --mode=local --tunnel                     # Local Docker + Cloudflared tunnel
npm run cicd -- --host=54.210.12.34 --mode=free --clean   # Remote deploy to free sslip.io
```
