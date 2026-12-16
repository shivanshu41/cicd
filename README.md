# Dunlin CI/CD

A modular, self-hosted CI/CD deployment toolkit for multi-service Docker Compose stacks—supporting remote VPS/EC2 deployments (SSH streaming, PM2 supervision, Nginx + Let's Encrypt SSL) as well as 100% self-hosted local Docker deployments with local HTTPS (`Caddy` + `mkcert`) and optional SSH reverse tunneling.

Repository: [https://github.com/shivanshu41/cicd.git](https://github.com/shivanshu41/cicd.git)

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
├── run-cicd.js                          # Master pipeline orchestrator
├── upload-to-server.js                  # SSH/SFTP streaming & incremental sync
├── start-server-pm2.js                  # Remote Docker Compose & PM2 supervision
├── setup-ssl-domain.js                  # Remote Nginx reverse proxy & Certbot SSL
├── setup-local-ssl.js                   # Local Caddy + mkcert HTTPS reverse proxy
├── local-tunnel.js                      # Self-hosted SSH reverse tunnel + Nginx/SSL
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

If `SERVICES_FILE` is omitted, `run-cicd.js` falls back to inline `SERVICES` (e.g. `web:3000@feedback, agent:4000@agent`) or auto-discovers exposed ports from `docker-compose.yml`.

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
    # Windows (PowerShell)
    docker cp dunlin-local-ssl:/data/caddy/pki/authorities/local/root.crt .cicd-local/caddy-root.crt
    certutil -user -addstore Root .cicd-local\caddy-root.crt
    ```
- **Port Conflicts (`80` / `443`):**
  - If host port `80` is already allocated (e.g., Windows `HTTP.sys` or Traefik), `setup-local-ssl.js` automatically skips binding `:80` and binds HTTPS only.
  - If port `443` is also occupied, set `LOCAL_HTTPS_PORT=8443` in `.env.cicd` (or pass `--local-https-port=8443`) and access your services at `https://localhost:8443`, `https://agent.localhost:8443`, etc.

### Option B: Self-Hosted Public HTTPS Tunnel (`--tunnel` / `LOCAL_TUNNEL=true`)

Browsers on **arbitrary Windows, Mac, Linux, or mobile devices** only trust certificates signed by a public CA (such as Let's Encrypt) out of the box—public CAs cannot issue certificates for `localhost`.

If you want a **100% self-hosted public HTTPS URL** that every device trusts with zero client CA setup (and no Cloudflare/ngrok dependency):

```bash
npm run cicd:local:tunnel
```

Or in `.env.cicd`:

```ini
DOMAIN_MODE=local
LOCAL_TUNNEL=true
LOCAL_TUNNEL_DOMAIN_MODE=free   # 'free' (sslip.io) or 'domain' (TARGET_DOMAIN)
LOCAL_TUNNEL_PORT_OFFSET=0      # Set e.g. 10000 if SSH_HOST already uses ports 3000/4000/5173
```

How it works:
1. `run-cicd.js` syncs `.env` with the public tunnel URLs (`https://<subdomain>-<SSH_HOST>.sslip.io` or `https://<subdomain>.<TARGET_DOMAIN>`) and builds/starts your local Docker Compose stack.
2. `local-tunnel.js` connects to `SSH_HOST` via `ssh2`, opens reverse port forwards (`127.0.0.1:<remotePort>` -> local `127.0.0.1:<localPort>`), and runs `setup-ssl-domain.js` on `SSH_HOST` to provision Nginx + Let's Encrypt SSL.
3. Traffic flows: `Browser -> SSH_HOST (Nginx + Let's Encrypt) -> SSH Reverse Tunnel -> Local Docker`.

You can also run the tunnel standalone anytime:

```bash
npm run cicd:tunnel
```

---

## Remote Server Requirements (`domain` / `free` / `--tunnel`)

1. **OS:** Ubuntu 20.04+ or Debian 11+
2. **Firewall / Security Group Ports:**
   - `22` (SSH)
   - `80` (HTTP — Nginx & Let's Encrypt HTTP-01 challenge)
   - `443` (HTTPS)
3. **Permissions:** `SSH_USER` must have `sudo` privileges.
4. **SSH Key:** Place your `.pem` / private key in the project root or set `SSH_KEY_PATH` in `.env.cicd` (`chmod 400 your-key.pem` on Unix).

---

## Configuration Reference (`.env.cicd`)

```ini
# Environment ('dev' -> docker-compose.yml | 'prod' -> docker-compose.prod.yml)
DEPLOY_ENV=dev
NODE_ENV=development

# Domain Mode ('domain' | 'free' | 'local')
DOMAIN_MODE=free
TARGET_DOMAIN=dunlin.io
SSL_EMAIL=admin@dunlin.io

# Local Mode Options (when DOMAIN_MODE=local)
LOCAL_DOMAIN=localhost
LOCAL_HTTP_PORT=80
LOCAL_HTTPS_PORT=443
LOCAL_TUNNEL=false
LOCAL_TUNNEL_DOMAIN_MODE=free
LOCAL_TUNNEL_PORT_OFFSET=0

# Target Server SSH (required for 'domain', 'free', or 'local' with LOCAL_TUNNEL=true)
SSH_HOST=3.86.15.220
SSH_PORT=22
SSH_USER=ubuntu
SSH_KEY_PATH=phc-saas-dev.pem
SSH_PASS=
REMOTE_DIR=/home/ubuntu/faster-fixes
SSH_KEEP_ALIVE=7200000

# Service Discovery
SERVICES_FILE=cicd.services.json

# Pipeline Flags
CLEAN_DEPLOY=true
DOCKER_BUILD=true
QUICK_SYNC=false
SETUP_SSL=true
VERBOSE=false
```

---

## Pipeline Execution Flow

```mermaid
flowchart TD
    A["Read .env.cicd & CLI flags"] --> B["Step 1: Sync .env & CORS origins"]
    B --> C{"DOMAIN_MODE"}
    C -- "domain / free" --> D["Step 2: Stream upload via SSH (upload-to-server.js)"]
    D --> E["Step 3: Remote Docker Compose + PM2 (start-server-pm2.js)"]
    E --> F["Step 4: Nginx + Let's Encrypt SSL (setup-ssl-domain.js)"]
    C -- "local" --> G["Step 3: Local docker compose up -d"]
    G --> H["Step 4: Local Caddy + mkcert SSL (setup-local-ssl.js)"]
    H --> I{"LOCAL_TUNNEL=true?"}
    I -- "Yes" --> J["Step 5: Self-hosted SSH reverse tunnel (local-tunnel.js)"]
    I -- "No" --> K["Done (https://localhost)"]
```

### Common CLI Overrides

```bash
npm run cicd:dry                                          # Preview resolved URLs & ports
npm run cicd:sync                                         # Sync .env files only
npm run cicd -- --mode=local --no-build                   # Local deploy without rebuilding images
npm run cicd -- --mode=local --local-https-port=8443      # Local HTTPS on custom port
npm run cicd -- --mode=local --tunnel                     # Local Docker + self-hosted SSH tunnel
npm run cicd -- --host=54.210.12.34 --mode=free --clean   # Remote deploy to free sslip.io
```
