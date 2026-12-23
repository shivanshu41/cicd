# Dunlin CI/CD — Minimum Required Samples & Setup Guide

This folder contains the **minimum required templates and configuration files** to enable and run the Dunlin CI/CD submodule (`cicd.git`) in any host repository.

---

## Quick Start: Enable CI/CD in 3 Steps

### Step 1: Install `ssh2` Dev Dependency
From your main repository root:
```bash
npm install --save-dev ssh2
```

### Step 2: Copy the Minimum Required Configuration Files
Copy the templates from this `samples/` directory into your host repository root:

```bash
# 1. Master pipeline configuration
cp scripts/samples/.env.cicd .env.cicd

# 2. Microservice discovery & port routing
cp scripts/samples/cicd.services.json cicd.services.json

# 3. Parameterized Docker Compose (if creating a new compose file)
cp scripts/samples/docker-compose.sample.yml docker-compose.yml
```

> [!IMPORTANT]
> Add `.env.cicd` to your project's `.gitignore` to prevent private keys and server IPs from being committed. Keep `.env.cicd.example` committed as a reference for your team.

### Step 3: Add NPM Scripts to `package.json`
Merge the following scripts into your host project's `package.json` (see `scripts/samples/package.sample.json`):

```json
"scripts": {
  "cicd": "node scripts/run-cicd.js",
  "cicd:domain": "node scripts/run-cicd.js --mode=domain",
  "cicd:free": "node scripts/run-cicd.js --mode=free",
  "cicd:sync": "node scripts/run-cicd.js --sync-only",
  "cicd:dry": "node scripts/run-cicd.js --dry-run",
  "submodule:init": "git submodule update --init --recursive",
  "submodule:update": "git submodule update --remote --merge"
}
```

Now you can test your configuration immediately with a dry run:
```bash
npm run cicd:dry
```

---

## File Breakdown & In-Depth Configuration Reference

### 1. `.env.cicd` (Master Pipeline Environment)
Controls all runtime behavior, domain mode, target server credentials, and build options.

| Parameter | Possible Values | Default | Description |
| :--- | :--- | :--- | :--- |
| `PROJECT_TYPE` | `auto`, `containerized`, `non-containerized` | `auto` | Auto-detects project type or forces a supported runtime (`containerized` / `non-containerized`; more types planned). |
| `DEPLOY_ENV` | `dev`, `prod` | `dev` | **`dev`**: Uses `docker-compose.yml` with hot reloading & syncs dev envs.<br>**`prod`**: Uses `docker-compose.prod.yml` with optimized builds & updates container envs. |
| `DOMAIN_MODE` | `free`, `domain` | `free` | **`free`**: Generates wildcard DNS via `sslip.io` (`<subdomain>-<IP>.sslip.io`). No domain registration needed!<br>**`domain`**: Binds to your custom apex domain (`TARGET_DOMAIN`). |
| `TARGET_DOMAIN`| Domain name | `dunlin.io` | Root domain used when `DOMAIN_MODE=domain` (e.g. `dunlin.io`, `example.com`). |
| `SSL_EMAIL` | Email address | `admin@dunlin.io` | Email for Let's Encrypt / Certbot renewal notifications. |
| `SSH_HOST` | IPv4 address / Host | `3.86.15.220` | Public IP or DNS of the remote server. |
| `SSH_PORT` | Port number | `22` | SSH port on the remote server. |
| `SSH_USER` | Username | `ubuntu` | Remote user with `sudo` privileges. |
| `SSH_KEY_PATH` | File path | `phc-saas-dev.pem` | Path to the private SSH key file (`.pem` or `id_rsa`). |
| `SSH_PASS` | Password | `""` | Password if using password-based SSH instead of a key. |
| `REMOTE_DIR` | Absolute path | `/home/ubuntu/...` | Remote deployment folder on the server where the project runs. |
| `SSH_KEEP_ALIVE` | Milliseconds / Duration | `7200000` | SSH keep-alive interval (default `7200000` = 2hrs; supports `2h`, `120m`, `7200s`). |
| `SERVICES_FILE`| File path | `cicd.services.json` | Path to JSON file defining microservices and ports. |
| `CLEAN_DEPLOY` | `true`, `false` | `true` | When `true`, wipes existing remote code directory before extracting the new build. |
| `DOCKER_BUILD` | `true`, `false` | `true` | When `true`, passes `--build` to `docker compose up -d` to rebuild container images. |
| `QUICK_SYNC` | `true`, `false` | `false` | When `true`, uploads only modified files instead of full archive streaming. |
| `SETUP_SSL` | `true`, `false` | `true` | When `true`, generates Nginx reverse proxy configs and provisions Let's Encrypt SSL certificates. |
| `VERBOSE` | `true`, `false` | `false` | When `true`, displays detailed execution and SSH command output. |

---

### 2. `cicd.services.json` (Service & Port Discovery)
Defines each microservice in your stack, its exposed local port, subdomain routing, and Nginx reverse proxy settings.

```json
[
  {
    "service": "web",
    "name": "Storefront",
    "port": 3000,
    "subdomain": "saasphc",
    "isApex": false,
    "enabled": true
  },
  {
    "service": "api",
    "name": "Backend API",
    "port": 5000,
    "subdomain": "apiphc",
    "path": "/api",
    "clientMaxBodySize": "60M",
    "enabled": true
  }
]
```

#### Field Specifications:
- **`service`** *(string, required)*: Identifier matching the service name in `docker-compose.yml`.
- **`name`** *(string, optional)*: Friendly title shown in deployment logs and Nginx configs.
- **`port`** *(integer, required)*: Local host port where the container listens (`127.0.0.1:<port>`). Nginx proxies traffic here.
- **`subdomain`** *(string, required)*: Subdomain prefix under `TARGET_DOMAIN` or `sslip.io`.
- **`isApex`** *(boolean, optional, default: false)*: When `true`, also maps this service to the root apex domain (e.g. `https://dunlin.io` and `https://www.dunlin.io`).
- **`path`** *(string, optional)*: URL prefix appended to the public endpoint (e.g. `"/api"`). Not a filesystem path.
- **`clientMaxBodySize`** *(string, optional)*: Sets Nginx `client_max_body_size` for this service (e.g. `"60M"`, `"500M"`).
- **`enabled`** *(boolean, optional, default: true)*: Set to `false` to disable deployment and SSL routing for a service without removing it.
- **Non-containerized optional fields** (`PROJECT_TYPE=non-containerized`): `cwd` (service directory relative to repo root), `installCmd`, `buildCmd`, `startCmd`, `entry`, `serveDir`, `spa`, and `pm2Name`.

> [!TIP]
> **Zero-Config Alternative:** If `cicd.services.json` is not present, the orchestrator automatically inspects `docker-compose.yml`, extracting exposed ports and service names automatically!

---

### 3. `docker-compose.sample.yml` (Docker Compose Integration)
Shows how to align your Docker Compose stack with the CI/CD pipeline:
1. **Dynamic Port Parameterization:** Use `"${<PREFIX>_PORT:-<PORT>}:<PORT>"` (e.g. `"${WEB_PORT:-3000}:3000"`). The pipeline dynamically passes the correct port into PM2 and Docker.
2. **Environment File Injection:** Ingest environment variables via `env_file:` (e.g. `.env` or `env.docker`) rather than hardcoding hostnames.
3. **Persistent Volumes:** Persist upload directories (`uploads/`) and logs (`logs/`) across deployments.

---

### 4. `package.sample.json` (NPM Runner Scripts)
Provides the standard pipeline commands:

| Command | Purpose |
| :--- | :--- |
| `npm run cicd` | Executes the complete deployment pipeline using settings in `.env.cicd`. |
| `npm run cicd:dry` | Validates configuration and displays calculated URLs and port routing without deploying. |
| `npm run cicd:sync` | Updates local environment files to match domain mode without deploying. |
| `npm run cicd:domain` | Forces custom domain mode (`TARGET_DOMAIN`). |
| `npm run cicd:free` | Forces free wildcard DNS mode (`sslip.io`). |
| `npm run submodule:init` | Clones and checks out all submodule scripts if missing. |
| `npm run submodule:update` | Pulls the newest updates from `cicd.git`. |

---

### 5. CLI Flag Overrides
Any setting in `.env.cicd` can be overridden on-the-fly from the command line:

```bash
# Deploy to a different server IP:
npm run cicd -- --host=54.210.12.34

# Deploy in free wildcard mode with no clean wipe:
npm run cicd:free -- --no-clean

# Force production environment build:
npm run cicd -- --env=prod --build

# Override a specific service port:
npm run cicd -- --api-port=5050
```
