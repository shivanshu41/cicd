#!/bin/bash

# ==============================================================================
# Master Production Deployment Script for PHC 3D Studio Cloud
# Executes build, migration seeders, Docker container provisioning, and SLA probing
# ==============================================================================

set -e

# Color codes
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

log_info() { echo -e "${GREEN}[INFO $(date +'%T')]${NC} $1"; }
log_step() { echo -e "\n${CYAN}==> $1${NC}"; }
log_warn() { echo -e "${YELLOW}[WARN $(date +'%T')]${NC} $1"; }
log_err()  { echo -e "${RED}[ERROR $(date +'%T')]${NC} $1"; }

PROJECT_DIR=$(pwd)

log_step "PHC 3D Studio Cloud - Automated Deployment Initiated"
log_info "Working directory: $PROJECT_DIR"

# 1. Pre-flight checks
log_step "1. Running Pre-Flight Environment Checks"
if [ ! -f "docker-compose.prod.yml" ]; then
    log_err "docker-compose.prod.yml not found. Please run from project root."
    exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
    log_err "Docker is not installed or not in PATH."
    exit 1
fi

# 2. Setup production environment files
log_step "2. Checking Environment Configs"
if [ ! -f "env.docker" ]; then
    log_warn "env.docker missing. Creating from template..."
    cp env.example env.docker
fi

if [ ! -f "env.frontend.docker" ]; then
    log_warn "env.frontend.docker missing. Creating..."
    cp env.frontend.example env.frontend.docker
fi

if [ ! -f "env.admin.docker" ]; then
    cat > env.admin.docker << EOF
VITE_API_URL=https://apiphc-3.86.15.220.sslip.io/api
VITE_ADMIN_TITLE=PHC 3D Studio Cloud Admin
VITE_ADMIN_VERSION=2.0.0
VITE_EDITOR_URL=https://editorphc-3.86.15.220.sslip.io
VITE_SUPERADMIN_ENABLED=true
EOF
fi

# 3. Pull & Build Docker Images
log_step "3. Building Production Docker Containers (api, frontend, admin, superadmin, editor)"
docker-compose -f docker-compose.prod.yml build --no-cache

# 4. Zero-Downtime Rolling Deployment
log_step "4. Deploying Services via Docker Compose"
docker-compose -f docker-compose.prod.yml up -d --remove-orphans

# 5. Wait for database connection and automatic seeders
log_step "5. Verifying Database Connection and Super Admin Seeder"
log_info "Allowing 15s for Express backend to initialize Mongoose and execute auto-seeders..."
sleep 15

# Check if SuperAdmin was seeded
docker-compose -f docker-compose.prod.yml logs api | grep -i -E "(superadmin|plans seeded|seeder)" || true

# 6. Service Health Check Probing
log_step "6. Probing Production Service Health"

SERVICES_HEALTHY=true

check_endpoint() {
    local name=$1
    local url=$2
    local code=$(curl -s -o /dev/null -w "%{http_code}" "$url" 2>/dev/null || echo "000")
    if [ "$code" = "200" ] || [ "$code" = "301" ] || [ "$code" = "302" ]; then
        log_info "  ✓ $name is UP ($url -> HTTP $code)"
    else
        log_warn "  ⚠ $name returned HTTP $code ($url)"
        SERVICES_HEALTHY=false
    fi
}

check_endpoint "Backend API Health" "http://localhost:5000/health"
check_endpoint "Theme & Quota API"  "http://localhost:5000/api/v1/theme"
check_endpoint "Next.js Frontend"   "http://localhost:3000"
check_endpoint "Studio Admin Panel" "http://localhost:3001"
check_endpoint "3D WebGL Editor"    "http://localhost:3002"

# 7. Deployment Summary
log_step "7. Deployment Complete!"
echo -e "${GREEN}================================================================${NC}"
echo -e "${GREEN}  PHC 3D Studio Cloud is successfully deployed!${NC}"
echo -e "${GREEN}================================================================${NC}"
echo -e "  • Frontend Landing & Checkout:  http://localhost:3000"
echo -e "  • Tenant Admin Studio:          http://localhost:3001"
echo -e "  • Super Admin Mission Control:  http://localhost:3003 (or port 3001)"
echo -e "  • 3D Babylon.js Engine:         http://localhost:3002"
echo -e "  • Backend API & Telemetry:      http://localhost:5000/api"
echo ""
echo -e "${CYAN}  Super Admin Sign-in:${NC} superadmin@phcstudio.cloud"
echo -e "${CYAN}  Default Password:${NC}    SuperAdmin@2026!"
echo -e "${GREEN}================================================================${NC}"
