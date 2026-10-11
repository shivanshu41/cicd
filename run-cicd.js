#!/usr/bin/env node

/**
 * ==============================================================================
 * PHC COMMERCE UNIFIED CI/CD PIPELINE ORCHESTRATOR
 * ==============================================================================
 *
 * OVERVIEW:
 * Reads deployment settings from `.env.cicd` (with CLI flag overrides) to:
 * 1. Synchronize all service endpoints (web, api, admin, editor) across Docker
 *    and app env files based on DOMAIN_MODE ('domain' vs 'free') and DEPLOY_ENV ('dev' vs 'prod').
 * 2. Upload source code / assets to the target server via SSH/SFTP (upload-to-server.js).
 * 3. Build & spin up the Docker Compose stack supervised by PM2 (start-server-pm2.js).
 * 4. Provision Nginx reverse proxy routing and Let's Encrypt SSL (setup-ssl-domain.js).
 *
 * USAGE:
 *   npm run cicd                     # Runs pipeline using .env.cicd defaults
 *   npm run cicd:domain              # Force domain mode (e.g. dunlin.io)
 *   npm run cicd:free                # Force free sslip.io mode
 *   npm run cicd -- --dry-run        # Preview configuration without deploying
 *   npm run cicd -- --sync-only      # Only synchronize environment files locally
 * ==============================================================================
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

// Terminal colors
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m'
};

function timestamp() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function log(prefix, msg, color = colors.cyan) {
  console.log(`${colors.dim}[${timestamp()}]${colors.reset} ${color}[${prefix}]${colors.reset} ${msg}`);
}

// Parse CLI Flags
function parseArgs() {
  const args = process.argv.slice(2);
  const flags = {};

  Object.keys(process.env).forEach(key => {
    if (key.startsWith('npm_config_')) {
      const flagName = key.replace('npm_config_', '').replace(/_/g, '-');
      flags[flagName] = process.env[key];
    }
  });

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') continue;
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-')) {
      const key = arg.slice(1);
      const next = args[i + 1];
      if (next && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

// Parse key-value env file
function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      env[key] = val;
    }
  }
  return env;
}

// Update specific keys in an env file while preserving comments and structure
function updateEnvFile(filePath, updates) {
  if (!fs.existsSync(filePath)) {
    // If file doesn't exist, create it with updates
    const lines = Object.entries(updates).map(([k, v]) => `${k}=${v}`);
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
    return;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const handledKeys = new Set();
  const updatedLines = [];

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      updatedLines.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        updatedLines.push(`${key}=${updates[key]}`);
        handledKeys.add(key);
      } else {
        updatedLines.push(line);
      }
    } else {
      updatedLines.push(line);
    }
  }

  // Append any keys that weren't present in the file
  for (const [key, val] of Object.entries(updates)) {
    if (!handledKeys.has(key)) {
      updatedLines.push(`${key}=${val}`);
    }
  }

  fs.writeFileSync(filePath, updatedLines.join('\n'), 'utf8');
}

// Run a child process and stream output
function runCommand(scriptName, args) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.resolve(ROOT_DIR, 'scripts', scriptName);
    log('RUN', `Executing: node scripts/${scriptName} ${args.join(' ')}`, colors.cyan);

    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: process.env
    });

    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Script scripts/${scriptName} exited with error code ${code}`));
      }
    });

    child.on('error', err => reject(err));
  });
}

// Dynamically discover all services defined in .env.cicd, process.env, and CLI flags
function getDiscoveredServices(env = {}, cliFlags = {}) {
  const serviceMap = new Map();

  const IGNORED_PREFIXES = new Set([
    'ssh', 'db', 'database', 'mongo', 'mongodb', 'redis', 'postgres', 'mysql',
    'rabbitmq', 'node', 'deploy', 'remote', 'target', 'domain', 'clean', 'quick',
    'docker', 'npm', 'pm2', 'ssl', 'certbot', 'git'
  ]);

  // Default known services (used as metadata defaults or fallback if no services defined)
  const standardDefaults = {
    web: { name: 'Storefront', subdomain: 'saasphc', port: 3000, isApex: true, clientMaxBodySize: null, path: '' },
    api: { name: 'Backend API', subdomain: 'apiphc', port: 5000, isApex: false, clientMaxBodySize: '60M', path: '/api' },
    admin: { name: 'Admin Portal', subdomain: 'adminphc', port: 3001, isApex: false, clientMaxBodySize: null, path: '' },
    editor: { name: '3D Editor', subdomain: 'editorphc', port: 3002, isApex: false, clientMaxBodySize: null, path: '' },
    superadmin: { name: 'Super Admin', subdomain: 'superadminphc', port: 3003, isApex: false, clientMaxBodySize: null, path: '' }
  };

  const explicitList = cliFlags.services || env.SERVICES || env.SERVICE_LIST;

  if (explicitList) {
    // 1. User explicitly provided SERVICES list (e.g. "web,api,docs" or "frontend:3000:app,backend:8000:api")
    explicitList.split(',').map(s => s.trim()).filter(Boolean).forEach(entry => {
      const parts = entry.split(':');
      const key = parts[0].trim().toLowerCase();
      const explicitPort = parts[1] ? parseInt(parts[1].trim(), 10) : null;
      const explicitSub = parts[2] ? parts[2].trim() : null;

      if (!IGNORED_PREFIXES.has(key)) {
        const standard = standardDefaults[key] || {};
        serviceMap.set(key, {
          key,
          name: standard.name || (key.charAt(0).toUpperCase() + key.slice(1)),
          subdomain: explicitSub || standard.subdomain || key,
          port: explicitPort || standard.port || 8080,
          isApex: standard.isApex !== undefined ? standard.isApex : (key === 'web' || key === 'frontend'),
          clientMaxBodySize: standard.clientMaxBodySize || null,
          path: standard.path || (key === 'api' ? '/api' : '')
        });
      }
    });
  } else {
    // 2. Discover from env keys: check if any <NAME>_PORT exists in env
    const envServiceKeys = new Set();
    Object.keys(env).forEach(rawKey => {
      const match = rawKey.match(/^([A-Z0-9_]+)_(PORT|SUBDOMAIN|ENABLED)$/i);
      if (match) {
        const key = match[1].toLowerCase();
        if (!IGNORED_PREFIXES.has(key)) {
          envServiceKeys.add(key);
        }
      }
    });

    // Also check CLI flags for any --<name>-port
    Object.keys(cliFlags).forEach(rawKey => {
      const match = rawKey.match(/^([a-z0-9_-]+)-(port|sub|subdomain|enabled)$/i);
      if (match) {
        const key = match[1].toLowerCase().replace(/_/g, '-');
        if (!IGNORED_PREFIXES.has(key)) {
          envServiceKeys.add(key);
        }
      }
    });

    if (envServiceKeys.size > 0) {
      // Discovered specific services from env/CLI!
      envServiceKeys.forEach(key => {
        const standard = standardDefaults[key] || {};
        serviceMap.set(key, {
          key,
          name: standard.name || (key.charAt(0).toUpperCase() + key.slice(1)),
          subdomain: standard.subdomain || key,
          port: standard.port || 8080,
          isApex: standard.isApex !== undefined ? standard.isApex : (key === 'web' || key === 'frontend'),
          clientMaxBodySize: standard.clientMaxBodySize || null,
          path: standard.path || (key === 'api' ? '/api' : '')
        });
      });
    } else {
      // No custom services detected anywhere, fall back to standard defaults
      Object.entries(standardDefaults).forEach(([key, def]) => {
        serviceMap.set(key, { key, ...def });
      });
    }

    // Also scan if any extra services were provided in CLI flags or env that weren't in the initial map
    Object.keys(env).forEach(rawKey => {
      const match = rawKey.match(/^([A-Z0-9_]+)_(PORT|SUBDOMAIN|ENABLED)$/i);
      if (match) {
        const key = match[1].toLowerCase();
        if (!IGNORED_PREFIXES.has(key) && !serviceMap.has(key)) {
          const standard = standardDefaults[key] || {};
          serviceMap.set(key, {
            key,
            name: standard.name || (key.charAt(0).toUpperCase() + key.slice(1)),
            subdomain: standard.subdomain || key,
            port: standard.port || 8080,
            isApex: standard.isApex || false,
            clientMaxBodySize: standard.clientMaxBodySize || null,
            path: standard.path || ''
          });
        }
      }
    });

    Object.keys(cliFlags).forEach(rawKey => {
      const match = rawKey.match(/^([a-z0-9_-]+)-(port|sub|subdomain|enabled)$/i);
      if (match) {
        const key = match[1].toLowerCase();
        if (!IGNORED_PREFIXES.has(key) && !serviceMap.has(key)) {
          const standard = standardDefaults[key] || {};
          serviceMap.set(key, {
            key,
            name: standard.name || (key.charAt(0).toUpperCase() + key.slice(1)),
            subdomain: standard.subdomain || key,
            port: standard.port || 8080,
            isApex: standard.isApex || false,
            clientMaxBodySize: standard.clientMaxBodySize || null,
            path: standard.path || ''
          });
        }
      }
    });
  }

  // Resolve final properties for each discovered service
  const resolved = [];
  for (const [key, def] of serviceMap.entries()) {
    const prefix = key.toUpperCase().replace(/-/g, '_');
    const flagKey = key.toLowerCase().replace(/_/g, '-');

    // Enabled check
    const cliEnabled = cliFlags[`${flagKey}-enabled`];
    const envEnabled = env[`${prefix}_ENABLED`];
    const enabled = cliEnabled !== undefined
      ? (cliEnabled === true || cliEnabled === 'true')
      : (envEnabled !== undefined ? envEnabled !== 'false' : true);

    // Subdomain check
    const subdomain = cliFlags[`${flagKey}-sub`] || cliFlags[`${flagKey}-subdomain`] || env[`${prefix}_SUBDOMAIN`] || def.subdomain || key;

    // Port check
    const rawPort = cliFlags[`${flagKey}-port`] || env[`${prefix}_PORT`] || def.port;
    const port = parseInt(rawPort, 10);

    // Apex check
    const cliApex = cliFlags[`${flagKey}-apex`] || cliFlags[`${flagKey}-is-apex`];
    const envApex = env[`${prefix}_IS_APEX`] || env[`${prefix}_APEX`];
    const isApex = cliApex !== undefined
      ? (cliApex === true || cliApex === 'true')
      : (envApex !== undefined ? (envApex === 'true' || envApex === true) : (def.isApex || false));

    // Path check
    const pathVal = cliFlags[`${flagKey}-path`] || env[`${prefix}_PATH`] || def.path || '';

    // Max body size check
    const clientMaxBodySize = cliFlags[`${flagKey}-body-size`] || env[`${prefix}_MAX_BODY_SIZE`] || def.clientMaxBodySize || null;

    resolved.push({
      key,
      prefix,
      name: def.name || (key.charAt(0).toUpperCase() + key.slice(1)),
      enabled,
      subdomain,
      port,
      path: pathVal,
      isApex,
      clientMaxBodySize
    });
  }

  return resolved;
}

async function main() {
  const cliFlags = parseArgs();
  const cicdEnv = parseEnvFile(path.resolve(ROOT_DIR, '.env.cicd'));

  const getConf = (cliKey, envKey, fallback) => {
    if (cliFlags[cliKey] !== undefined) return cliFlags[cliKey];
    if (process.env[envKey] !== undefined) return process.env[envKey];
    if (cicdEnv[envKey] !== undefined) return cicdEnv[envKey];
    return fallback;
  };

  // Determine Deployment Environment (dev vs prod)
  const rawEnv = getConf('env', 'DEPLOY_ENV', cicdEnv.NODE_ENV || 'dev').toLowerCase();
  const deployEnv = (rawEnv === 'prod' || rawEnv === 'production') ? 'prod' : 'dev';

  // Determine Domain Mode ('domain' vs 'free')
  let domainMode = 'domain';
  if (cliFlags['free-domain'] || cliFlags.free || cliFlags.mode === 'free' || getConf('mode', 'DOMAIN_MODE', '').toLowerCase() === 'free') {
    domainMode = 'free';
  } else if (cliFlags['target-domain'] || cliFlags.domain || cliFlags.mode === 'domain' || getConf('mode', 'DOMAIN_MODE', '').toLowerCase() === 'domain') {
    domainMode = 'domain';
  }

  // Target Server Credentials
  const sshHost = getConf('host', 'SSH_HOST', '3.86.15.220');
  const sshPort = parseInt(getConf('port', 'SSH_PORT', 22), 10);
  const sshUser = getConf('user', 'SSH_USER', 'ubuntu');
  const sshKey = getConf('key', 'SSH_KEY_PATH', 'phc-saas-dev.pem');
  const sshPass = getConf('pass', 'SSH_PASS', '');
  const remoteDir = getConf('dest', 'REMOTE_DIR', cicdEnv.SSH_DEST || `/home/${sshUser}/phc_commerce`);

  // Target Root Domain
  const targetDomain = getConf('target-domain', 'TARGET_DOMAIN', 'dunlin.io');
  const sslEmail = getConf('email', 'SSL_EMAIL', `admin@${targetDomain}`);

  // Dynamic Service Discovery from .env.cicd, process.env, and CLI
  const mergedEnv = { ...cicdEnv, ...process.env };
  const services = getDiscoveredServices(mergedEnv, cliFlags);
  const enabledServices = services.filter(s => s.enabled);

  // Calculate dynamic URLs for each enabled service
  enabledServices.forEach(s => {
    const servicePath = s.path || '';
    if (domainMode === 'free') {
      s.publicUrl = `https://${s.subdomain}-${sshHost}.sslip.io${servicePath}`;
    } else {
      const hostPart = (s.isApex && !cliFlags['no-apex']) ? targetDomain : `${s.subdomain}.${targetDomain}`;
      s.publicUrl = `https://${hostPart}${servicePath}`;
    }
  });

  const webSvc = services.find(s => s.key === 'web' || s.key === 'frontend' || s.key === 'app') || { port: 3000, publicUrl: '', enabled: false };
  const apiSvc = services.find(s => s.key === 'api' || s.key === 'backend' || s.key === 'server') || { port: 5000, publicUrl: '', enabled: false };
  const adminSvc = services.find(s => s.key === 'admin' || s.key === 'dashboard') || { port: 3001, publicUrl: '', enabled: false };
  const editorSvc = services.find(s => s.key === 'editor') || { port: 3002, publicUrl: '', enabled: false };
  const superadminSvc = services.find(s => s.key === 'superadmin') || { port: 3003, publicUrl: '', enabled: false };

  const webPort = webSvc.port;
  const apiPort = apiSvc.port;
  const adminPort = adminSvc.port;
  const editorPort = editorSvc.port;
  const superadminPort = superadminSvc.port;

  const storeUrl = webSvc.publicUrl;
  const apiUrl = apiSvc.publicUrl;
  const adminUrl = adminSvc.publicUrl;
  const editorUrl = editorSvc.publicUrl;
  const superadminUrl = superadminSvc.publicUrl;
  const apiBase = apiUrl ? apiUrl.replace(/\/api$/, '') : '';

  // Dynamic CORS Allowed Origins covering all enabled service domains + free sslip domains + localhost
  const corsSet = new Set();
  enabledServices.forEach(s => {
    corsSet.add(`https://${s.subdomain}.${targetDomain}`);
    corsSet.add(`https://${s.subdomain}-${sshHost}.sslip.io`);
    if (s.isApex) {
      corsSet.add(`https://${targetDomain}`);
      corsSet.add(`https://www.${targetDomain}`);
    }
    corsSet.add(`http://localhost:${s.port}`);
  });
  corsSet.add('http://localhost:3000');
  corsSet.add('http://localhost:5173');
  const allowedOrigins = Array.from(corsSet).join(',');

  // Execution switches
  const cleanDeploy = cliFlags.clean !== undefined ? (cliFlags.clean === true || cliFlags.clean === 'true') : (getConf('clean', 'CLEAN_DEPLOY', 'true') === 'true');
  const dockerBuild = cliFlags.build !== undefined ? (cliFlags.build === true || cliFlags.build === 'true') : (getConf('build', 'DOCKER_BUILD', 'true') === 'true');
  const quickSync = cliFlags.quick !== undefined ? (cliFlags.quick === true || cliFlags.quick === 'true') : (getConf('quick', 'QUICK_SYNC', 'false') === 'true');
  const setupSsl = cliFlags['skip-ssl'] ? false : (getConf('setup-ssl', 'SETUP_SSL', 'true') === 'true');
  const dryRun = cliFlags['dry-run'] === true || cliFlags['dry-run'] === 'true';
  const syncOnly = cliFlags['sync-only'] === true || cliFlags['sync-only'] === 'true';

  console.log(`\n${colors.cyan}${colors.bright}==============================================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}               DUNLIN CI/CD PIPELINE ORCHESTRATOR                             ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}==============================================================================${colors.reset}\n`);

  console.log(`  ${colors.bright}Deployment Target:${colors.reset}    ${sshUser}@${sshHost}:${sshPort}`);
  console.log(`  ${colors.bright}Remote Directory:${colors.reset}     ${remoteDir}`);
  console.log(`  ${colors.bright}Environment:${colors.reset}          ${colors.green}${deployEnv.toUpperCase()}${colors.reset} (${deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'})`);
  console.log(`  ${colors.bright}Domain Mode:${colors.reset}          ${colors.magenta}${domainMode.toUpperCase()}${colors.reset} (${domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain})`);
  console.log(`  ${colors.bright}Clean Deploy:${colors.reset}         ${cleanDeploy ? 'YES' : 'NO'}`);
  console.log(`  ${colors.bright}Docker Build:${colors.reset}         ${dockerBuild ? 'YES (--build)' : 'NO'}`);
  console.log(`  ${colors.bright}Provision SSL:${colors.reset}        ${setupSsl ? 'YES' : 'NO'}`);
  console.log(`\n  ${colors.bright}Dynamically Configured Services & Port Routing (${enabledServices.length} active):${colors.reset}`);
  enabledServices.forEach(s => {
    const icon = s.key === 'web' ? '🌐' : s.key === 'api' ? '⚙️ ' : s.key === 'admin' ? '📊' : s.key === 'editor' ? '🎨' : s.key === 'superadmin' ? '🛡️ ' : '📦';
    console.log(`    - ${icon} ${s.name.padEnd(16)}: ${colors.green}${s.publicUrl}${colors.reset} -> http://127.0.0.1:${s.port}`);
  });
  console.log('');

  if (dryRun) {
    log('DRY-RUN', 'Dry run enabled. No changes written to disk, no remote commands executed.', colors.yellow);
    return;
  }

  // ----------------------------------------------------------------------------
  // STEP 1: Synchronize Local Environment Files
  // ----------------------------------------------------------------------------
  log('SYNC', `Synchronizing environment files for ${deployEnv.toUpperCase()} deployment...`, colors.yellow);

  if (deployEnv === 'dev') {
    // 1. Root .env
    const rootEnvUpdates = {
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      ALLOWED_ORIGINS: allowedOrigins
    };
    enabledServices.forEach(s => {
      rootEnvUpdates[`${s.prefix}_PORT`] = s.port;
      rootEnvUpdates[`${s.prefix}_URL`] = s.publicUrl;
      if (s.isApex) rootEnvUpdates.PORT = s.port;
    });
    if (apiUrl) rootEnvUpdates.NEXT_PUBLIC_API_URL = apiUrl;
    if (adminUrl) rootEnvUpdates.NEXT_PUBLIC_ADMIN_URL = adminUrl;
    if (editorUrl) rootEnvUpdates.NEXT_PUBLIC_EDITOR_URL = editorUrl;
    updateEnvFile(path.resolve(ROOT_DIR, '.env'), rootEnvUpdates);

    // 2. phc_express/.env and phc_express/.env.dev
    const expressUpdates = {
      PORT: apiPort,
      API_PORT: apiPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      FRONTEND_URL: storeUrl,
      ADMIN_URL: adminUrl,
      SUPERADMIN_URL: superadminUrl,
      ALLOWED_ORIGINS: allowedOrigins
    };
    updateEnvFile(path.resolve(ROOT_DIR, 'phc_express', '.env'), expressUpdates);
    updateEnvFile(path.resolve(ROOT_DIR, 'phc_express', '.env.dev'), expressUpdates);

    // 3. phc_commerce_admin/.env
    updateEnvFile(path.resolve(ROOT_DIR, 'phc_commerce_admin', '.env'), {
      PORT: adminPort,
      VITE_API_URL: apiUrl,
      VITE_EDITOR_URL: editorUrl
    });

    // 4. 3d-editor-react/.env
    updateEnvFile(path.resolve(ROOT_DIR, '3d-editor-react', '.env'), {
      PORT: editorPort,
      REACT_APP_API_URL: apiBase,
      REACT_APP_ADMIN_URL: adminUrl,
      REACT_APP_STOREFRONT_URL: storeUrl
    });

    // 5. Docker container env files
    updateEnvFile(path.resolve(ROOT_DIR, 'env.docker'), {
      PORT: apiPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      FRONTEND_URL: storeUrl,
      ADMIN_URL: adminUrl,
      SUPERADMIN_URL: superadminUrl,
      ALLOWED_ORIGINS: allowedOrigins
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.frontend.docker'), {
      PORT: webPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      NEXT_PUBLIC_API_URL: apiUrl,
      NEXT_PUBLIC_ADMIN_URL: adminUrl,
      NEXT_PUBLIC_EDITOR_URL: editorUrl
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.admin.docker'), {
      PORT: adminPort,
      VITE_API_URL: apiUrl,
      VITE_EDITOR_URL: editorUrl
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.editor.docker'), {
      PORT: editorPort,
      REACT_APP_API_URL: apiBase,
      REACT_APP_ADMIN_URL: adminUrl,
      REACT_APP_STOREFRONT_URL: storeUrl
    });

    log('SYNC', `Dev environment files successfully updated to ${domainMode.toUpperCase()} mode!`, colors.green);
  } else {
    // Production: update docker env files without touching .env.production
    updateEnvFile(path.resolve(ROOT_DIR, 'env.docker'), {
      PORT: apiPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      FRONTEND_URL: storeUrl,
      ADMIN_URL: adminUrl,
      SUPERADMIN_URL: superadminUrl,
      ALLOWED_ORIGINS: allowedOrigins
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.frontend.docker'), {
      PORT: webPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      NEXT_PUBLIC_API_URL: apiUrl,
      NEXT_PUBLIC_ADMIN_URL: adminUrl,
      NEXT_PUBLIC_EDITOR_URL: editorUrl
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.admin.docker'), {
      PORT: adminPort,
      VITE_API_URL: apiUrl,
      VITE_EDITOR_URL: editorUrl
    });

    updateEnvFile(path.resolve(ROOT_DIR, 'env.editor.docker'), {
      PORT: editorPort,
      REACT_APP_API_URL: apiBase,
      REACT_APP_ADMIN_URL: adminUrl,
      REACT_APP_STOREFRONT_URL: storeUrl
    });

    log('SYNC', `Production docker environment files updated (preserved .env.production files).`, colors.green);
  }

  if (syncOnly) {
    log('SYNC', 'Sync-only requested. Skipping remote upload and deployment.', colors.green);
    return;
  }

  // ----------------------------------------------------------------------------
  // STEP 2: Upload Files to Target Server
  // ----------------------------------------------------------------------------
  if (!cliFlags['skip-upload']) {
    console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('STEP 2', `Uploading files to ${sshUser}@${sshHost}:${remoteDir}...`, colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    const uploadArgs = [
      `--host=${sshHost}`,
      `--user=${sshUser}`,
      `--port=${sshPort}`,
      `--dest=${remoteDir}`
    ];
    if (sshKey) uploadArgs.push(`--key=${sshKey}`);
    if (sshPass) uploadArgs.push(`--pass=${sshPass}`);
    if (cleanDeploy) uploadArgs.push('--clean');
    if (quickSync) uploadArgs.push('--quick');

    await runCommand('upload-to-server.js', uploadArgs);
  }

  // ----------------------------------------------------------------------------
  // STEP 3: Start Services via PM2 and Docker Compose
  // ----------------------------------------------------------------------------
  if (!cliFlags['skip-server']) {
    console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('STEP 3', `Starting PM2 & Docker Compose stack (${deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'})...`, colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    const serverArgs = [
      `--host=${sshHost}`,
      `--user=${sshUser}`,
      `--port=${sshPort}`,
      `--dest=${remoteDir}`,
      `--env=${deployEnv}`,
      `--file=${deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'}`
    ];
    if (sshKey) serverArgs.push(`--key=${sshKey}`);
    if (sshPass) serverArgs.push(`--pass=${sshPass}`);
    if (dockerBuild) serverArgs.push('--build');

    // Dynamically forward all discovered service ports to PM2 server manager
    enabledServices.forEach(s => {
      serverArgs.push(`--${s.key}-port=${s.port}`);
    });

    await runCommand('start-server-pm2.js', serverArgs);
  }

  // ----------------------------------------------------------------------------
  // STEP 4: Setup Nginx Reverse Proxy and SSL Certificates
  // ----------------------------------------------------------------------------
  if (setupSsl) {
    console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('STEP 4', `Configuring Nginx Reverse Proxy & SSL (${domainMode === 'free' ? 'free sslip.io' : targetDomain})...`, colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    const sslArgs = [
      `--host=${sshHost}`,
      `--user=${sshUser}`,
      `--port=${sshPort}`
    ];
    if (sshKey) sslArgs.push(`--key=${sshKey}`);
    if (sshPass) sslArgs.push(`--pass=${sshPass}`);

    if (domainMode === 'free') {
      sslArgs.push('--free-domain');
    } else {
      sslArgs.push(`--target-domain=${targetDomain}`);
      sslArgs.push(`--email=${sslEmail}`);
    }

    // Dynamically forward all discovered services to SSL & reverse proxy manager
    sslArgs.push(`--services=${enabledServices.map(s => s.key).join(',')}`);
    enabledServices.forEach(s => {
      sslArgs.push(`--${s.key}-port=${s.port}`);
      sslArgs.push(`--${s.key}-sub=${s.subdomain}`);
      sslArgs.push(`--${s.key}-enabled=true`);
      if (s.isApex) sslArgs.push(`--${s.key}-apex=true`);
      if (s.path) sslArgs.push(`--${s.key}-path=${s.path}`);
      if (s.clientMaxBodySize) sslArgs.push(`--${s.key}-body-size=${s.clientMaxBodySize}`);
    });

    await runCommand('setup-ssl-domain.js', sslArgs);
  }

  // ----------------------------------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------------------------------
  console.log(`\n${colors.green}${colors.bright}==============================================================================${colors.reset}`);
  console.log(`${colors.green}${colors.bright}             ✔ CI/CD DEPLOYMENT COMPLETED SUCCESSFULLY!                       ${colors.reset}`);
  console.log(`${colors.green}${colors.bright}==============================================================================${colors.reset}\n`);
  console.log(`  ${colors.bright}Deployed Environment:${colors.reset}  ${deployEnv.toUpperCase()}`);
  console.log(`  ${colors.bright}Deployed Mode:${colors.reset}         ${domainMode.toUpperCase()}`);
  console.log(`  ${colors.bright}Target Server:${colors.reset}         ${sshUser}@${sshHost}`);
  console.log(`\n  ${colors.bright}Active Service URLs & Host Ports (${enabledServices.length} total):${colors.reset}`);
  enabledServices.forEach(s => {
    const icon = s.key === 'web' ? '🌐' : s.key === 'api' ? '⚙️ ' : s.key === 'admin' ? '📊' : s.key === 'editor' ? '🎨' : s.key === 'superadmin' ? '🛡️ ' : '📦';
    console.log(`    - ${icon} ${s.name.padEnd(16)}: ${colors.cyan}${s.publicUrl}${colors.reset} (Port ${s.port})`);
  });
  console.log('');
}

main().catch(err => {
  console.error(`\n${colors.red}${colors.bright}✖ Pipeline Failed:${colors.reset} ${err.message}\n`);
  if (err.stack) {
    console.error(`${colors.dim}${err.stack}${colors.reset}\n`);
  }
  process.exit(1);
});
