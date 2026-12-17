#!/bin/bash

# ==============================================================================
# Docker Setup & Deployment Script for PHC 3D Studio Cloud
# Automates container orchestration, environment validation, and service healthchecks
# ==============================================================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
PURPLE='\033[0;35m'
NC='\033[0m' # No Color

# Function to print colored output
print_status() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

print_header() {
    echo -e "${CYAN}=== $1 ===${NC}"
}

print_step() {
    echo -e "${BLUE}→ $1${NC}"
}

# Function to check if command exists
command_exists() {
    command -v "$1" >/dev/null 2>&1
}

# Function to check and install all server prerequisites (Docker, Node.js, PM2, utilities)
check_docker() {
    print_step "Checking and verifying server prerequisites (Docker, Node.js, PM2)..."
    
    # 1. Base tools
    local missing_base=""
    for cmd in curl ca-certificates gnupg tar gzip; do
        if ! command_exists "$cmd"; then
            missing_base="$missing_base $cmd"
        fi
    done
    if [ -n "$missing_base" ]; then
        print_warning "Missing base packages: $missing_base. Installing..."
        sudo apt-get update -y && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y curl wget git ca-certificates gnupg tar gzip
    fi

    # 2. Docker & Compose
    if ! command_exists docker; then
        print_warning "Docker is not installed. Installing Docker CE and Compose plugin..."
        local os_id=$(. /etc/os-release && echo "$ID")
        local codename=$(. /etc/os-release && echo "$VERSION_CODENAME")
        local docker_url="https://download.docker.com/linux/ubuntu"
        [ "$os_id" = "debian" ] && docker_url="https://download.docker.com/linux/debian"
        sudo apt-get update -y
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg
        sudo install -m 0755 -d /etc/apt/keyrings
        sudo curl -fsSL "$docker_url/gpg" -o /etc/apt/keyrings/docker.asc
        sudo chmod a+r /etc/apt/keyrings/docker.asc
        echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] $docker_url $codename stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
        sudo apt-get update -y
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
        sudo usermod -aG docker "$USER" 2>/dev/null || true
        sudo systemctl enable --now docker
        print_status "Docker and Compose plugin installed successfully."
    else
        if ! command_exists docker-compose && ! docker compose version >/dev/null 2>&1; then
            print_warning "Docker Compose is missing. Installing docker-compose-plugin..."
            sudo apt-get update -y && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-plugin 2>/dev/null || true
        fi
        sudo systemctl is-active --quiet docker || sudo systemctl start docker
        sudo usermod -aG docker "$USER" 2>/dev/null || true
    fi

    # 3. Node.js & npm (v20 LTS)
    if ! command_exists node || ! command_exists npm; then
        print_warning "Node.js / npm not found. Installing Node.js 20 LTS via NodeSource..."
        curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
        sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
        print_status "Node.js $(node -v) & npm $(npm -v) installed."
    else
        print_status "Node.js $(node -v) & npm $(npm -v) verified."
    fi

    # 4. PM2 Process Supervisor
    if ! command_exists pm2; then
        print_warning "PM2 is not installed. Installing PM2 globally via npm..."
        sudo npm install -g pm2 || npm install -g pm2
        print_status "PM2 $(pm2 -v) installed successfully."
    else
        print_status "PM2 $(pm2 -v) verified."
    fi

    # Check if Docker daemon is running
    if ! docker info >/dev/null 2>&1; then
        sudo systemctl start docker 2>/dev/null || true
        if ! docker info >/dev/null 2>&1; then
            print_error "Docker daemon is not running. Please check: sudo systemctl status docker"
            exit 1
        fi
    fi
    
    print_status "All prerequisites (Docker, Node.js, PM2) verified and ready."
}

# Function to setup environment
setup_environment() {
    print_step "Verifying 3D SaaS environment files..."
    
    if [ -f "scripts/setup-env.sh" ]; then
        chmod +x scripts/setup-env.sh
        ./scripts/setup-env.sh setup
    else
        if [ ! -f ".env" ] && [ -f "env.example" ]; then
            cp env.example .env
            print_status "Created .env from env.example"
        fi
        
        if [ ! -f "env.docker" ]; then
            print_warning "env.docker is missing. Please ensure env.docker is present."
        fi
    fi
}

# Function to build and start services
start_services() {
    local mode=${1:-"dev"}
    print_header "Starting PHC 3D Studio Containers ($mode mode)"
    
    if [ "$mode" = "prod" ]; then
        print_status "Building production containers before restart (zero-downtime build)..."
        docker-compose -f docker-compose.prod.yml build
        print_status "Deploying production stack via docker-compose.prod.yml..."
        docker-compose -f docker-compose.prod.yml up -d --remove-orphans
        
        print_status "Waiting for production containers to reach healthy state..."
        sleep 12
        docker-compose -f docker-compose.prod.yml ps
    else
        print_status "Building development containers before restart..."
        docker-compose build
        print_status "Deploying development stack..."
        docker-compose up -d --remove-orphans
        
        print_status "Waiting for development containers to boot..."
        sleep 8
        docker-compose ps
    fi
}

# Function to show service URLs
show_urls() {
    print_header "PHC 3D Studio Cloud Services"
    echo -e "${GREEN}1. SaaS Landing & Checkout:${NC}  http://localhost:3000"
    echo -e "${GREEN}2. Cloud 3D Admin Studio:${NC}     http://localhost:3001"
    echo -e "${PURPLE}3. Super Admin Mission Control:${NC} http://localhost:3003 (or port 3001/superadmin)"
    echo -e "${CYAN}4. 3D WebGL Customizer Editor:${NC} http://localhost:3002"
    echo -e "${BLUE}5. Backend API & Telemetry:${NC}   http://localhost:5000/api"
    echo ""
    echo -e "${YELLOW}Default Super Admin Credentials:${NC}"
    echo "  Email:    superadmin@phcstudio.cloud"
    echo "  Password: SuperAdmin@2026!"
    echo ""
}

# Function to show logs
show_logs() {
    print_header "Service Logs"
    echo "To inspect live logs, run:"
    echo "  docker-compose logs -f                    # All services"
    echo "  docker-compose logs -f api                # Backend & Quota Telemetry"
    echo "  docker-compose logs -f web                # Next.js Landing & Checkout"
    echo "  docker-compose logs -f admin              # Studio & Super Admin"
    echo "  docker-compose logs -f editor             # 3D Babylon.js Engine"
    echo ""
}

# Function to perform automated health checks
check_health() {
    print_header "Running Healthchecks"
    
    local api_health=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:5000/health 2>/dev/null || echo "failed")
    if [ "$api_health" = "200" ]; then
        print_status "Backend API Health: OK (HTTP 200)"
    else
        print_warning "Backend API Health: Pending (HTTP $api_health)"
    fi
    
    local telemetry_health=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:5000/api/v1/theme 2>/dev/null || echo "failed")
    if [ "$telemetry_health" = "200" ]; then
        print_status "Theme & Quota Engine: OK (HTTP 200)"
    else
        print_warning "Theme & Quota Engine: Pending (HTTP $telemetry_health)"
    fi
}

# Function to cleanup
cleanup() {
    print_step "Cleaning up Docker resources..."
    docker-compose down 2>/dev/null || true
    docker-compose -f docker-compose.prod.yml down 2>/dev/null || true
    docker image prune -f
    print_status "Cleanup completed."
}

# Main setup function
complete_setup() {
    print_header "PHC 3D Studio Cloud Docker Orchestrator"
    
    if [ ! -f "docker-compose.yml" ]; then
        print_error "Please run this script from the project root directory"
        exit 1
    fi
    
    check_docker
    setup_environment
    start_services "${1:-dev}"
    check_health
    show_urls
    show_logs
    
    print_status "PHC 3D Studio Cloud is online with 5GB Free Tier and Super Admin control!"
}

# Main script logic
case "${1:-setup}" in
    "setup")
        complete_setup "dev"
        ;;
    "prod")
        complete_setup "prod"
        ;;
    "start")
        start_services "dev"
        show_urls
        ;;
    "stop")
        print_header "Stopping Services"
        docker-compose down 2>/dev/null || true
        docker-compose -f docker-compose.prod.yml down 2>/dev/null || true
        print_status "All services stopped."
        ;;
    "restart")
        docker-compose restart
        show_urls
        ;;
    "logs")
        docker-compose logs -f
        ;;
    "status")
        docker-compose ps
        ;;
    "health")
        check_health
        ;;
    "cleanup")
        cleanup
        ;;
    *)
        echo "Usage: $0 {setup|prod|start|stop|restart|logs|status|health|cleanup}"
        exit 1
        ;;
esac
