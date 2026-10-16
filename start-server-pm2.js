/**
 * ============================================================================
 * AUTOMATIC DOCKER COMPOSE & PM2 SERVER MANAGER
 * ============================================================================
 * 
 * Description:
 * Connects to the target Debian server over SSH and automatically configures:
 * 1. Ensures PM2 is installed globally (`npm install -g pm2`)
 * 2. Builds and starts the Docker Compose app stack (`frontend api admin editor`)
 * 3. Registers Docker Compose services inside PM2 (`phc-commerce-docker`)
 * 4. Enables system reboot auto-start (`pm2 startup` & `pm2 save`)
 * 5. Displays real-time process & container health status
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

const CONFIG = {
  host: cliFlags.host || cliFlags.h || getVal('SSH_HOST'),
  port: parseInt(cliFlags.port || cliFlags.P || getVal('SSH_PORT', 22), 10),
  username: username,
  password: cliFlags.pass || cliFlags.p || cliFlags.password || getVal('SSH_PASS'),
  keyPath: cliFlags.key || cliFlags.k || cliFlags.keypath || cliFlags.identity || getVal('SSH_KEY_PATH', null),
  remoteDir: cliFlags.dir || cliFlags.d || cliFlags.dest || getVal('REMOTE_DIR') || getVal('SSH_DEST') || (username ? `/home/${username}/phc_commerce` : null),
  
  deployEnv: deployEnv,
  composeFile: defaultCompose,
  build: cliFlags.build !== undefined ? (cliFlags.build === true || cliFlags.build === 'true') : (getVal('DOCKER_BUILD') !== 'false'),
  clean: cliFlags.clean !== undefined ? (cliFlags.clean === true || cliFlags.clean === 'true') : (getVal('CLEAN_DEPLOY') === 'true'),
  recreate: cliFlags.recreate || false,
  service: cliFlags.service || '',
  dryRun: cliFlags['dry-run'] || false,
  
  pm2AppName: cliFlags['pm2-name'] || cliFlags.name || cliFlags.app || process.env.PM2_NAME || process.env.APP_NAME || 'phc-commerce-docker',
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

  console.log(`  ${colors.bright}Target Server:${colors.reset}    ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}`);
  console.log(`  ${colors.bright}Remote Path:${colors.reset}      ${CONFIG.remoteDir}`);
  console.log(`  ${colors.bright}SSH Keep-Alive:${colors.reset}   ${formatDurationHuman(CONFIG.keepaliveInterval)} (${CONFIG.keepaliveInterval} ms)`);
  console.log(`  ${colors.bright}Build Mode:${colors.reset}       ${CONFIG.build ? 'YES (--build)' : 'NO'}`);
  console.log(`  ${colors.bright}PM2 App Name:${colors.reset}     ${CONFIG.pm2AppName}`);
  console.log(`  ${colors.bright}Target Service:${colors.reset}   ${CONFIG.service || 'ALL SERVICES (web, api, admin, editor)'}`);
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

      const pathEnv = `export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; export PATH=$PATH:$NVM_DIR/versions/node/$(ls $NVM_DIR/versions/node 2>/dev/null | tail -n 1)/bin:/usr/local/bin:/usr/bin`;

      log('PM2', 'Checking PM2 installation on server...', colors.yellow);
      const pm2Check = await execRemote(conn, `${pathEnv}; which pm2 || true`);
      
      if (!pm2Check.stdout.includes('pm2')) {
        log('PM2', 'Installing PM2 globally via npm...', colors.magenta);
        await execRemote(conn, `${pathEnv}; npm install -g pm2`);
      } else {
        log('PM2', 'PM2 is installed and ready.', colors.green);
      }

      log('PM2', `Configuring PM2 process supervisor "${CONFIG.pm2AppName}"...`, colors.cyan);
      
      const buildFlag = CONFIG.build ? '--build' : '';
      const recreateFlag = CONFIG.recreate ? '--force-recreate' : '';
      const serviceTarget = CONFIG.service || '';
      const composeFilePath = `${CONFIG.remoteDir}/${composeFileName}`;
      const composeArgs = `docker compose -f ${composeFilePath} up ${buildFlag} ${recreateFlag} ${serviceTarget}`.replace(/\s+/g, ' ').trim();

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

      log('CLEANUP', 'Stopping any conflicting PM2 processes and Docker stacks...', colors.yellow);
      await execRemote(conn, `
        ${pathEnv};
        pm2 delete ${CONFIG.pm2AppName} app || true;
        sudo pm2 delete ${CONFIG.pm2AppName} app || true;
        sudo docker compose -f "${CONFIG.remoteDir}/docker-compose.prod.yml" down --remove-orphans 2>/dev/null || true;
        sudo docker compose -f "${CONFIG.remoteDir}/docker-compose.yml" down --remove-orphans 2>/dev/null || true;
        sudo docker stop phc_commerce-frontend-1 phc_commerce-web-1 phc_commerce-admin-1 phc_commerce-api-1 phc_commerce-editor-1 2>/dev/null || true;
        ${CONFIG.clean ? 'sudo docker volume rm -f phc_commerce_api_node_modules phc_commerce_web_node_modules phc_commerce_admin_node_modules phc_commerce_editor_node_modules 2>/dev/null || true;' : ''}
      `);

      log('PM2', `Starting PM2 process supervisor "${CONFIG.pm2AppName}"...`, colors.magenta);
      await execRemote(conn, `${pathEnv}; cd ${CONFIG.remoteDir} && pm2 start ecosystem.config.js --update-env && pm2 save`);

      log('BUILD', 'Monitoring Docker Compose container build & launch (waiting 15s)...', colors.cyan);
      await new Promise(r => setTimeout(r, 15000));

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
