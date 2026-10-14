#!/usr/bin/env node

/**
 * Environment Validation Script
 * Validates that all required environment variables are set and properly configured
 */

const fs = require('fs');
const path = require('path');

// Colors for console output
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m'
};

function colorize(color, text) {
  return `${colors[color]}${text}${colors.reset}`;
}

function log(level, message) {
  const timestamp = new Date().toISOString();
  const prefix = {
    info: colorize('blue', '[INFO]'),
    success: colorize('green', '[SUCCESS]'),
    warning: colorize('yellow', '[WARNING]'),
    error: colorize('red', '[ERROR]')
  }[level];
  
  console.log(`${prefix} ${message}`);
}

// Required environment variables for each service
const requiredEnvVars = {
  backend: [
    'JWT_SECRET',
    'STRIPE_SECRET_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_S3_BUCKET',
    'GOOGLE_CLIENT_SECRET'
  ],
  frontend: [
    'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
    'NEXT_PUBLIC_API_URL'
  ]
};

// Environment file paths
const envFiles = {
  backend: '.env',
  frontend: '.env.frontend'
};

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  
  const content = fs.readFileSync(filePath, 'utf8');
  const env = {};
  
  content.split('\n').forEach(line => {
    line = line.trim();
    if (line && !line.startsWith('#')) {
      const [key, ...valueParts] = line.split('=');
      if (key && valueParts.length > 0) {
        let val = valueParts.join('=').trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        } else {
          val = val.replace(/\s+#.*$/, '').trim();
        }
        env[key.trim()] = val;
      }
    }
  });
  
  return env;
}

function validateEnvVar(key, value, service) {
  const issues = [];
  
  // Check if variable is set
  if (!value) {
    issues.push('Not set');
    return issues;
  }
  
  // Check for placeholder values
  if (value.includes('your-') || value.includes('your_') || value === '') {
    issues.push('Contains placeholder value');
  }
  
  // Service-specific validations
  if (service === 'backend') {
    switch (key) {
      case 'JWT_SECRET':
        if (value.length < 32) {
          issues.push('Should be at least 32 characters long');
        }
        break;
      case 'STRIPE_SECRET_KEY':
        if (!value.startsWith('sk_')) {
          issues.push('Should start with "sk_"');
        }
        break;
      case 'AWS_ACCESS_KEY_ID':
        if (value.length < 16) {
          issues.push('Should be at least 16 characters long');
        }
        break;
      case 'AWS_SECRET_ACCESS_KEY':
        if (value.length < 40) {
          issues.push('Should be at least 40 characters long');
        }
        break;
    }
  } else if (service === 'frontend') {
    switch (key) {
      case 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY':
        if (!value.startsWith('pk_')) {
          issues.push('Should start with "pk_"');
        }
        break;
      case 'NEXT_PUBLIC_API_URL':
        if (!value.startsWith('http')) {
          issues.push('Should be a valid URL starting with http');
        }
        break;
    }
  }
  
  return issues;
}

function validateService(service) {
  const envFile = envFiles[service];
  const requiredVars = requiredEnvVars[service];
  
  log('info', `Validating ${service} environment (${envFile})`);
  
  const env = loadEnvFile(envFile);
  if (!env) {
    log('error', `Environment file ${envFile} not found`);
    return false;
  }
  
  let hasIssues = false;
  
  requiredVars.forEach(varName => {
    const value = env[varName];
    const issues = validateEnvVar(varName, value, service);
    
    if (issues.length === 0) {
      log('success', `✓ ${varName}`);
    } else {
      hasIssues = true;
      log('warning', `⚠ ${varName}: ${issues.join(', ')}`);
    }
  });
  
  return !hasIssues;
}

function generateSecureJWTSecret() {
  const crypto = require('crypto');
  return crypto.randomBytes(32).toString('base64');
}

function main() {
  console.log(colorize('cyan', '=== PHC Commerce Environment Validation ===\n'));
  
  let allValid = true;
  
  // Validate backend environment
  const backendValid = validateService('backend');
  allValid = allValid && backendValid;
  
  console.log('');
  
  // Validate frontend environment
  const frontendValid = validateService('frontend');
  allValid = allValid && frontendValid;
  
  console.log('');
  
  // Summary
  if (allValid) {
    log('success', 'All environment variables are properly configured!');
    process.exit(0);
  } else {
    log('error', 'Some environment variables need attention.');
    console.log('');
    log('info', 'To fix issues:');
    console.log('  1. Update the environment files with actual values');
    console.log('  2. Run the setup script: ./scripts/setup-env.sh');
    console.log('  3. Generate JWT secret: ./scripts/setup-env.sh jwt-secret');
    process.exit(1);
  }
}

// Handle command line arguments
if (process.argv.includes('--jwt-secret')) {
  console.log(colorize('green', 'Generated JWT Secret:'));
  console.log(generateSecureJWTSecret());
  process.exit(0);
}

if (process.argv.includes('--help')) {
  console.log('Environment Validation Script');
  console.log('');
  console.log('Usage:');
  console.log('  node scripts/validate-env.js           # Validate all environments');
  console.log('  node scripts/validate-env.js --jwt-secret  # Generate JWT secret');
  console.log('  node scripts/validate-env.js --help    # Show this help');
  process.exit(0);
}

main();
