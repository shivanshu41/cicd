# Dunlin CI/CD

A modular, automated CI/CD deployment toolkit and cloud infrastructure suite for multi-service Docker Compose stacks, PM2 process supervision, and automated Nginx reverse proxy + Let's Encrypt SSL provisioning.

Repository: [https://github.com/shivanshu41/cicd.git](https://github.com/shivanshu41/cicd.git)

---

## Architecture Overview

```
scripts/
├── samples/                             # Ready-to-use template configs & samples
│   ├── .env.cicd                        # Master pipeline environment template
│   ├── cicd.services.json               # Microservice port & routing definition
│   ├── docker-compose.sample.yml        # Parameterized Docker Compose template
│   ├── package.sample.json              # NPM scripts and devDependencies snippet
│   └── README.md                        # Quickstart integration guide
├── run-cicd.js                          # Master pipeline orchestrator
├── upload-to-server.js                  # High-speed SSH streaming & tar extraction
├── start-server-pm2.js                  # Remote Docker Compose stack & PM2 supervision
├── setup-ssl-domain.js                  # Automated dynamic Nginx reverse proxy & Certbot SSL
├── setup-local-ssl.js                   # Local Caddy + mkcert HTTPS reverse proxy
├── local-tunnel.js                      # Self-hosted SSH reverse tunnel + Nginx/SSL
├── check-status.js                      # Remote service health checker
├── clean-remote-disk.js                 # Disk maintenance & Docker cache cleanup
├── validate-env.js                      # Environment file integrity validator
└── ... (diagnostics & test utilities)
```

---

## How to Enable Dunlin CI/CD in Any Main Repository

Follow this step-by-step setup to integrate this CI/CD automation into your own project:

### Step 1: Add the CI/CD Submodule
From the root of your main project repository, add this repository as a Git submodule:
```bash
git submodule add -b main https://github.com/shivanshu41/cicd.git scripts
```

If someone clones your repository later, they can fetch all submodule scripts using:
```bash
git clone --recurse-submodules <YOUR_REPO_URL>
# Or inside an existing clone:
git submodule update --init --recursive
```

---

### Step 2: Install Prerequisites & Configure `package.json`
The deployment scripts run locally on Node.js (v18+) and require `ssh2` for SSH/SFTP streaming and remote process management.

1. **Install `ssh2` as a dev dependency:**
   ```bash
   npm install --save-dev ssh2
   ```

2. **Add CI/CD runner scripts to your host `package.json`:**
   ```json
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
   ```

---

### Step 3: Configure the CI/CD Environment (`.env.cicd` & `cicd.services.json`)

Copy the ready-to-use sample configuration files from `scripts/samples/` into your main project root:
```bash
# Copy master environment configuration
cp scripts/samples/.env.cicd .env.cicd

# Copy microservice discovery definition
cp scripts/samples/cicd.services.json cicd.services.json
```

> [!IMPORTANT]
> Always add `.env.cicd` to your `.gitignore` to prevent sensitive private keys or server credentials from being committed to Git. Keep `.env.cicd.example` committed as a reference for your team.

```ini
# ==============================================================================
# DUNLIN CI/CD ENVIRONMENT CONFIGURATION (.env.cicd)
# ==============================================================================

# ------------------------------------------------------------------------------
# 1. ENVIRONMENT SELECTION
# ------------------------------------------------------------------------------
# 'dev'  -> Uses docker-compose.yml with development env files (hot-reload)
# 'prod' -> Uses docker-compose.prod.yml with production docker env files
DEPLOY_ENV=dev
NODE_ENV=development

# ------------------------------------------------------------------------------
# 2. DOMAIN & ROUTING MODE
# ------------------------------------------------------------------------------
# 'domain' -> Uses TARGET_DOMAIN (e.g. saasphc.dunlin.io & apiphc.dunlin.io)
# 'free'   -> Uses sslip.io wildcard DNS (e.g. saasphc-<IP>.sslip.io)
# 'local'  -> Local Docker Compose + Caddy/mkcert HTTPS (+ optional SSH tunnel)
DOMAIN_MODE=domain
TARGET_DOMAIN=dunlin.io
SSL_EMAIL=admin@dunlin.io
LOCAL_DOMAIN=localhost
LOCAL_TUNNEL=false
LOCAL_TUNNEL_DOMAIN_MODE=free
LOCAL_TUNNEL_PORT_OFFSET=0

# ------------------------------------------------------------------------------
# 3. TARGET SERVER & SSH CONNECTION
# ------------------------------------------------------------------------------
SSH_HOST=3.86.15.220
SSH_PORT=22
SSH_USER=ubuntu
SSH_KEY_PATH=phc-saas-dev.pem
SSH_PASS=
REMOTE_DIR=/home/ubuntu/my_project
SSH_KEEP_ALIVE=7200000 # Keep-alive interval in ms (2 hours); supports '2h', '120m', '7200s'

# ------------------------------------------------------------------------------
# 4. MICROSERVICES & PORT ROUTING CONFIGURATION (ADVANCED DISCOVERY)
# ------------------------------------------------------------------------------
# Dunlin CI/CD discovers microservices without memorizing verbose naming conventions:
#
# Primary Method: Dedicated JSON Config (cicd.services.json)
#   Define your services cleanly with self-explanatory fields: service, port, subdomain
#   Example cicd.services.json in repo root:
#   [
#     { "service": "web", "port": 3000, "subdomain": "saasphc", "isApex": true },
#     { "service": "api", "port": 5000, "subdomain": "apiphc", "path": "/api" },
#     { "service": "billing", "port": 8080, "subdomain": "billing" }
#   ]
SERVICES_FILE=cicd.services.json

# Secondary Method: Zero-Config Auto-Discovery from docker-compose.yml
#   If SERVICES_FILE is not provided, the pipeline automatically parses
#   docker-compose.yml, extracting all active services and exposed host ports!

# Optional Shorthand Override (CLI or inline env):
# SERVICES=web:3000@saasphc, api:5000@apiphc, billing:8080@billing

# ------------------------------------------------------------------------------
# 5. PIPELINE EXECUTION OPTIONS
# ------------------------------------------------------------------------------
CLEAN_DEPLOY=true     # Wipe remote destination directory before extracting new archive
DOCKER_BUILD=true     # Rebuild Docker images on deploy (--build)
QUICK_SYNC=false      # Incremental diff upload of modified files only
SETUP_SSL=true        # Automatically configure Nginx reverse proxy & Certbot SSL certificates
VERBOSE=false         # Show verbose execution traces
```

---

### Step 4: Target Server Requirements & Firewall Rules

Before running deployments, verify your remote server (EC2 instance, VPS, etc.) meets these prerequisites:

1. **Operating System:** Ubuntu 20.04+ or Debian 11+
2. **Inbound Firewall / Security Group Ports:**
   - **Port `22` (SSH):** Required for deployment connection.
   - **Port `80` (HTTP):** Required for Nginx reverse proxy and Let's Encrypt domain verification.
   - **Port `443` (HTTPS):** Required for secure SSL/TLS traffic.
3. **User Permissions:**
   - The SSH user (e.g., `ubuntu` or `root`) must have `sudo` privileges.
4. **SSH Key:**
   - Save your private key file (e.g., `phc-saas-dev.pem`) in the project root or provide its absolute path in `SSH_KEY_PATH`.
   - On Linux/macOS, ensure proper key permissions: `chmod 400 phc-saas-dev.pem`.

---

### Step 5: Docker Compose File Alignment

In your main repository's `docker-compose.yml` and `docker-compose.prod.yml`:

1. **Parameterize host ports:** Use environment variable defaults so `.env.cicd` can adjust ports dynamically:
   ```yaml
   services:
     web:
       ports:
         - "${WEB_PORT:-3000}:3000"
     api:
       ports:
         - "${API_PORT:-5000}:5000"
     admin:
       ports:
         - "${ADMIN_PORT:-3001}:3001"
     editor:
       ports:
         - "${EDITOR_PORT:-3002}:3002"
   ```

2. **Use `env_file:` directives:** Ingest environment variables dynamically via `env_file:` (e.g. `.env` or `env.docker`) instead of hardcoding service URLs in `environment:`.

---

### Step 6: Running Deployments

Once configured, run your CI/CD pipeline using the npm scripts:

| Command | Description |
| :--- | :--- |
| `npm run cicd` | Executes full pipeline using settings defined in `.env.cicd`. |
| `npm run cicd:dry` | **Dry Run:** Validates configuration and displays calculated URLs and port routing without touching files or connecting to the server. |
| `npm run cicd:sync` | **Local Sync:** Updates local environment files to match domain mode without deploying. |
| `npm run cicd:domain` | Forces custom domain mode (`TARGET_DOMAIN`, e.g. `dunlin.io`). |
| `npm run cicd:free` | Forces free wildcard DNS mode (`<SUBDOMAIN>-<IP>.sslip.io`). |
| `npm run cicd:local` | Deploys to local Docker Compose with local HTTPS (`Caddy` + `mkcert`). |
| `npm run cicd:local:tunnel` | Deploys locally and opens a self-hosted public HTTPS tunnel via `SSH_HOST`. |
| `npm run cicd:tunnel` | Starts the standalone self-hosted SSH reverse tunnel to `SSH_HOST`. |
| `npm run submodule:init` | Clones and checks out all submodule scripts if missing. |
| `npm run submodule:update` | Pulls the newest updates from `https://github.com/shivanshu41/cicd.git`. |

You can also pass ad-hoc CLI overrides:
```bash
npm run cicd -- --host=54.210.12.34 --mode=free --clean
```

---

## How It Works Under the Hood

The orchestrator executes in four synchronized phases:

```mermaid
graph TD
    A[Read .env.cicd] --> B[Phase 1: Environment Sync]
    B --> C[Phase 2: Streaming Upload]
    C --> D[Phase 3: Docker & PM2 Manager]
    D --> E[Phase 4: Dynamic Nginx & SSL]
    E --> F[Active HTTPS Services]
```

1. **Phase 1: Environment Synchronization (`run-cicd.js`)**
   - Calculates public HTTPS URLs and Express CORS `ALLOWED_ORIGINS` for all enabled microservices.
   - Synchronizes root and microservice `.env` files and Docker env files while keeping production files clean.
2. **Phase 2: High-Speed Upload (`upload-to-server.js`)**
   - Packages the project and streams directly into remote `tar` over an SSH connection (~7.5 MB/s).
   - Automatically excludes `node_modules`, `.git`, `.next`, cache, and temporary files.
3. **Phase 3: Docker Compose & PM2 Supervisor (`start-server-pm2.js`)**
   - Validates remote Docker daemon and installs PM2 globally if missing.
   - Launches `docker compose` with `--build` and registers the stack inside PM2.
   - Injects dynamic service ports (`WEB_PORT`, `API_PORT`, etc.) into PM2's environment.
   - Enables server auto-restart on system reboot via `pm2 startup` and `pm2 save`.
4. **Phase 4: Dynamic Nginx & SSL Provisioning (`setup-ssl-domain.js`)**
   - Generates Nginx reverse proxy `server` blocks mapping each public domain to its designated local port (`http://127.0.0.1:<PORT>`).
   - Automatically executes Certbot to register and renew Let's Encrypt TLS/SSL certificates for all enabled domains.

---

## Local Mode (`DOMAIN_MODE=local`) & Cross-Platform SSL Trust

`DOMAIN_MODE=local` (`npm run cicd:local`) skips SSH upload/PM2, runs `docker compose up -d` locally, and starts a Caddy reverse proxy (`dunlin-local-ssl`) in `.cicd-local/`:

### 1. Local-Only HTTPS (`https://localhost`, `https://<subdomain>.localhost`)
- **With `mkcert` (recommended for Windows/macOS/Linux dev machines):**
  - Install once: `winget install FiloSottile.mkcert` (Windows) or `brew install mkcert` (macOS).
  - `setup-local-ssl.js` automatically runs `mkcert -install` and generates trusted SAN certs in `.cicd-local/certs/`.
- **Without `mkcert` (Caddy internal CA fallback):**
  - Caddy uses `tls internal`. To remove the browser warning on Windows, trust Caddy's root CA once:
    ```powershell
    docker cp dunlin-local-ssl:/data/caddy/pki/authorities/local/root.crt .cicd-local/caddy-root.crt
    certutil -user -addstore Root .cicd-local\caddy-root.crt
    ```
- **Port Conflicts (`80` / `443`):**
  - If host port `80` is already in use, `setup-local-ssl.js` automatically binds HTTPS only.
  - Override ports via `LOCAL_HTTP_PORT` / `LOCAL_HTTPS_PORT` in `.env.cicd` (e.g. `LOCAL_HTTPS_PORT=8443`).

### 2. Universal Browser Trust Across Any PC (`--tunnel` / `LOCAL_TUNNEL=true`)
Browsers on arbitrary Windows, Mac, Linux, or mobile devices only trust certificates signed by a public CA (like Let's Encrypt) out of the box—which cannot be issued for `localhost`.
- Run `npm run cicd:local:tunnel` (or set `LOCAL_TUNNEL=true` in `.env.cicd`) to expose your local Docker stack through your own `SSH_HOST` using SSH reverse port forwarding (`local-tunnel.js`) + Let's Encrypt (`setup-ssl-domain.js`).
- Produces publicly trusted `https://<subdomain>-<IP>.sslip.io` (or `TARGET_DOMAIN`) URLs with zero third-party tunnel providers and zero CA setup on client devices.
- If `SSH_HOST` already uses ports `3000`/`4000`/etc., set `LOCAL_TUNNEL_PORT_OFFSET=10000` in `.env.cicd`.
