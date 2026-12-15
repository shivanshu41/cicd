#!/bin/bash

# ==============================================================================
# Environment Setup Script for PHC 3D Studio Cloud Docker
# Generates and validates environment files across all SaaS microservices
# ==============================================================================

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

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
    echo -e "${BLUE}=== $1 ===${NC}"
}

copy_env_file() {
    local source=$1
    local destination=$2
    
    if [ -f "$destination" ]; then
        print_warning "$destination already exists. Creating backup..."
        cp "$destination" "${destination}.backup.$(date +%Y%m%d_%H%M%S)"
    fi
    
    cp "$source" "$destination"
    print_status "Copied $source to $destination"
}

validate_env_file() {
    local env_file=$1
    shift
    local required_vars=("$@")
    
    print_status "Validating $env_file..."
    
    for var in "${required_vars[@]}"; do
        if ! grep -q "^${var}=" "$env_file" || grep -q "^${var}=$" "$env_file"; then
            print_warning "Variable $var needs to be configured in $env_file"
        fi
    done
}

# Main setup function
setup_environment() {
    print_header "PHC 3D Studio Cloud Environment Setup"
    
    if [ ! -f "docker-compose.yml" ]; then
        print_error "Please run this script from the project root directory"
        exit 1
    fi
    
    # Create .env files from examples if they don't exist
    if [ ! -f ".env" ] && [ -f "env.example" ]; then
        copy_env_file "env.example" ".env"
    fi
    
    if [ ! -f "env.docker" ] && [ -f "env.example" ]; then
        copy_env_file "env.example" "env.docker"
    fi
    
    if [ ! -f ".env.frontend" ] && [ -f "env.frontend.example" ]; then
        copy_env_file "env.frontend.example" ".env.frontend"
    fi
    
    # Backend environment validation
    backend_required_vars=(
        "MONGODB_URI"
        "SUPER_ADMIN_EMAIL"
        "SUPER_ADMIN_PASSWORD"
        "JWT_SECRET"
        "STRIPE_SECRET_KEY"
        "AWS_S3_BUCKET"
    )
    
    if [ -f ".env" ]; then
        validate_env_file ".env" "${backend_required_vars[@]}"
    fi
    
    # Frontend environment validation
    frontend_required_vars=(
        "NEXT_PUBLIC_API_URL"
        "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"
    )
    
    if [ -f ".env.frontend" ]; then
        validate_env_file ".env.frontend" "${frontend_required_vars[@]}"
    fi
    
    print_header "Setup Complete"
    print_status "3D SaaS Environment files verified!"
}

# Function to generate secure JWT secret
generate_jwt_secret() {
    print_status "Generating secure JWT secret..."
    openssl rand -base64 64 | tr -d "=+/" | cut -c1-32
}

# Function to create production environment
create_production_env() {
    print_header "Creating Production 3D SaaS Environment"
    
    JWT_SECRET=$(generate_jwt_secret)
    
    cat > .env.production << EOF
# Production 3D SaaS Environment
NODE_ENV=production
PORT=5000

# Database
MONGODB_URI=mongodb+srv://azimpanjwar_db_user:KhfTfmlNuFB0SO74@cluster0.ul7hi.mongodb.net/phc_commerce?retryWrites=true&w=majority&appName=Cluster0

# Super Admin Seed Credentials
SUPER_ADMIN_EMAIL=superadmin@phcstudio.cloud
SUPER_ADMIN_PASSWORD=SuperAdmin@2026!

# JWT
JWT_SECRET=$JWT_SECRET
JWT_EXPIRE=30d
EDITOR_JWT_SECRET=phc_editor_jwt_shared_secret_2026

# 3D Storage Quotas & PAYG Rates
FREE_STORAGE_LIMIT_MB=5120
STARTER_STORAGE_LIMIT_MB=25600
PRO_STORAGE_LIMIT_MB=102400
ENTERPRISE_STORAGE_LIMIT_MB=1048576

PAYG_STORAGE_RATE_PER_GB=0.05
PAYG_MODEL_RATE_PER_UNIT=0.10
PAYG_TEMPLATE_RATE_PER_UNIT=0.05
PAYG_SEAT_RATE_PER_UNIT=5.00

# CORS & Routing
FRONTEND_URL=https://saasphc-3.86.15.220.sslip.io
ADMIN_URL=https://adminphc-3.86.15.220.sslip.io
SUPERADMIN_URL=https://superadminphc-3.86.15.220.sslip.io
ALLOWED_ORIGINS=https://saasphc-3.86.15.220.sslip.io,https://adminphc-3.86.15.220.sslip.io,https://editorphc-3.86.15.220.sslip.io,https://superadminphc-3.86.15.220.sslip.io

# Stripe (Development / Live Mode)
STRIPE_SECRET_KEY=sk_test_51UmZrBGg6TPgMmN4voo81JJbE0gzOm9CZguv8GBbHCZwlj5wlLBScvUb79O6N24zryPu59pTkXojch9PhRiOkiBC00ZKxfzj2d
STRIPE_WEBHOOK_SECRET=whsec_your_production_webhook_secret

# AWS S3 Asset Acceleration
AWS_REGION=us-east-1
AWS_S3_BUCKET=phc-commerce
AWS_S3_PUBLIC_BASE=https://cdn.techneeqs.in
AWS_ACCESS_KEY_ID=AKIATWBJ2DGS5AXM6T4Q
AWS_SECRET_ACCESS_KEY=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
EOF

    cat > .env.frontend.production << EOF
# Frontend Production Environment
NODE_ENV=production
NEXT_TELEMETRY_DISABLED=1

NEXT_PUBLIC_API_URL=https://apiphc-3.86.15.220.sslip.io/api
NEXT_PUBLIC_ADMIN_URL=https://adminphc-3.86.15.220.sslip.io
NEXT_PUBLIC_EDITOR_URL=https://editorphc-3.86.15.220.sslip.io
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_51RsjfaBpf3TDgMOe9kFJ69KHVs5ymBqjf8Av81p52THZoqdZloxIqq5U9lNdSNBH9S7ll7WDF8eZfoSdJ1RFOcWo00iG3AIxc0
NEXT_PUBLIC_APP_NAME=PHC 3D Studio Cloud
NEXT_PUBLIC_APP_VERSION=2.0.0
EOF

    print_status "Production SaaS environment files created successfully."
}

case "${1:-setup}" in
    "setup")
        setup_environment
        ;;
    "production")
        create_production_env
        ;;
    "jwt-secret")
        generate_jwt_secret
        ;;
    *)
        echo "Usage: $0 {setup|production|jwt-secret}"
        exit 1
        ;;
esac
