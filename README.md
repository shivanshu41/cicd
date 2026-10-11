# Dunlin CI/CD

A modular, automated CI/CD deployment toolkit and cloud infrastructure suite for multi-service Docker Compose stacks, PM2 process supervision, and automated Nginx reverse proxy + Let's Encrypt SSL provisioning.

Repository: [https://github.com/shivanshu41/cicd.git](https://github.com/shivanshu41/cicd.git)

---

## Including This Submodule in Host Projects

When cloning the parent repository (e.g. `phc_commerce`), Git does not automatically pull submodule files by default unless specified. Use one of the options below:

### 1. Initial Clone with Submodules (Recommended)
Clone the parent repository along with this submodule in a single command:
```bash
git clone --recurse-submodules https://github.com/shivanshu41/phc_commerce.git
```

### 2. If the Root Repo is Already Cloned
If you already ran a standard `git clone` and the `scripts/` folder is empty, initialize and fetch the submodule files:
```bash
git submodule update --init --recursive
```
*Or via npm script:*
```bash
npm run submodule:init
```

### 3. Pulling Latest Submodule Updates
To pull the newest updates pushed to this `cicd` repo:
```bash
git submodule update --remote --merge
```
*Or via npm script:*
```bash
npm run submodule:update
```

### 4. GitHub Actions & Automated CI/CD Workflows
If checking out code in GitHub Actions, enable the `submodules` parameter:
```yaml
- name: Checkout Repository with Submodules
  uses: actions/checkout@v4
  with:
    submodules: recursive
    token: ${{ secrets.GITHUB_TOKEN }}
```

---

## Architecture Overview

```
scripts/
├── run-cicd.js                          # Master pipeline orchestrator
├── upload-to-server.js                  # High-speed SSH streaming & tar extraction
├── start-server-pm2.js                  # Remote Docker Compose stack & PM2 supervision
├── setup-ssl-domain.js                  # Automated dynamic Nginx reverse proxy & Certbot SSL
├── check-status.js                      # Remote service health checker
├── clean-remote-disk.js                 # Disk maintenance & Docker cache cleanup
├── validate-env.js                      # Environment file integrity validator
└── ... (diagnostics & test utilities)
```

---

## Core Pipeline Workflow

### 1. Unified Pipeline Orchestrator (`run-cicd.js`)
Coordinates the entire deployment end-to-end:
1. Reads configuration from `.env.cicd` (with CLI flag overrides).
2. Dynamically calculates service endpoints (`saasphc`, `apiphc`, `adminphc`, `editorphc`, `superadminphc`) and CORS rules based on `DOMAIN_MODE` (`domain` vs `free`).
3. Synchronizes environment files across frontend, backend, admin, and editor without touching production files.
4. Invokes `upload-to-server.js` with remote credentials.
5. Invokes `start-server-pm2.js` to build and launch containers with dynamic port bindings.
6. Invokes `setup-ssl-domain.js` to configure Nginx and Let's Encrypt certificates.

### 2. High-Speed Upload (`upload-to-server.js`)
- Streams repository files directly into remote `tar` over an SSH connection (~7.5 MB/s).
- Excludes `node_modules`, `.git`, `.next`, cache, and binary artifacts.
- Supports `--clean` (fresh redeployment) and `--quick` (incremental change sync).

### 3. Server & Process Manager (`start-server-pm2.js`)
- Validates remote Docker daemon and PM2 installation.
- Launches Docker Compose (`docker-compose.yml` for dev or `docker-compose.prod.yml` for prod).
- Registers and persists containers inside PM2 for auto-restart on system reboots.
- Injects dynamic service ports (`WEB_PORT`, `API_PORT`, `ADMIN_PORT`, etc.) into the environment.

### 4. Domain & SSL Provisioner (`setup-ssl-domain.js`)
- Dynamically discovers all enabled microservices and their target host ports.
- Sets up Nginx reverse proxy routing across all microservices.
- Provisions SSL certificates via Let's Encrypt (Certbot) for custom domains or free `sslip.io` wildcard DNS.
- Configures HTTP-to-HTTPS redirection, WebSocket proxies, and rate limiting.

---

## Usage in Host Projects

Configure your deployment target in `.env.cicd`:
```bash
DEPLOY_ENV=dev
DOMAIN_MODE=domain
TARGET_DOMAIN=dunlin.io
SSH_HOST=3.86.15.220
SSH_USER=ubuntu
SSH_KEY_PATH=phc-saas-dev.pem

# Microservices and Host Port Mapping
WEB_ENABLED=true
WEB_PORT=3000

API_ENABLED=true
API_PORT=5000

ADMIN_ENABLED=true
ADMIN_PORT=3001

EDITOR_ENABLED=true
EDITOR_PORT=3002

SUPERADMIN_ENABLED=true
SUPERADMIN_PORT=3003
```

Run via npm or node:
```bash
npm run cicd                # Standard run from .env.cicd
npm run cicd:domain         # Force custom domain mode
npm run cicd:free           # Force free domain mode
npm run cicd -- --dry-run   # Preview configuration
```
