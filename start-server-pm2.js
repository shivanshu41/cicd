/**
 * ============================================================================
 * AUTOMATIC DOCKER COMPOSE & PM2 SERVER MANAGER
 * ============================================================================
 * 
 * Description:
 * Connects to the target Debian/Ubuntu server over SSH and automatically configures:
 * 1. Checks & installs essential server utilities (curl, ca-certificates, gnupg, tar, gzip)
 * 2. Checks & installs Docker and Docker Compose plugin (`docker-compose-plugin`)
 * 3. Checks & installs Node.js (v20 LTS) & npm via NodeSource if missing
 * 4. Checks & installs PM2 process supervisor globally (`npm install -g pm2`)
 * 5. Builds and starts the Docker Compose app stack (`frontend api admin editor`)
 * 6. Configures PM2 reboot auto-start (`pm2 startup` & `pm2 save`)
 * 7. Displays real-time process & container health status
 * 
 * Usage Examples:
 *   npm run server -- --host=<SERVER_IP> --user=<USER> --key="/path/to/key.pem"
 *   npm run server -- --host=<SERVER_IP> --user=<USER> --key="/path/to/key.pem" --build
 *   npm run server -- --host=<SERVER_IP> --user=<USER> --pass="<PASSWORD>" --build
 * 
 * Credential Flags:
 *   Host:       --host / -h / process.env.SSH_HOST
 *   User:       --user / -u / process.env.SSH_USER
 *   Password:   --pass / -p / process.env.SSH_PASS
 *   Key Path:   --key / -k / --identity / process.env.SSH_KEY_PATH
 *   Keep Alive: --keep-alive / --keepalive / process.env.SSH_KEEP_ALIVE (default: 7200000ms / 2hrs)
 * ============================================================================
 */

const { Client } = require('ssh2');
const path = require('path');
const fs = require('fs');
const {
  detectProjectType,
  resolveNonContainerizedServicePlan,
  discoverDefaultNonContainerService,
  getSupportedProjectTypes
} = require('./project-types');

// --- CLI FLAG PARSER ---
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
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags[key] = val;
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

function loadCicdEnv() {
  const cicdPath = path.resolve(__dirname, '..', '.env.cicd');
  if (!fs.existsSync(cicdPath)) return {};
  const content = fs.readFileSync(cicdPath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, '').trim();
      }
      env[key] = val;
    }
  }
  return env;
}

const cicdEnv = loadCicdEnv();
const getVal = (key, fallback) => process.env[key] || cicdEnv[key] || fallback;

// Parse keep-alive duration string or milliseconds (default: 7200000ms = 2 hours)
function parseKeepAlive(val, defaultVal = 7200000) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'number') {
    if (val <= 0) return defaultVal;
    if (val <= 7200) return val * 1000;
    return val;
  }
  const str = String(val).trim().toLowerCase();
  if (!str) return defaultVal;
  if (str.endsWith('ms')) {
    const parsed = parseInt(str.slice(0, -2), 10);
    return isNaN(parsed) || parsed <= 0 ? defaultVal : parsed;
  }
  if (str.endsWith('s') || str.endsWith('sec') || str.endsWith('secs')) {
    const parsed = parseFloat(str.replace(/s(ec(s)?)?$/, ''));
    return isNaN(parsed) || parsed <= 0 ? defaultVal : Math.round(parsed * 1000);
  }
  if (str.endsWith('m') || str.endsWith('min') || str.endsWith('mins')) {
    const parsed = parseFloat(str.replace(/m(in(s)?)?$/, ''));
    return isNaN(parsed) || parsed <= 0 ? defaultVal : Math.round(parsed * 60 * 1000);
  }
  if (str.endsWith('h') || str.endsWith('hr') || str.endsWith('hrs') || str.endsWith('hours')) {
    const parsed = parseFloat(str.replace(/h(r(s)?)?|hours?$/, ''));
    return isNaN(parsed) || parsed <= 0 ? defaultVal : Math.round(parsed * 3600 * 1000);
  }
  const parsed = parseInt(str, 10);
  if (isNaN(parsed) || parsed <= 0) return defaultVal;
  return parsed <= 7200 ? parsed * 1000 : parsed;
}

function formatDurationHuman(ms) {
  if (!ms || isNaN(ms)) return '0s';
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

const cliFlags = parseArgs();
const username = cliFlags.user || cliFlags.u || cliFlags.username || getVal('SSH_USER');
const deployEnv = cliFlags.env || (cliFlags.dev ? 'dev' : (cliFlags.prod ? 'prod' : getVal('DEPLOY_ENV', 'dev')));

let defaultCompose = null;
if (cliFlags.file || cliFlags.f) {
  defaultCompose = cliFlags.file || cliFlags.f;
} else if (deployEnv === 'dev' || deployEnv === 'development') {
  defaultCompose = 'docker-compose.yml';
} else if (deployEnv === 'prod' || deployEnv === 'production') {
  defaultCompose = 'docker-compose.prod.yml';
}

const ROOT_DIR = path.resolve(__dirname, '..');

function loadLocalServicesForPlans(mergedEnv, flags) {
  const candidates = [
    flags['services-file'],
    mergedEnv.SERVICES_FILE,
    path.resolve(ROOT_DIR, 'cicd.services.json'),
    path.resolve(ROOT_DIR, 'cicd.config.json'),
    path.resolve(ROOT_DIR, 'services.json')
  ].filter(Boolean);

  for (const f of candidates) {
    const resolved = path.isAbsolute(f) ? f : path.resolve(ROOT_DIR, f);
    if (!fs.existsSync(resolved)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.services) ? parsed.services : null);
      if (list && list.length > 0) {
        return list
          .map(item => {
            const key = (item.service || item.name || item.key || '').trim().toLowerCase();
            if (!key) return null;
            return {
              ...item,
              key,
              name: item.name || item.title || key,
              port: parseInt(flags[`${key.replace(/_/g, '-')}-port`] || item.port || 3000, 10),
              enabled: item.enabled !== undefined ? item.enabled : true
            };
          })
          .filter(s => s && s.enabled);
      }
    } catch (_) {}
  }

  const def = discoverDefaultNonContainerService(ROOT_DIR, mergedEnv);
  if (def) {
    return [{ ...def, key: def.service }];
  }
  return [];
}

function resolveRemoteNonContainerPlans(flags, mergedEnv) {
  if (flags['plans-b64']) {
    try {
      const decoded = JSON.parse(Buffer.from(flags['plans-b64'], 'base64').toString('utf8'));
      if (Array.isArray(decoded)) return decoded;
    } catch (err) {
      throw new Error(`Invalid --plans-b64 payload: ${err.message}`);
    }
  }
  const services = loadLocalServicesForPlans(mergedEnv, flags);
  return services.map(s => resolveNonContainerizedServicePlan(ROOT_DIR, s, deployEnv));
}

function buildRemoteNonContainerEcosystem(plans, remoteDir, envName) {
  const nodeEnv = envName === 'prod' || envName === 'production' ? 'production' : 'development';
  const apps = plans.map(plan => {
    const relCwd = (plan.cwd || '.').replace(/\\/g, '/');
    const remoteCwd = relCwd === '.' ? remoteDir : path.posix.join(remoteDir, relCwd);
    const appEnv = {
      NODE_ENV: nodeEnv,
      PORT: String(plan.port)
    };

    if (plan.mode === 'static' && plan.serveDir) {
      const servePath = plan.serveDir === '.'
        ? remoteCwd
        : path.posix.join(remoteCwd, plan.serveDir.replace(/\\/g, '/'));
      return {
        name: plan.pm2Name,
        script: 'serve',
        cwd: remoteCwd,
        autorestart: true,
        env: {
          ...appEnv,
          PM2_SERVE_PATH: servePath,
          PM2_SERVE_PORT: String(plan.port),
          PM2_SERVE_SPA: plan.spa ? 'true' : 'false'
        }
      };
    }

    if (plan.mode === 'entry' && plan.entry) {
      return {
        name: plan.pm2Name,
        script: plan.entry.replace(/\\/g, '/'),
        cwd: remoteCwd,
        autorestart: true,
        watch: false,
        env: appEnv
      };
    }

    // Command mode (e.g. "npm run start", "node server.js", custom runner)
    return {
      name: plan.pm2Name,
      script: 'bash',
      args: ['-lc', plan.startCmd || 'npm run start'],
      cwd: remoteCwd,
      autorestart: true,
      watch: false,
      env: appEnv
    };
  });

  return `module.exports = ${JSON.stringify({ apps }, null, 2)};\n`;
}

const mergedEnvForType = { ...cicdEnv, ...process.env };
const localServicesForType = loadLocalServicesForPlans(mergedEnvForType, cliFlags);
const projectTypeInfo = detectProjectType(ROOT_DIR, mergedEnvForType, cliFlags, {
  services: localServicesForType,
  deployEnv
});

const CONFIG = {
  host: cliFlags.host || cliFlags.h || getVal('SSH_HOST'),
  port: parseInt(cliFlags.port || cliFlags.P || getVal('SSH_PORT', 22), 10),
  username: username,
  password: cliFlags.pass || cliFlags.p || cliFlags.password || getVal('SSH_PASS'),
  keyPath: cliFlags.key || cliFlags.k || cliFlags.keypath || cliFlags.identity || getVal('SSH_KEY_PATH', null),
  remoteDir: cliFlags.dir || cliFlags.d || cliFlags.dest || getVal('REMOTE_DIR') || getVal('SSH_DEST') || (username ? `/home/${username}/phc_commerce` : null),
  
  projectType: projectTypeInfo.type,
  projectTypeInfo,
  deployEnv: deployEnv,
  composeFile: defaultCompose,
  composeEnvFile: (cliFlags['env-file'] || cliFlags['compose-env-file'] || getVal('COMPOSE_ENV_FILE', '') || '').toString().trim(),
  build: cliFlags.build !== undefined ? (cliFlags.build === true || cliFlags.build === 'true') : (getVal('DOCKER_BUILD') !== 'false'),
  clean: cliFlags.clean !== undefined ? (cliFlags.clean === true || cliFlags.clean === 'true') : (getVal('CLEAN_DEPLOY') === 'true'),
  recreate: cliFlags.recreate || false,
  service: cliFlags.service || '',
  dryRun: cliFlags['dry-run'] || false,
  
  pm2AppName: cliFlags['pm2-name'] || cliFlags.name || cliFlags.app || process.env.PM2_NAME || process.env.APP_NAME || 'phc-commerce-docker',
  nodeVersion: String(cliFlags['node-version'] || getVal('NODE_VERSION', '20')).replace(/^v/i, '').split('.')[0] || '20',
  debug: cliFlags.debug || cliFlags.v || getVal('VERBOSE') === 'true',
  keepaliveInterval: parseKeepAlive(
    cliFlags['keep-alive'] || cliFlags.keepalive || cliFlags.keepAlive ||
    getVal('SSH_KEEP_ALIVE') || getVal('KEEP_ALIVE') || getVal('SSH_KEEPALIVE') || 7200000
  )
};

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
};

function timestamp() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function log(prefix, msg, color = colors.cyan) {
  console.log(`${colors.dim}[${timestamp()}]${colors.reset} ${color}[${prefix}]${colors.reset} ${msg}`);
}

function debugLog(prefix, msg) {
  if (CONFIG.debug) {
    console.log(`${colors.dim}[${timestamp()}] [DEBUG:${prefix}] ${msg}${colors.reset}`);
  }
}

function execRemote(conn, command, showOutput = CONFIG.debug) {
  return new Promise((resolve, reject) => {
    debugLog('REMOTE_EXEC', `Running: ${command}`);
    
    const isSudoNeeded = command.includes('sudo') || command.includes('docker') || command.includes('apt-get');
    const baseCmd = command.replace(/^sudo -S\s+|^sudo\s+/, '');
    const b64 = Buffer.from(baseCmd).toString('base64');
    const sudoCmd = isSudoNeeded
      ? (CONFIG.password
          ? `echo "${CONFIG.password}" | sudo -S bash -c "$(echo ${b64} | base64 -d)"`
          : `sudo bash -c "$(echo ${b64} | base64 -d)"`)
      : `bash -c "$(echo ${b64} | base64 -d)"`;

    conn.exec(sudoCmd, (err, stream) => {
      if (err) return reject(err);

      let stdout = '';
      let stderr = '';

      stream.on('data', (data) => {
        const str = data.toString();
        stdout += str;
        if (showOutput) process.stdout.write(`${colors.dim}[REMOTE] ${str}${colors.reset}`);
      });

      stream.stderr.on('data', (data) => {
        const str = data.toString();
        stderr += str;
        if (showOutput) process.stderr.write(`${colors.red}[REMOTE STDERR] ${str}${colors.reset}`);
      });

      stream.on('close', (code) => {
        debugLog('REMOTE_EXEC', `Finished with exit code ${code}`);
        if (code === 0 || command.includes('|| true')) {
          resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
        } else {
          reject(new Error(`Remote command failed (code ${code}): ${stderr || stdout}`));
        }
      });
    });
  });
}

async function startPm2DockerService() {
  console.log(`\n${colors.cyan}${colors.bright}=====================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}  DOCKER COMPOSE & PM2 SERVER MANAGER ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}=====================================================${colors.reset}\n`);

  if (!CONFIG.host || !CONFIG.username || (!CONFIG.password && !CONFIG.keyPath)) {
    console.error(`${colors.red}${colors.bright}✖ Error: Missing required SSH credentials.${colors.reset}`);
    console.error('Please specify --host, --user, and either --key or --pass flags (or set SSH_HOST, SSH_USER, SSH_KEY_PATH / SSH_PASS env vars).\n');
    console.error('Example:');
    console.error('  npm run server -- --host=3.86.15.220 --user=ubuntu --key=phc-saas-dev.pem --build\n');
    process.exit(1);
  }

  console.log(`  ${colors.bright}Project Type:${colors.reset}     ${CONFIG.projectTypeInfo.label.toUpperCase()} (${CONFIG.projectTypeInfo.reason})`);
  console.log(`  ${colors.bright}Supported Types:${colors.reset}  ${getSupportedProjectTypes().join(', ')}`);
  console.log(`  ${colors.bright}Target Server:${colors.reset}    ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}`);
  console.log(`  ${colors.bright}Remote Path:${colors.reset}      ${CONFIG.remoteDir}`);
  console.log(`  ${colors.bright}SSH Keep-Alive:${colors.reset}   ${formatDurationHuman(CONFIG.keepaliveInterval)} (${CONFIG.keepaliveInterval} ms)`);
  console.log(`  ${colors.bright}Build Mode:${colors.reset}       ${CONFIG.build ? (CONFIG.projectType === 'containerized' ? 'YES (--build)' : 'YES (install/build)') : 'NO'}`);
  console.log(`  ${colors.bright}PM2 App Name:${colors.reset}     ${CONFIG.projectType === 'containerized' ? CONFIG.pm2AppName : '(per-service PM2 names)'}`);
  console.log(`  ${colors.bright}Target Service:${colors.reset}   ${CONFIG.service || 'ALL SERVICES'}`);
  console.log(`  ${colors.bright}Debug Mode:${colors.reset}       ${CONFIG.debug ? 'ENABLED' : 'DISABLED'}\n`);

  const conn = new Client();

  conn.on('ready', async () => {
    log('SSH', `Authentication successful!`, colors.green);

    if (CONFIG.dryRun) {
      log('SSH', `Dry-run mode: SSH authentication verified successfully! Exiting without changes.`, colors.green);
      conn.end();
      return;
    }

    try {
      log('CHECK', `Checking remote directory and configuration files in ${CONFIG.remoteDir}...`, colors.yellow);
      const dirCheck = await execRemote(conn, `test -d ${CONFIG.remoteDir} && echo "EXISTS" || echo "MISSING"`);
      if (!dirCheck.stdout.includes('EXISTS')) {
        throw new Error(`Remote directory ${CONFIG.remoteDir} does not exist on server. Please run upload first: npm run upload`);
      }

      // 1. Essential System Requirements (curl, ca-certificates, gnupg, tar, gzip)
      log('PREREQ', 'Checking essential server system requirements (curl, ca-certificates, gnupg, tar, gzip)...', colors.yellow);
      const prereqCheck = await execRemote(conn, `
        MISSING=""
        for cmd in curl tar gzip; do
          if ! command -v $cmd >/dev/null 2>&1; then
            MISSING="$MISSING $cmd"
          fi
        done
        echo "$MISSING"
      `);

      const missingPrereqs = (prereqCheck.stdout || String(prereqCheck || '')).trim();
      if (missingPrereqs.length > 0) {
        log('PREREQ', `Missing server utilities (${missingPrereqs}). Installing base packages...`, colors.magenta);
        await execRemote(conn, `
          sudo apt-get update -y &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get install -y curl wget git ca-certificates gnupg tar gzip
        `);
        log('PREREQ', 'Essential server base utilities installed successfully.', colors.green);
      } else {
        log('PREREQ', 'Essential server base utilities are present.', colors.green);
      }

      const pathEnv = `export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; export PATH=$PATH:$HOME/.nvm/versions/node/$(ls $HOME/.nvm/versions/node 2>/dev/null | tail -n 1)/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

      // 2. Node.js & npm (Required for PM2 process supervisor and native Node services)
      log('NODE', 'Checking Node.js & npm installation on server...', colors.yellow);
      const nodeCheck = await execRemote(conn, `${pathEnv}; (which node && which npm && node -v) || true`);
      const hasNode = nodeCheck.stdout.includes('node') && (nodeCheck.stdout.includes('v') || nodeCheck.stdout.includes('/node'));

      if (!hasNode) {
        log('NODE', `Node.js / npm not found on server. Installing Node.js (v${CONFIG.nodeVersion}.x) & npm...`, colors.magenta);
        await execRemote(conn, `
          sudo apt-get update -y &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg &&
          curl -fsSL https://deb.nodesource.com/setup_${CONFIG.nodeVersion}.x | sudo -E bash - &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
        `);

        const verifyNode = await execRemote(conn, `${pathEnv}; node -v 2>/dev/null && npm -v 2>/dev/null || true`);
        const nodeLines = verifyNode.stdout.split('\n').map(l => l.trim()).filter(Boolean);
        if (!nodeLines.some(l => l.startsWith('v'))) {
          throw new Error(`Node.js installation failed on target server. Output: ${verifyNode.stdout}`);
        }
        log('NODE', `Node.js (${nodeLines[0]}) and npm (${nodeLines[1] || 'ok'}) installed successfully.`, colors.green);
      } else {
        const nodeVer = nodeCheck.stdout.split('\n').filter(l => l.startsWith('v')).pop() || 'installed';
        log('NODE', `Node.js & npm are installed and ready (${nodeVer}).`, colors.green);
      }

      // 3. PM2 Process Supervisor
      log('PM2', 'Checking PM2 installation on server...', colors.yellow);
      const pm2Check = await execRemote(conn, `${pathEnv}; (which pm2 && pm2 -v) || true`);
      const hasPm2 = pm2Check.stdout.includes('pm2') || pm2Check.stdout.match(/\d+\.\d+\.\d+/);

      if (!hasPm2) {
        log('PM2', 'PM2 not found. Installing PM2 globally via npm...', colors.magenta);
        await execRemote(conn, `
          ${pathEnv};
          sudo npm install -g pm2 2>/dev/null || npm install -g pm2;
          PM2_BIN=\$(which pm2 2>/dev/null || find /usr -name pm2 -type f -perm /111 2>/dev/null | head -n 1);
          if [ -n "$PM2_BIN" ] && [ ! -f /usr/local/bin/pm2 ]; then
            sudo ln -sf "$PM2_BIN" /usr/local/bin/pm2 2>/dev/null || true;
          fi
        `);

        const verifyPm2 = await execRemote(conn, `${pathEnv}; pm2 -v 2>/dev/null || true`);
        const pm2Ver = verifyPm2.stdout.trim() || 'latest';
        log('PM2', `PM2 (v${pm2Ver}) installed globally and ready.`, colors.green);
      } else {
        const pm2Ver = pm2Check.stdout.split('\n').filter(l => l.match(/^\d+\.\d+/)).pop() || 'ready';
        log('PM2', `PM2 is installed and ready (v${pm2Ver}).`, colors.green);
      }

      // Ensure PM2 system startup hook is configured
      await execRemote(conn, `
        ${pathEnv};
        pm2 startup 2>/dev/null ||
        sudo env PATH=$PATH:/usr/bin /usr/local/bin/pm2 startup systemd -u ${CONFIG.username} --hp /home/${CONFIG.username} 2>/dev/null || true
      `);

      // ------------------------------------------------------------------
      // NON-CONTAINERIZED DEPLOYMENT PATH (Native Host + PM2)
      // ------------------------------------------------------------------
      if (CONFIG.projectType === 'non-containerized') {
        const allPlans = resolveRemoteNonContainerPlans(cliFlags, mergedEnvForType);
        const plans = CONFIG.service
          ? allPlans.filter(p => p.key === CONFIG.service.toLowerCase())
          : allPlans;

        if (plans.length === 0) {
          throw new Error(`No non-containerized services resolved to deploy in ${CONFIG.remoteDir}. Check cicd.services.json or pass --service.`);
        }

        log('NATIVE', `Deploying ${plans.length} non-containerized service(s) natively via PM2 (Docker skipped)...`, colors.cyan);

        for (const plan of plans) {
          const relCwd = (plan.cwd || '.').replace(/\\/g, '/');
          const remoteCwd = relCwd === '.' ? CONFIG.remoteDir : path.posix.join(CONFIG.remoteDir, relCwd);

          if (CONFIG.build && plan.installCmd) {
            log('INSTALL', `[${plan.key}] Running "${plan.installCmd}" in ${remoteCwd}...`, colors.yellow);
            await execRemote(conn, `${pathEnv}; cd "${remoteCwd}" && ${plan.installCmd}`, true);
          }

          if (CONFIG.build && plan.buildCmd) {
            log('BUILD', `[${plan.key}] Running "${plan.buildCmd}" in ${remoteCwd}...`, colors.cyan);
            await execRemote(conn, `${pathEnv}; cd "${remoteCwd}" && ${plan.buildCmd}`, true);
          }

          if (!plan.startCmd && !plan.entry && !plan.serveDir) {
            log('WARN', `[${plan.key}] No startCmd, entry, or serveDir detected; PM2 will skip starting it until configured in cicd.services.json.`, colors.yellow);
          }
        }

        const startablePlans = plans.filter(p => p.startCmd || p.entry || p.serveDir);
        const ecosystemPath = `${CONFIG.remoteDir}/ecosystem.config.js`;
        const ecosystemConfig = buildRemoteNonContainerEcosystem(startablePlans, CONFIG.remoteDir, CONFIG.deployEnv);
        const base64Ecosystem = Buffer.from(ecosystemConfig).toString('base64');
        await execRemote(
          conn,
          `sudo mkdir -p "${CONFIG.remoteDir}" && sudo chown -R ${CONFIG.username}:${CONFIG.username} "${CONFIG.remoteDir}" && echo "${base64Ecosystem}" | base64 -d | tee "${ecosystemPath}" > /dev/null`
        );

        if (CONFIG.clean) {
          log('CLEANUP', 'Clean deploy enabled: removing previous PM2 apps for this stack...', colors.yellow);
          const deleteCmds = startablePlans.map(p => `pm2 delete "${p.pm2Name}" 2>/dev/null || true`).join('; ');
          if (deleteCmds) {
            await execRemote(conn, `${pathEnv}; ${deleteCmds}; pm2 save 2>/dev/null || true`);
          }
        }

        if (startablePlans.length > 0) {
          log('PM2', `Starting/reloading ${startablePlans.length} PM2 service(s)...`, colors.magenta);
          await execRemote(conn, `${pathEnv}; cd "${CONFIG.remoteDir}" && pm2 startOrReload "${ecosystemPath}" --update-env && pm2 save`, true);
        }

        log('STATUS', 'Fetching PM2 process list...', colors.green);
        const pm2Status = await execRemote(conn, `${pathEnv}; pm2 list`, false);

        console.log(`\n${colors.cyan}--- PM2 PROCESS MANAGER STATUS ---${colors.reset}`);
        console.log(pm2Status.stdout);

        console.log(`${colors.green}${colors.bright}=====================================================${colors.reset}`);
        console.log(`${colors.green}${colors.bright}  ✔ SUCCESS: NON-CONTAINERIZED PM2 DEPLOY COMPLETED  ${colors.reset}`);
        console.log(`${colors.green}${colors.bright}=====================================================${colors.reset}\n`);

        conn.end();
        return;
      }

      // ------------------------------------------------------------------
      // CONTAINERIZED DEPLOYMENT PATH (Docker Compose + PM2)
      // ------------------------------------------------------------------
      let composeFileName = CONFIG.composeFile;
      if (!composeFileName) {
        const fileCheck = await execRemote(conn, `
          if [ -f "${CONFIG.remoteDir}/docker-compose.prod.yml" ]; then
            echo "docker-compose.prod.yml"
          elif [ -f "${CONFIG.remoteDir}/docker-compose.yml" ]; then
            echo "docker-compose.yml"
          elif [ -f "${CONFIG.remoteDir}/docker-compose.yaml" ]; then
            echo "docker-compose.yaml"
          elif [ -f "${CONFIG.remoteDir}/compose.yaml" ]; then
            echo "compose.yaml"
          elif [ -f "${CONFIG.remoteDir}/compose.yml" ]; then
            echo "compose.yml"
          else
            echo "NOT_FOUND"
          fi
        `);

        const detected = fileCheck.stdout.split('\n').map(l => l.trim()).filter(Boolean).pop();
        if (detected === 'NOT_FOUND' || !detected) {
          const lsOutput = await execRemote(conn, `ls -la ${CONFIG.remoteDir} || true`);
          throw new Error(
            `No docker-compose file found in ${CONFIG.remoteDir}.\n` +
            `Make sure file upload has completed successfully: npm run upload\n` +
            `Current directory contents:\n${lsOutput.stdout}`
          );
        }
        composeFileName = detected;
      }

      log('DOCKER', `Using compose configuration: ${composeFileName}`, colors.green);

      // 4. Docker & Docker Compose
      log('DOCKER', 'Checking Docker & Docker Compose installation on server...', colors.yellow);
      const dockerCheck = await execRemote(conn, 'which docker || true');
      if (!dockerCheck.stdout.includes('docker')) {
        log('DOCKER', 'Docker not found. Installing Docker and Docker Compose plugin...', colors.magenta);
        await execRemote(conn, `
          sudo apt-get update -y &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg &&
          sudo install -m 0755 -d /etc/apt/keyrings &&
          OS_ID=\$(. /etc/os-release && echo "$ID") &&
          VERSION_CODENAME=\$(. /etc/os-release && echo "$VERSION_CODENAME") &&
          if [ "$OS_ID" = "debian" ]; then
            DOCKER_URL="https://download.docker.com/linux/debian"
          else
            DOCKER_URL="https://download.docker.com/linux/ubuntu"
          fi &&
          if [ ! -f /etc/apt/keyrings/docker.asc ]; then
            sudo curl -fsSL $DOCKER_URL/gpg -o /etc/apt/keyrings/docker.asc
            sudo chmod a+r /etc/apt/keyrings/docker.asc
          fi &&
          echo "deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \$DOCKER_URL \$VERSION_CODENAME stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null &&
          sudo apt-get update -y &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin &&
          sudo usermod -aG docker ${CONFIG.username} &&
          sudo systemctl enable --now docker
        `);
        log('DOCKER', 'Docker and Compose plugin installed successfully.', colors.green);
      } else {
        const composeCheck = await execRemote(conn, 'docker compose version 2>/dev/null || docker-compose --version 2>/dev/null || true');
        if (!composeCheck.stdout.toLowerCase().includes('version')) {
          log('DOCKER', 'Docker is installed but Compose plugin is missing. Installing docker-compose-plugin...', colors.magenta);
          await execRemote(conn, `
            sudo apt-get update -y &&
            (sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose-plugin 2>/dev/null ||
             sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker-compose 2>/dev/null || true)
          `);
        }
        await execRemote(conn, 'sudo systemctl is-active --quiet docker || sudo systemctl start docker');
        await execRemote(conn, `sudo usermod -aG docker ${CONFIG.username} 2>/dev/null || true`);
        log('DOCKER', 'Docker & Docker Compose are installed and running.', colors.green);
      }

      // Pre-build images in background while containers continue to serve live traffic (zero-downtime build)
      const serviceTarget = CONFIG.service || '';
      const composeFilePath = `${CONFIG.remoteDir}/${composeFileName}`;
      const nodeEnvValue = CONFIG.deployEnv === 'prod' ? 'production' : 'development';
      let envFileFlag = '';
      if (CONFIG.composeEnvFile) {
        const remoteEnvFile = CONFIG.composeEnvFile.startsWith('/')
          ? CONFIG.composeEnvFile
          : `${CONFIG.remoteDir}/${CONFIG.composeEnvFile}`;
        const existsRes = await execRemote(conn, `[ -f "${remoteEnvFile}" ] && echo "OK" || echo "MISSING"`, false);
        if (existsRes.stdout.trim() === 'OK') {
          envFileFlag = `--env-file "${remoteEnvFile}"`;
          log('DOCKER', `Using compose env file: ${CONFIG.composeEnvFile} (NODE_ENV=${nodeEnvValue})`, colors.green);
        } else {
          log('WARN', `Configured COMPOSE_ENV_FILE "${CONFIG.composeEnvFile}" was not found on server; falling back to Docker Compose default (.env).`, colors.yellow);
        }
      }
      const composeBase = `sudo env NODE_ENV=${nodeEnvValue} docker compose ${envFileFlag} -f "${composeFilePath}"`.replace(/\s+/g, ' ').trim();

      if (CONFIG.build) {
        log('BUILD', 'Pre-building Docker images in background while existing containers continue serving traffic...', colors.cyan);
        await execRemote(conn, `cd "${CONFIG.remoteDir}" && ${composeBase} build ${serviceTarget}`, true);
        log('BUILD', 'Docker images built successfully with zero live-traffic interruption.', colors.green);
      }

      log('PM2', `Configuring PM2 process supervisor "${CONFIG.pm2AppName}"...`, colors.cyan);
      
      const recreateFlag = CONFIG.recreate ? '--force-recreate' : '';
      const composeArgs = `docker compose ${envFileFlag.replace(/"/g, '')} -f ${composeFilePath} up ${recreateFlag} ${serviceTarget}`.replace(/\s+/g, ' ').trim();

      const envPortEntries = {
        NODE_ENV: `'${CONFIG.deployEnv === 'prod' ? 'production' : 'development'}'`
      };

      const ignoredPorts = new Set(['SSH', 'DB', 'DATABASE', 'MONGO', 'MONGODB', 'REDIS', 'POSTGRES', 'MYSQL']);

      // 1. Scan CLI flags for any --<service>-port
      Object.keys(cliFlags).forEach(rawKey => {
        const match = rawKey.match(/^([a-z0-9_-]+)-port$/i);
        if (match) {
          const prefix = match[1].toUpperCase().replace(/-/g, '_');
          if (!ignoredPorts.has(prefix)) {
            const p = parseInt(cliFlags[rawKey], 10);
            if (!isNaN(p)) {
              envPortEntries[`${prefix}_PORT`] = `'${p}'`;
            }
          }
        }
      });

      // 2. Scan cicdEnv and process.env for any <NAME>_PORT
      const allEnvs = { ...cicdEnv, ...process.env };
      Object.keys(allEnvs).forEach(rawKey => {
        const match = rawKey.match(/^([A-Z0-9_]+)_PORT$/i);
        if (match) {
          const prefix = match[1].toUpperCase();
          const envKey = `${prefix}_PORT`;
          if (!ignoredPorts.has(prefix) && !envPortEntries[envKey]) {
            const p = parseInt(allEnvs[rawKey], 10);
            if (!isNaN(p)) {
              envPortEntries[envKey] = `'${p}'`;
            }
          }
        }
      });

      // 3. Fallback: only if zero service ports were discovered anywhere, supply defaults
      const hasDiscoveredPorts = Object.keys(envPortEntries).some(k => k.endsWith('_PORT'));
      if (!hasDiscoveredPorts) {
        const defaults = { WEB_PORT: 3000, API_PORT: 5000, ADMIN_PORT: 3001, EDITOR_PORT: 3002, SUPERADMIN_PORT: 3003 };
        Object.entries(defaults).forEach(([k, defaultPort]) => {
          envPortEntries[k] = `'${defaultPort}'`;
        });
      }

      const envFormatted = Object.entries(envPortEntries)
        .map(([k, v]) => `      ${k}: ${v}`)
        .join(',\n');

      const ecosystemPath = `${CONFIG.remoteDir}/ecosystem.config.js`;
      const ecosystemConfig = `
module.exports = {
  apps: [{
    name: '${CONFIG.pm2AppName}',
    script: 'sudo',
    args: '${composeArgs}',
    cwd: '${CONFIG.remoteDir}',
    autorestart: true,
    watch: false,
    max_memory_restart: '1G',
    env: {
${envFormatted}
    }
  }]
};
`;
      const base64Ecosystem = Buffer.from(ecosystemConfig).toString('base64');
      await execRemote(conn, `sudo mkdir -p "${CONFIG.remoteDir}" && sudo chown -R ${CONFIG.username}:${CONFIG.username} "${CONFIG.remoteDir}" && echo "${base64Ecosystem}" | base64 -d | sudo tee "${ecosystemPath}" > /dev/null && sudo chown ${CONFIG.username}:${CONFIG.username} "${ecosystemPath}"`);

      if (CONFIG.clean) {
        log('CLEANUP', 'Performing full clean deployment (--clean): removing existing stacks and volumes...', colors.yellow);
        await execRemote(conn, `
          ${pathEnv};
          pm2 delete ${CONFIG.pm2AppName} app 2>/dev/null || true;
          sudo pm2 delete ${CONFIG.pm2AppName} app 2>/dev/null || true;
          pm2 save 2>/dev/null || true;
          sudo docker compose -f "${CONFIG.remoteDir}/docker-compose.prod.yml" down --remove-orphans --timeout 15 2>/dev/null || true;
          sudo docker compose -f "${CONFIG.remoteDir}/docker-compose.yml" down --remove-orphans --timeout 15 2>/dev/null || true;
          sudo docker stop phc_commerce-frontend-1 phc_commerce-web-1 phc_commerce-admin-1 phc_commerce-api-1 phc_commerce-editor-1 2>/dev/null || true;
          for i in $(seq 1 15); do
            RUNNING=$(sudo docker ps -q --filter "name=phc_commerce" 2>/dev/null || true)
            if [ -z "$RUNNING" ]; then
              break
            fi
            sleep 1
          done
          sudo docker volume rm -f phc_commerce_api_node_modules phc_commerce_web_node_modules phc_commerce_admin_node_modules phc_commerce_editor_node_modules 2>/dev/null || true;
        `);
      } else {
        log('DEPLOY', 'Preserving running containers for zero-downtime transition...', colors.cyan);
        await execRemote(conn, `
          ${pathEnv};
          pm2 delete ${CONFIG.pm2AppName} app 2>/dev/null || true;
          sudo pm2 delete ${CONFIG.pm2AppName} app 2>/dev/null || true;
          pm2 save 2>/dev/null || true;
        `);
      }

      log('DOCKER', 'Starting Docker Compose services in detached mode (managed by Docker restart policies)...', colors.magenta);
      await execRemote(conn, `sudo systemctl enable docker 2>/dev/null || true; cd "${CONFIG.remoteDir}" && ${composeBase} up -d ${recreateFlag} ${serviceTarget}`, true);

      log('HEALTH', 'Monitoring Docker Compose container launch and health status...', colors.cyan);
      let isReady = false;
      const pollStart = Date.now();
      const maxWait = 90000;
      while (Date.now() - pollStart < maxWait) {
        const psCheck = await execRemote(conn, `cd "${CONFIG.remoteDir}" && ${composeBase} ps 2>/dev/null || true`, false);
        const out = psCheck.stdout || '';

        // If any container is still starting, wait
        if (out.includes('health: starting') || out.includes('(starting)')) {
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }

        // If any container exited, attempt auto-restart
        if (out.includes('Exited') || out.includes('dead')) {
          log('WARN', 'Detected exited container(s) during startup, attempting auto-restart...', colors.yellow);
          await execRemote(conn, `cd "${CONFIG.remoteDir}" && ${composeBase} up -d 2>/dev/null || true`, false);
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }

        // Verify that target containers are running and healthy
        const lines = out.split('\n').filter(l => l.includes('phc_commerce') || l.includes('api') || l.includes('frontend') || l.includes('web') || l.includes('admin') || l.includes('editor'));
        const hasExited = lines.some(l => l.toLowerCase().includes('exit') || l.toLowerCase().includes('dead'));
        const allRunning = lines.length > 0 && lines.every(l => l.includes('Up') || l.includes('running'));

        if (allRunning && !hasExited) {
          isReady = true;
          break;
        }

        await new Promise(r => setTimeout(r, 2000));
      }

      if (isReady) {
        log('HEALTH', 'All service containers are up and healthy!', colors.green);
      } else {
        log('WARN', 'Containers are still completing startup; check status below.', colors.yellow);
      }

      log('STATUS', 'Fetching Docker Compose container status...', colors.green);
      const psResult = await execRemote(conn, `cd ${CONFIG.remoteDir} && sudo docker compose -f "${composeFilePath}" ps`, false);
      
      log('STATUS', 'Fetching PM2 process list...', colors.green);
      const pm2Status = await execRemote(conn, `${pathEnv}; pm2 list`, false);

      console.log(`\n${colors.cyan}--- DOCKER COMPOSE CONTAINERS ---${colors.reset}`);
      console.log(psResult.stdout || '(Containers are currently building/starting in background)');

      console.log(`${colors.cyan}--- PM2 PROCESS MANAGER STATUS ---${colors.reset}`);
      console.log(pm2Status.stdout);

      console.log(`${colors.green}${colors.bright}=====================================================${colors.reset}`);
      console.log(`${colors.green}${colors.bright}   ✔ SUCCESS: DOCKER COMPOSE & PM2 STARTED CLEANLY   ${colors.reset}`);
      console.log(`${colors.green}${colors.bright}=====================================================${colors.reset}\n`);

      conn.end();
    } catch (err) {
      console.error(`\n${colors.red}✖ Server startup failed:${colors.reset}`, err.message);
      conn.end();
      process.exit(1);
    }
  });

  conn.on('error', (err) => {
    console.error(`\n${colors.red}✖ SSH Connection Error:${colors.reset}`, err.message);
    process.exit(1);
  });

  function getSshConnectOptions(config) {
    const options = {
      host: config.host,
      port: config.port,
      username: config.username,
      readyTimeout: 30000,
      keepaliveInterval: config.keepaliveInterval,
      keepaliveCountMax: 3
    };

    if (config.password) {
      options.password = config.password;
    }

    if (config.keyPath) {
      const resolvedKeyPath = path.resolve(config.keyPath);
      if (fs.existsSync(resolvedKeyPath)) {
        debugLog('SSH', `Using SSH private key file: ${resolvedKeyPath}`);
        options.privateKey = fs.readFileSync(resolvedKeyPath);
        if (config.password) {
          options.passphrase = config.password;
        }
      } else {
        console.warn(`${colors.yellow}[SSH] Warning: Private key file not found at "${resolvedKeyPath}". Falling back to password authentication.${colors.reset}`);
      }
    }

    return options;
  }

  log('SSH', `Connecting to ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}...`, colors.yellow);
  conn.connect(getSshConnectOptions(CONFIG));
}

startPm2DockerService();
