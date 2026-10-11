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

  // Domain & Subdomain routing
  const targetDomain = getConf('target-domain', 'TARGET_DOMAIN', 'dunlin.io');
  const sslEmail = getConf('email', 'SSL_EMAIL', `admin@${targetDomain}`);

  const webEnabled = getConf('web-enabled', 'WEB_ENABLED', 'true') !== 'false';
  const webSub = getConf('web-sub', 'WEB_SUBDOMAIN', 'saasphc');
  const webPort = parseInt(getConf('web-port', 'WEB_PORT', 3000), 10);

  const apiEnabled = getConf('api-enabled', 'API_ENABLED', 'true') !== 'false';
  const apiSub = getConf('api-sub', 'API_SUBDOMAIN', 'apiphc');
  const apiPort = parseInt(getConf('api-port', 'API_PORT', 5000), 10);

  const adminEnabled = getConf('admin-enabled', 'ADMIN_ENABLED', 'true') !== 'false';
  const adminSub = getConf('admin-sub', 'ADMIN_SUBDOMAIN', 'adminphc');
  const adminPort = parseInt(getConf('admin-port', 'ADMIN_PORT', 3001), 10);

  const editorEnabled = getConf('editor-enabled', 'EDITOR_ENABLED', 'true') !== 'false';
  const editorSub = getConf('editor-sub', 'EDITOR_SUBDOMAIN', 'editorphc');
  const editorPort = parseInt(getConf('editor-port', 'EDITOR_PORT', 3002), 10);

  const superadminEnabled = getConf('superadmin-enabled', 'SUPERADMIN_ENABLED', 'true') !== 'false';
  const superadminSub = getConf('superadmin-sub', 'SUPERADMIN_SUBDOMAIN', 'superadminphc');
  const superadminPort = parseInt(getConf('superadmin-port', 'SUPERADMIN_PORT', 3003), 10);

  // Execution switches
  const cleanDeploy = cliFlags.clean !== undefined ? (cliFlags.clean === true || cliFlags.clean === 'true') : (getConf('clean', 'CLEAN_DEPLOY', 'true') === 'true');
  const dockerBuild = cliFlags.build !== undefined ? (cliFlags.build === true || cliFlags.build === 'true') : (getConf('build', 'DOCKER_BUILD', 'true') === 'true');
  const quickSync = cliFlags.quick !== undefined ? (cliFlags.quick === true || cliFlags.quick === 'true') : (getConf('quick', 'QUICK_SYNC', 'false') === 'true');
  const setupSsl = cliFlags['skip-ssl'] ? false : (getConf('setup-ssl', 'SETUP_SSL', 'true') === 'true');
  const dryRun = cliFlags['dry-run'] === true || cliFlags['dry-run'] === 'true';
  const syncOnly = cliFlags['sync-only'] === true || cliFlags['sync-only'] === 'true';

  // Calculate dynamic URLs
  let storeUrl, apiUrl, adminUrl, editorUrl, superadminUrl;
  if (domainMode === 'free') {
    storeUrl = `https://${webSub}-${sshHost}.sslip.io`;
    apiUrl = `https://${apiSub}-${sshHost}.sslip.io/api`;
    adminUrl = `https://${adminSub}-${sshHost}.sslip.io`;
    editorUrl = `https://${editorSub}-${sshHost}.sslip.io`;
    superadminUrl = `https://${superadminSub}-${sshHost}.sslip.io`;
  } else {
    storeUrl = `https://${webSub}.${targetDomain}`;
    apiUrl = `https://${apiSub}.${targetDomain}/api`;
    adminUrl = `https://${adminSub}.${targetDomain}`;
    editorUrl = `https://${editorSub}.${targetDomain}`;
    superadminUrl = `https://${superadminSub}.${targetDomain}`;
  }

  const apiBase = apiUrl.replace(/\/api$/, '');

  // Comprehensive CORS allowed origins covering both custom domain, free domain fallback, and localhost
  const allowedOrigins = [
    `https://${webSub}.${targetDomain}`,
    `https://${targetDomain}`,
    `https://www.${targetDomain}`,
    `https://${adminSub}.${targetDomain}`,
    `https://${editorSub}.${targetDomain}`,
    `https://${superadminSub}.${targetDomain}`,
    `https://${webSub}-${sshHost}.sslip.io`,
    `https://${adminSub}-${sshHost}.sslip.io`,
    `https://${editorSub}-${sshHost}.sslip.io`,
    `https://${superadminSub}-${sshHost}.sslip.io`,
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://localhost:3003',
    'http://localhost:5173'
  ].join(',');

  console.log(`\n${colors.cyan}${colors.bright}==============================================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}               PHC COMMERCE CI/CD PIPELINE ORCHESTRATOR                       ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}==============================================================================${colors.reset}\n`);

  console.log(`  ${colors.bright}Deployment Target:${colors.reset}    ${sshUser}@${sshHost}:${sshPort}`);
  console.log(`  ${colors.bright}Remote Directory:${colors.reset}     ${remoteDir}`);
  console.log(`  ${colors.bright}Environment:${colors.reset}          ${colors.green}${deployEnv.toUpperCase()}${colors.reset} (${deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'})`);
  console.log(`  ${colors.bright}Domain Mode:${colors.reset}          ${colors.magenta}${domainMode.toUpperCase()}${colors.reset} (${domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain})`);
  console.log(`  ${colors.bright}Clean Deploy:${colors.reset}         ${cleanDeploy ? 'YES' : 'NO'}`);
  console.log(`  ${colors.bright}Docker Build:${colors.reset}         ${dockerBuild ? 'YES (--build)' : 'NO'}`);
  console.log(`  ${colors.bright}Provision SSL:${colors.reset}        ${setupSsl ? 'YES' : 'NO'}`);
  console.log(`\n  ${colors.bright}Configured Services & Port Routing:${colors.reset}`);
  if (webEnabled)        console.log(`    - 🌐 Storefront:    ${colors.green}${storeUrl}${colors.reset} -> http://127.0.0.1:${webPort}`);
  if (apiEnabled)        console.log(`    - ⚙️  Backend API:   ${colors.green}${apiUrl}${colors.reset} -> http://127.0.0.1:${apiPort}`);
  if (adminEnabled)      console.log(`    - 📊 Admin Portal:  ${colors.green}${adminUrl}${colors.reset} -> http://127.0.0.1:${adminPort}`);
  if (editorEnabled)     console.log(`    - 🎨 3D Editor:     ${colors.green}${editorUrl}${colors.reset} -> http://127.0.0.1:${editorPort}`);
  if (superadminEnabled) console.log(`    - 🛡️  Super Admin:   ${colors.green}${superadminUrl}${colors.reset} -> http://127.0.0.1:${superadminPort}`);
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
    // 1. Root .env (dev frontend)
    updateEnvFile(path.resolve(ROOT_DIR, '.env'), {
      PORT: webPort,
      WEB_PORT: webPort,
      API_PORT: apiPort,
      ADMIN_PORT: adminPort,
      EDITOR_PORT: editorPort,
      SUPERADMIN_PORT: superadminPort,
      TARGET_DOMAIN: domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain,
      NEXT_PUBLIC_API_URL: apiUrl,
      NEXT_PUBLIC_ADMIN_URL: adminUrl,
      NEXT_PUBLIC_EDITOR_URL: editorUrl
    });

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
      `--file=${deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'}`,
      `--web-port=${webPort}`,
      `--api-port=${apiPort}`,
      `--admin-port=${adminPort}`,
      `--editor-port=${editorPort}`,
      `--superadmin-port=${superadminPort}`
    ];
    if (sshKey) serverArgs.push(`--key=${sshKey}`);
    if (sshPass) serverArgs.push(`--pass=${sshPass}`);
    if (dockerBuild) serverArgs.push('--build');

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
      `--port=${sshPort}`,
      `--web-enabled=${webEnabled}`,
      `--web-sub=${webSub}`,
      `--web-port=${webPort}`,
      `--api-enabled=${apiEnabled}`,
      `--api-sub=${apiSub}`,
      `--api-port=${apiPort}`,
      `--admin-enabled=${adminEnabled}`,
      `--admin-sub=${adminSub}`,
      `--admin-port=${adminPort}`,
      `--editor-enabled=${editorEnabled}`,
      `--editor-sub=${editorSub}`,
      `--editor-port=${editorPort}`,
      `--superadmin-enabled=${superadminEnabled}`,
      `--superadmin-sub=${superadminSub}`,
      `--superadmin-port=${superadminPort}`
    ];
    if (sshKey) sslArgs.push(`--key=${sshKey}`);
    if (sshPass) sslArgs.push(`--pass=${sshPass}`);

    if (domainMode === 'free') {
      sslArgs.push('--free-domain');
    } else {
      sslArgs.push(`--target-domain=${targetDomain}`);
      sslArgs.push(`--email=${sslEmail}`);
    }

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
  console.log(`\n  ${colors.bright}Active Service URLs & Host Ports:${colors.reset}`);
  if (webEnabled)        console.log(`    - 🌐 Storefront:   ${colors.cyan}${storeUrl}${colors.reset} (Port ${webPort})`);
  if (apiEnabled)        console.log(`    - ⚙️  Backend API:  ${colors.cyan}${apiUrl}${colors.reset} (Port ${apiPort})`);
  if (adminEnabled)      console.log(`    - 📊 Admin Portal: ${colors.cyan}${adminUrl}${colors.reset} (Port ${adminPort})`);
  if (editorEnabled)     console.log(`    - 🎨 3D Editor:    ${colors.cyan}${editorUrl}${colors.reset} (Port ${editorPort})`);
  if (superadminEnabled) console.log(`    - 🛡️  Super Admin:  ${colors.cyan}${superadminUrl}${colors.reset} (Port ${superadminPort})`);
  console.log('');
}

main().catch(err => {
  console.error(`\n${colors.red}${colors.bright}✖ Pipeline Failed:${colors.reset} ${err.message}\n`);
  if (err.stack) {
    console.error(`${colors.dim}${err.stack}${colors.reset}\n`);
  }
  process.exit(1);
});
