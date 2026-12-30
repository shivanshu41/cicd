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
const {
  detectProjectType,
  resolveNonContainerizedServicePlan,
  discoverDefaultNonContainerService,
  getSupportedProjectTypes
} = require('./project-types');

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

// Update specific keys in an env file while preserving comments and structure
function updateEnvFile(filePath, updates, createIfMissing = false) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    return;
  }

  if (!fs.existsSync(filePath)) {
    if (!createIfMissing) {
      return;
    }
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

// Run a local shell/CLI command and stream output
function runLocalExec(cmd, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    log('EXEC', `Executing: ${cmd} ${args.join(' ')}`, colors.cyan);

    const child = spawn(cmd, args, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv },
      shell: process.platform === 'win32'
    });

    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command "${cmd} ${args.join(' ')}" exited with error code ${code}`));
      }
    });

    child.on('error', err => reject(err));
  });
}

function normalizeServiceItem(item, env = {}, cliFlags = {}) {
  const serviceKey = (item.service || item.name || item.key || '').trim().toLowerCase();
  if (!serviceKey) return null;
  const prefix = serviceKey.toUpperCase().replace(/-/g, '_');
  const flagKey = serviceKey.replace(/_/g, '-');

  const enabled = item.enabled !== undefined
    ? item.enabled
    : (cliFlags[`${flagKey}-enabled`] !== undefined
        ? (cliFlags[`${flagKey}-enabled`] === true || cliFlags[`${flagKey}-enabled`] === 'true')
        : (env[`${prefix}_ENABLED`] !== undefined ? env[`${prefix}_ENABLED`] !== 'false' : true));

  const port = parseInt(
    cliFlags[`${flagKey}-port`] || env[`${prefix}_PORT`] || item.port || 8080,
    10
  );

  const subdomain = (
    cliFlags[`${flagKey}-sub`] || cliFlags[`${flagKey}-subdomain`] ||
    env[`${prefix}_SUBDOMAIN`] || item.subdomain || item.sub || serviceKey
  ).trim();

  const isApex = item.isApex !== undefined
    ? item.isApex
    : (item.apex !== undefined
        ? item.apex
        : (cliFlags[`${flagKey}-apex`] !== undefined
            ? (cliFlags[`${flagKey}-apex`] === true || cliFlags[`${flagKey}-apex`] === 'true')
            : (serviceKey === 'web' || serviceKey === 'frontend' || serviceKey === 'app')));

  const pathVal = (item.path !== undefined
    ? item.path
    : (cliFlags[`${flagKey}-path`] || env[`${prefix}_PATH`] || (serviceKey === 'api' ? '/api' : ''))
  ).trim();

  const clientMaxBodySize = item.clientMaxBodySize || item.maxBodySize || (serviceKey === 'api' ? '60M' : null);

  return {
    key: serviceKey,
    prefix,
    name: item.name || item.title || (serviceKey.charAt(0).toUpperCase() + serviceKey.slice(1)),
    port,
    subdomain,
    enabled,
    isApex,
    path: pathVal,
    clientMaxBodySize,
    // Optional non-containerized runtime fields
    cwd: item.cwd || item.dir || item.root || undefined,
    installCmd: item.installCmd || undefined,
    buildCmd: item.buildCmd !== undefined ? item.buildCmd : undefined,
    startCmd: item.startCmd || undefined,
    entry: item.entry || undefined,
    serveDir: item.serveDir || item.outputDir || undefined,
    pm2Name: item.pm2Name || undefined,
    spa: item.spa !== undefined ? Boolean(item.spa) : undefined,
    healthPath: item.healthPath || undefined,
    envFile: item.envFile || undefined,
    // Optional upstream TLS fields (project-agnostic)
    upstreamProtocol: item.upstreamProtocol || item.protocol || undefined,
    upstreamSslVerify: item.upstreamSslVerify !== undefined ? Boolean(item.upstreamSslVerify) : undefined,
    upstreamSslCa: item.upstreamSslCa || undefined,
    upstreamSslProtocols: item.upstreamSslProtocols || undefined,
    upstreamSslSni: item.upstreamSslSni || undefined
  };
}

function parseDockerComposeServices(composeFile, env = {}) {
  if (!fs.existsSync(composeFile)) return [];
  try {
    const content = fs.readFileSync(composeFile, 'utf8');
    const lines = content.split('\n');
    const services = [];
    let inServices = false;
    let currentService = null;
    let inPorts = false;

    for (let line of lines) {
      const raw = line.replace(/\r$/, '');
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (raw.match(/^services:\s*$/)) {
        inServices = true;
        continue;
      }
      if (inServices && raw.match(/^[a-zA-Z0-9_-]+:\s*$/) && !raw.startsWith(' ')) {
        break;
      }

      if (inServices) {
        const sMatch = raw.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
        if (sMatch) {
          currentService = { key: sMatch[1].toLowerCase(), ports: [] };
          services.push(currentService);
          inPorts = false;
          continue;
        }
        if (currentService) {
          if (raw.match(/^\s+ports:\s*$/)) {
            inPorts = true;
            continue;
          }
          if (inPorts) {
            const pMatch = raw.match(/^\s+-\s+["']?([^"']+)["']?/);
            if (pMatch) {
              currentService.ports.push(pMatch[1].trim());
              continue;
            } else if (raw.match(/^\s+[a-zA-Z0-9_-]+:/)) {
              inPorts = false;
            }
          }
        }
      }
    }

    const results = [];
    const IGNORED = new Set(['mongo', 'mongodb', 'redis', 'postgres', 'mysql', 'db', 'database', 'rabbitmq', 'mailhog']);

    for (const svc of services) {
      if (IGNORED.has(svc.key)) continue;
      if (svc.ports.length === 0) continue;

      let hostPort = null;
      for (const p of svc.ports) {
        const envMatch = p.match(/\$\{([A-Z0-9_]+)(?::-([0-9]+))?\}\s*:\s*([0-9]+)/i);
        if (envMatch) {
          const varName = envMatch[1];
          const defaultPort = envMatch[2];
          hostPort = parseInt(env[varName] || process.env[varName] || defaultPort || envMatch[3], 10);
          break;
        }
        const staticMatch = p.match(/^([0-9]+):([0-9]+)$/);
        if (staticMatch) {
          hostPort = parseInt(staticMatch[1], 10);
          break;
        }
        const singleMatch = p.match(/^([0-9]+)$/);
        if (singleMatch) {
          hostPort = parseInt(singleMatch[1], 10);
          break;
        }
      }

      if (hostPort) {
        const item = normalizeServiceItem({
          service: svc.key,
          port: hostPort,
          subdomain: svc.key
        }, env, {});
        if (item) results.push(item);
      }
    }

    return results;
  } catch (err) {
    return [];
  }
}

// Load explicitly declared services (JSON file or inline env/CLI) without fallback
function getExplicitServices(rootDir, env = {}, cliFlags = {}) {
  // Source 1: Dedicated JSON config file (e.g. cicd.services.json, cicd.config.json, services.json)
  const candidateFiles = [
    cliFlags['services-file'],
    env.SERVICES_FILE,
    path.resolve(rootDir, 'cicd.services.json'),
    path.resolve(rootDir, 'cicd.config.json'),
    path.resolve(rootDir, 'services.json')
  ].filter(Boolean);

  for (const f of candidateFiles) {
    const resolved = path.isAbsolute(f) ? f : path.resolve(rootDir, f);
    if (fs.existsSync(resolved)) {
      try {
        const raw = fs.readFileSync(resolved, 'utf8');
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.services) ? parsed.services : null);
        if (list && list.length > 0) {
          return list.map(item => normalizeServiceItem(item, env, cliFlags)).filter(Boolean);
        }
      } catch (err) {
        console.warn(`${colors.yellow}[DISCOVERY] Warning: Failed to parse "${resolved}": ${err.message}${colors.reset}`);
      }
    }
  }

  // Source 2: Inline SERVICES definition (JSON array or readable mapping in .env.cicd or CLI)
  const rawInline = cliFlags.services || env.SERVICES || env.SERVICE_LIST;
  if (rawInline && rawInline !== 'auto') {
    const trimmed = rawInline.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map(item => normalizeServiceItem(item, env, cliFlags)).filter(Boolean);
        }
      } catch (_) {}
    }

    // Shorthand string e.g. "web:3000@saasphc, api:5000@apiphc" or "web:3000:saasphc"
    const items = trimmed.split(',').map(s => s.trim()).filter(Boolean).map(entry => {
      if (entry.includes('@')) {
        const [left, sub] = entry.split('@');
        const [name, port] = left.split(':');
        return { service: name, port: parseInt(port, 10), subdomain: sub };
      } else {
        const parts = entry.split(':');
        return { service: parts[0], port: parts[1] ? parseInt(parts[1], 10) : 8080, subdomain: parts[2] || parts[0] };
      }
    });
    return items.map(item => normalizeServiceItem(item, env, cliFlags)).filter(Boolean);
  }

  return null;
}

// Advanced dynamic service discovery across JSON config, inline definitions, Docker Compose, and native fallbacks
function getDiscoveredServices(rootDir, env = {}, cliFlags = {}, projectType = 'containerized', explicitServices = null) {
  if (explicitServices && explicitServices.length > 0) {
    return explicitServices;
  }

  // Source 3: Auto-Discovery from docker-compose files (containerized projects)
  if (projectType === 'containerized') {
    const composeCandidates = ['docker-compose.yml', 'docker-compose.prod.yml', 'compose.yaml', 'compose.yml'];
    for (const c of composeCandidates) {
      const p = path.resolve(rootDir, c);
      if (fs.existsSync(p)) {
        const fromCompose = parseDockerComposeServices(p, env);
        if (fromCompose.length > 0) {
          return fromCompose.map(item => normalizeServiceItem(item, env, cliFlags)).filter(Boolean);
        }
      }
    }
  }

  // Source 3 (non-containerized): Single-service fallback from root package.json
  if (projectType === 'non-containerized') {
    const defaultNative = discoverDefaultNonContainerService(rootDir, env);
    if (defaultNative) {
      return [normalizeServiceItem(defaultNative, env, cliFlags)].filter(Boolean);
    }
  }

  // Fallback defaults
  const standardDefaults = [
    { service: 'web', name: 'Storefront', subdomain: 'saasphc', port: 3000, isApex: true },
    { service: 'api', name: 'Backend API', subdomain: 'apiphc', port: 5000, isApex: false, path: '/api', clientMaxBodySize: '60M' },
    { service: 'admin', name: 'Admin Portal', subdomain: 'adminphc', port: 3001, isApex: false },
    { service: 'editor', name: '3D Editor', subdomain: 'editorphc', port: 3002, isApex: false },
    { service: 'superadmin', name: 'Super Admin', subdomain: 'superadminphc', port: 3003, isApex: false }
  ];
  return standardDefaults.map(item => normalizeServiceItem(item, env, cliFlags)).filter(Boolean);
}

function runLocalExecInDir(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    log('EXEC', `(${path.relative(ROOT_DIR, cwd) || '.'}) ${cmd} ${args.join(' ')}`, colors.cyan);

    const child = spawn(cmd, args, {
      cwd,
      stdio: 'inherit',
      env: process.env,
      shell: process.platform === 'win32'
    });

    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`Command "${cmd} ${args.join(' ')}" exited with error code ${code}`));
    });

    child.on('error', err => reject(err));
  });
}

function hasLocalCommand(cmd) {
  const { spawnSync } = require('child_process');
  const res = spawnSync(cmd, ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' });
  return res.status === 0;
}

function buildLocalPm2Ecosystem(plans, deployEnv) {
  const apps = plans.map(plan => {
    const absCwd = path.resolve(ROOT_DIR, plan.cwd || '.');
    const env = {
      NODE_ENV: deployEnv === 'prod' ? 'production' : 'development',
      PORT: String(plan.port)
    };
    if (plan.mode === 'static' && plan.serveDir) {
      return {
        name: plan.pm2Name,
        script: 'serve',
        cwd: absCwd,
        env: {
          ...env,
          PM2_SERVE_PATH: path.resolve(absCwd, plan.serveDir),
          PM2_SERVE_PORT: String(plan.port),
          PM2_SERVE_SPA: plan.spa ? 'true' : 'false'
        }
      };
    }
    if (plan.mode === 'entry' && plan.entry) {
      return {
        name: plan.pm2Name,
        script: plan.entry,
        cwd: absCwd,
        autorestart: true,
        env
      };
    }
    const startCmd = plan.startCmd || 'npm run start';
    return {
      name: plan.pm2Name,
      script: process.platform === 'win32' ? 'cmd.exe' : 'bash',
      args: process.platform === 'win32' ? ['/c', startCmd] : ['-lc', startCmd],
      cwd: absCwd,
      autorestart: true,
      env
    };
  });

  return `module.exports = ${JSON.stringify({ apps }, null, 2)};\n`;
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
  const nodeEnvValue = deployEnv === 'prod' ? 'production' : 'development';
  const composeEnvFile = String(cliFlags['env-file'] || cliFlags['compose-env-file'] || getConf('compose-env-file', 'COMPOSE_ENV_FILE', '') || '').trim();

  // Generic drift warning: in prod mode, if COMPOSE_ENV_FILE is unset and both .env and .env.production exist,
  // inform which key names differ (never prints secret values).
  if (deployEnv === 'prod' && !composeEnvFile) {
    const dotEnvPath = path.resolve(ROOT_DIR, '.env');
    const prodEnvPath = path.resolve(ROOT_DIR, '.env.production');
    if (fs.existsSync(dotEnvPath) && fs.existsSync(prodEnvPath)) {
      const dotEnv = parseEnvFile(dotEnvPath);
      const prodEnv = parseEnvFile(prodEnvPath);
      const diffKeys = Object.keys(prodEnv).filter(k => Object.prototype.hasOwnProperty.call(dotEnv, k) && dotEnv[k] !== prodEnv[k]);
      if (diffKeys.length > 0) {
        log('WARN', `Docker Compose reads ".env" by default, but ".env.production" differs on ${diffKeys.length} key(s): ${diffKeys.slice(0, 8).join(', ')}${diffKeys.length > 8 ? ', ...' : ''}. Set COMPOSE_ENV_FILE=.env.production in .env.cicd if you want Compose to load it.`, colors.yellow);
      }
    }
  }

  // Determine Domain Mode ('domain' | 'free' | 'local')
  let domainMode = 'domain';
  const configuredMode = getConf('mode', 'DOMAIN_MODE', '').toLowerCase();
  if (cliFlags.local || cliFlags['local-domain'] || cliFlags.mode === 'local' || configuredMode === 'local') {
    domainMode = 'local';
  } else if (cliFlags['free-domain'] || cliFlags.free || cliFlags.mode === 'free' || configuredMode === 'free') {
    domainMode = 'free';
  } else if (cliFlags['target-domain'] || cliFlags.domain || cliFlags.mode === 'domain' || configuredMode === 'domain') {
    domainMode = 'domain';
  }

  const localDomain = getConf('local-domain', 'LOCAL_DOMAIN', 'localhost');
  const localTunnel = cliFlags.tunnel === true || cliFlags.tunnel === 'true' || getConf('tunnel', 'LOCAL_TUNNEL', 'false') === 'true';
  const cfToken = getConf('cf-token', 'CLOUDFLARE_TUNNEL_TOKEN', '');
  const cfSubPrefix = getConf('cf-sub-prefix', 'CLOUDFLARE_TUNNEL_SUBDOMAIN_PREFIX', '');

  // Target Server Credentials (required for remote modes 'domain' and 'free')
  const sshHost = getConf('host', 'SSH_HOST', null);
  const sshPort = parseInt(getConf('port', 'SSH_PORT', 22), 10);
  const sshUser = getConf('user', 'SSH_USER', null);
  const sshPass = getConf('pass', 'SSH_PASS', '');
  const sshKey = getConf('key', 'SSH_KEY_PATH', null);

  if (domainMode !== 'local' && (!sshHost || !sshUser || (!sshPass && !sshKey))) {
    console.error(`\n${colors.red}${colors.bright}✖ Error: Missing required SSH credentials in .env.cicd or CLI flags.${colors.reset}`);
    console.error('Please configure SSH_HOST, SSH_USER, and either SSH_PASS or SSH_KEY_PATH.\n');
    process.exit(1);
  }

  const remoteDir = getConf('dest', 'REMOTE_DIR', cicdEnv.SSH_DEST || (sshUser ? `/home/${sshUser}/phc_commerce` : null));
  const sshKeepAliveRaw = cliFlags['keep-alive'] || cliFlags.keepalive || cliFlags.keepAlive || getConf('keep-alive', 'SSH_KEEP_ALIVE', cicdEnv.KEEP_ALIVE || cicdEnv.SSH_KEEPALIVE || 7200000);
  const sshKeepAlive = parseKeepAlive(sshKeepAliveRaw);

  // Target Root Domain
  const targetDomain = getConf('target-domain', 'TARGET_DOMAIN', 'dunlin.io');
  const cfDomain = getConf('cf-domain', 'CLOUDFLARE_TUNNEL_DOMAIN', targetDomain);
  const sslEmail = getConf('email', 'SSL_EMAIL', `admin@${targetDomain}`);

  // Dynamic Project Type Detection & Service Discovery from .env.cicd, process.env, and CLI
  const mergedEnv = { ...cicdEnv, ...process.env };
  const explicitServices = getExplicitServices(ROOT_DIR, mergedEnv, cliFlags);
  const projectTypeInfo = detectProjectType(ROOT_DIR, mergedEnv, cliFlags, {
    services: explicitServices || [],
    deployEnv
  });
  const projectType = projectTypeInfo.type;
  const services = getDiscoveredServices(ROOT_DIR, mergedEnv, cliFlags, projectType, explicitServices);
  const enabledServices = services.filter(s => s.enabled);

  // Precompute native runtime plans for non-containerized projects
  const nonContainerPlans = projectType === 'non-containerized'
    ? enabledServices.map(s => resolveNonContainerizedServicePlan(ROOT_DIR, s, deployEnv))
    : [];

  const dryRun = cliFlags['dry-run'] === true || cliFlags['dry-run'] === 'true';
  const syncOnly = cliFlags['sync-only'] === true || cliFlags['sync-only'] === 'true';

  // Start Cloudflared Quick Tunnels early if in local+tunnel mode without a named token,
  // so the generated trycloudflare.com URLs can be synced into .env and Docker build args.
  let quickTunnelUrls = {};
  if (domainMode === 'local' && localTunnel && !cfToken && !dryRun && !syncOnly) {
    console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('TUNNEL', 'Starting Cloudflared Quick Tunnels to obtain live HTTPS URLs...', colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    const quickArgs = ['--quick', `--services=${enabledServices.map(s => s.key).join(',')}`];
    enabledServices.forEach(s => {
      quickArgs.push(`--${s.key}-port=${s.port}`);
      quickArgs.push(`--${s.key}-sub=${s.subdomain}`);
      if (s.isApex) quickArgs.push(`--${s.key}-apex=true`);
      if (s.path) quickArgs.push(`--${s.key}-path=${s.path}`);
    });
    await runCommand('local-tunnel.js', quickArgs);

    const urlsPath = path.resolve(ROOT_DIR, '.cicd-local', 'tunnel-urls.json');
    if (fs.existsSync(urlsPath)) {
      quickTunnelUrls = JSON.parse(fs.readFileSync(urlsPath, 'utf8'));
    }
  }

  // Calculate dynamic URLs for each enabled service
  enabledServices.forEach(s => {
    const servicePath = s.path || '';
    if (domainMode === 'local') {
      if (localTunnel) {
        if (cfToken) {
          const hostPart = (s.isApex && !cfSubPrefix && !cliFlags['no-apex'])
            ? cfDomain
            : `${cfSubPrefix}${s.subdomain}.${cfDomain}`;
          s.publicUrl = `https://${hostPart}${servicePath}`;
        } else {
          s.publicUrl = quickTunnelUrls[s.key] || `https://<quick-tunnel-${s.key}>.trycloudflare.com${servicePath}`;
        }
      } else {
        const hostPart = (s.isApex && localDomain === 'localhost')
          ? 'localhost'
          : ((s.isApex && !cliFlags['no-apex']) ? localDomain : `${s.subdomain}.${localDomain}`);
        s.publicUrl = `https://${hostPart}${servicePath}`;
      }
      s.localSslUrl = `https://${(s.isApex && localDomain === 'localhost') ? 'localhost' : `${s.subdomain}.${localDomain}`}${servicePath}`;
    } else if (domainMode === 'free') {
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
    if (domainMode === 'local') {
      corsSet.add(`https://${s.subdomain}.${localDomain}`);
      if (s.isApex) {
        corsSet.add(`https://${localDomain}`);
        corsSet.add('https://localhost');
      }
      corsSet.add(`https://localhost:${s.port}`);
      if (localTunnel && s.publicUrl && !s.publicUrl.includes('<quick-tunnel-')) {
        try {
          corsSet.add(new URL(s.publicUrl).origin);
        } catch (_) {}
      }
    } else {
      if (!s.isApex) {
        corsSet.add(`https://${s.subdomain}.${targetDomain}`);
      }
      corsSet.add(`https://${s.subdomain}-${sshHost}.sslip.io`);
      if (s.isApex) {
        corsSet.add(`https://${targetDomain}`);
        corsSet.add(`https://www.${targetDomain}`);
      }
    }
    corsSet.add(`http://localhost:${s.port}`);
  });
  corsSet.add('http://localhost:3000');
  corsSet.add('https://localhost');
  corsSet.add('http://localhost:5173');
  const allowedOrigins = Array.from(corsSet).join(',');

  // Execution switches
  const cleanDeploy = cliFlags.clean !== undefined ? (cliFlags.clean === true || cliFlags.clean === 'true') : (getConf('clean', 'CLEAN_DEPLOY', 'true') === 'true');
  const dockerBuild = cliFlags.build !== undefined ? (cliFlags.build === true || cliFlags.build === 'true') : (getConf('build', 'DOCKER_BUILD', 'true') === 'true');
  const quickSync = cliFlags.quick !== undefined ? (cliFlags.quick === true || cliFlags.quick === 'true') : (getConf('quick', 'QUICK_SYNC', 'false') === 'true');
  const setupSsl = cliFlags['skip-ssl'] ? false : (getConf('setup-ssl', 'SETUP_SSL', 'true') === 'true');

  const composeFile = projectType === 'containerized'
    ? (projectTypeInfo.meta.composeFile || (deployEnv === 'dev' ? 'docker-compose.yml' : 'docker-compose.prod.yml'))
    : null;

  console.log(`\n${colors.cyan}${colors.bright}==============================================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}               DUNLIN CI/CD PIPELINE ORCHESTRATOR                             ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}==============================================================================${colors.reset}\n`);

  const effectiveTargetDomain = domainMode === 'local'
    ? (localTunnel ? (cfToken ? cfDomain : 'trycloudflare.com') : localDomain)
    : (domainMode === 'free' ? `${sshHost}.sslip.io` : targetDomain);

  console.log(`  ${colors.bright}Project Type:${colors.reset}         ${colors.magenta}${projectTypeInfo.label.toUpperCase()}${colors.reset} (${projectTypeInfo.reason})`);
  console.log(`  ${colors.bright}Supported Types:${colors.reset}      ${getSupportedProjectTypes().join(', ')}`);
  console.log(`  ${colors.bright}Deployment Target:${colors.reset}    ${domainMode === 'local' ? `LOCAL ${projectType === 'containerized' ? 'DOCKER' : 'NATIVE/PM2'}${localTunnel ? ` + CLOUDFLARED (${cfToken ? 'Named Tunnel' : 'Quick Tunnel'})` : ''}` : `${sshUser}@${sshHost}:${sshPort}`}`);
  if (domainMode !== 'local') {
    console.log(`  ${colors.bright}Remote Directory:${colors.reset}     ${remoteDir}`);
    console.log(`  ${colors.bright}SSH Keep-Alive:${colors.reset}       ${formatDurationHuman(sshKeepAlive)} (${sshKeepAlive} ms)`);
  }
  console.log(`  ${colors.bright}Environment:${colors.reset}          ${colors.green}${deployEnv.toUpperCase()}${colors.reset} (${projectType === 'containerized' ? composeFile : 'native host runtime via PM2'})`);
  console.log(`  ${colors.bright}Domain Mode:${colors.reset}          ${colors.magenta}${domainMode.toUpperCase()}${colors.reset} (${effectiveTargetDomain})`);
  if (domainMode !== 'local') {
    console.log(`  ${colors.bright}Clean Deploy:${colors.reset}         ${cleanDeploy ? 'YES' : 'NO'}`);
  }
  console.log(`  ${colors.bright}Build Step:${colors.reset}           ${dockerBuild ? (projectType === 'containerized' ? 'YES (--build)' : 'YES (install/build)') : 'NO'}`);
  console.log(`  ${colors.bright}Provision SSL:${colors.reset}        ${setupSsl ? (domainMode === 'local' ? 'YES (Local Caddy/mkcert)' : 'YES') : 'NO'}`);
  if (domainMode === 'local') {
    console.log(`  ${colors.bright}Public Tunnel:${colors.reset}        ${localTunnel ? `YES (Cloudflared ${cfToken ? `Named -> ${cfDomain}` : 'Quick Tunnel'})` : 'NO (Local-only HTTPS)'}`);
  }
  console.log(`\n  ${colors.bright}Dynamically Configured Services & Port Routing (${enabledServices.length} active):${colors.reset}`);
  enabledServices.forEach((s, idx) => {
    const icon = s.key === 'web' ? '🌐' : s.key === 'api' ? '⚙️ ' : s.key === 'admin' ? '📊' : s.key === 'editor' ? '🎨' : s.key === 'superadmin' ? '🛡️ ' : '📦';
    console.log(`    - ${icon} ${s.name.padEnd(16)}: ${colors.green}${s.publicUrl}${colors.reset} -> http://127.0.0.1:${s.port}`);
    if (projectType === 'non-containerized' && nonContainerPlans[idx]) {
      const p = nonContainerPlans[idx];
      const runtimeDesc = p.mode === 'static'
        ? `serve ${p.serveDir}${p.spa ? ' (SPA)' : ''}`
        : (p.mode === 'entry' ? `node ${p.entry}` : (p.startCmd || 'manual start'));
      console.log(`         ${colors.dim}cwd: ${p.cwd} | install: ${p.installCmd || 'skip'} | build: ${p.buildCmd || 'skip'} | run: ${runtimeDesc} | pm2: ${p.pm2Name}${colors.reset}`);
    }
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

  const rootEnvUpdates = {
    TARGET_DOMAIN: effectiveTargetDomain,
    ALLOWED_ORIGINS: allowedOrigins
  };
  enabledServices.forEach(s => {
    rootEnvUpdates[`${s.prefix}_PORT`] = s.port;
    rootEnvUpdates[`${s.prefix}_URL`] = s.publicUrl;
    if (s.isApex) rootEnvUpdates.PORT = s.port;
  });
  if (storeUrl) {
    rootEnvUpdates.NEXT_PUBLIC_APP_URL = storeUrl;
    rootEnvUpdates.VITE_API_ORIGIN = storeUrl;
  }
  if (apiUrl) rootEnvUpdates.NEXT_PUBLIC_API_URL = apiUrl;
  if (adminUrl) rootEnvUpdates.NEXT_PUBLIC_ADMIN_URL = adminUrl;
  if (editorUrl) rootEnvUpdates.NEXT_PUBLIC_EDITOR_URL = editorUrl;

  if (deployEnv === 'dev') {
    // 1. Root .env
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

    // 5. Docker container env files (containerized projects only)
    if (projectType === 'containerized') {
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
    }

    log('SYNC', `Dev environment files successfully updated to ${domainMode.toUpperCase()} mode!`, colors.green);
  } else {
    // Production: sync root .env service URLs/ports (used by docker-compose.prod.yml)
    // and docker env files (containerized only) without touching .env.production secrets
    updateEnvFile(path.resolve(ROOT_DIR, '.env'), rootEnvUpdates);

    if (projectType === 'containerized') {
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
    }

    // Update subproject .env.production files so frontend docker builds bake in the correct URLs
    updateEnvFile(path.resolve(ROOT_DIR, 'phc_commerce_admin', '.env.production'), {
      VITE_API_URL: apiUrl,
      VITE_EDITOR_URL: editorUrl
    });

    updateEnvFile(path.resolve(ROOT_DIR, '3d-editor-react', '.env.production'), {
      REACT_APP_API_URL: apiBase,
      REACT_APP_ADMIN_URL: adminUrl,
      REACT_APP_STOREFRONT_URL: storeUrl
    });

    log('SYNC', `Production docker & build environment files updated successfully!`, colors.green);
  }

  if (syncOnly) {
    log('SYNC', 'Sync-only requested. Skipping remote upload and deployment.', colors.green);
    return;
  }

  // ----------------------------------------------------------------------------
  // STEP 2: Upload Files to Target Server (Skipped in 'local' mode)
  // ----------------------------------------------------------------------------
  if (domainMode !== 'local' && !cliFlags['skip-upload']) {
    console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('STEP 2', `Uploading files to ${sshUser}@${sshHost}:${remoteDir}...`, colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    const uploadArgs = [
      `--host=${sshHost}`,
      `--user=${sshUser}`,
      `--port=${sshPort}`,
      `--dest=${remoteDir}`,
      `--keep-alive=${sshKeepAlive}`
    ];
    if (sshKey) uploadArgs.push(`--key=${sshKey}`);
    if (sshPass) uploadArgs.push(`--pass=${sshPass}`);
    if (cleanDeploy) uploadArgs.push('--clean');
    if (quickSync) uploadArgs.push('--quick');

    await runCommand('upload-to-server.js', uploadArgs);
  }

  // ----------------------------------------------------------------------------
  // STEP 3: Build & Start Services (dispatched by detected project type)
  // ----------------------------------------------------------------------------
  if (!cliFlags['skip-server']) {
    const step3Handlers = {
      containerized: async () => {
        if (domainMode === 'local') {
          console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
          log('STEP 3', `Starting local Docker Compose stack (${composeFile})...`, colors.cyan);
          console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

          const composeArgs = ['compose'];
          if (composeEnvFile && fs.existsSync(path.resolve(ROOT_DIR, composeEnvFile))) {
            composeArgs.push('--env-file', composeEnvFile);
            log('DOCKER', `Using compose env file: ${composeEnvFile} (NODE_ENV=${nodeEnvValue})`, colors.green);
          } else if (composeEnvFile) {
            log('WARN', `Configured COMPOSE_ENV_FILE "${composeEnvFile}" not found; using Docker Compose default (.env).`, colors.yellow);
          }
          composeArgs.push('-f', composeFile, 'up', '-d');
          if (dockerBuild) composeArgs.push('--build');
          await runLocalExec('docker', composeArgs, { NODE_ENV: nodeEnvValue });
        } else {
          console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
          log('STEP 3', `Starting containerized PM2 & Docker Compose stack (${composeFile})...`, colors.cyan);
          console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

          const serverArgs = [
            `--host=${sshHost}`,
            `--user=${sshUser}`,
            `--port=${sshPort}`,
            `--dest=${remoteDir}`,
            `--env=${deployEnv}`,
            `--project-type=containerized`,
            `--file=${composeFile}`,
            `--build=${dockerBuild ? 'true' : 'false'}`,
            `--keep-alive=${sshKeepAlive}`
          ];
          if (composeEnvFile) serverArgs.push(`--env-file=${composeEnvFile}`);
          if (sshKey) serverArgs.push(`--key=${sshKey}`);
          if (sshPass) serverArgs.push(`--pass=${sshPass}`);
          if (cleanDeploy) serverArgs.push('--clean');

          // Dynamically forward all discovered service ports to PM2 server manager
          enabledServices.forEach(s => {
            serverArgs.push(`--${s.key}-port=${s.port}`);
          });

          await runCommand('start-server-pm2.js', serverArgs);
        }
      },

      'non-containerized': async () => {
        if (domainMode === 'local') {
          console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
          log('STEP 3', `Building & starting local non-containerized services...`, colors.cyan);
          console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

          for (const plan of nonContainerPlans) {
            const absCwd = path.resolve(ROOT_DIR, plan.cwd || '.');
            if (dockerBuild && plan.installCmd) {
              const hasModules = fs.existsSync(path.join(absCwd, 'node_modules'));
              if (!hasModules) {
                log('INSTALL', `[${plan.key}] Installing dependencies in ${plan.cwd}...`, colors.yellow);
                await runLocalExecInDir(plan.installCmd, [], absCwd);
              }
            }
            if (dockerBuild && plan.buildCmd) {
              log('BUILD', `[${plan.key}] Running build in ${plan.cwd}...`, colors.yellow);
              await runLocalExecInDir(plan.buildCmd, [], absCwd);
            }
          }

          if (hasLocalCommand('pm2')) {
            const localDir = path.resolve(ROOT_DIR, '.cicd-local');
            fs.mkdirSync(localDir, { recursive: true });
            const ecosystemPath = path.join(localDir, 'ecosystem.config.js');
            fs.writeFileSync(ecosystemPath, buildLocalPm2Ecosystem(nonContainerPlans, deployEnv), 'utf8');
            log('PM2', `Starting/reloading ${nonContainerPlans.length} local service(s) via PM2...`, colors.cyan);
            await runLocalExec('pm2', ['startOrReload', ecosystemPath, '--update-env']);
          } else {
            log('PM2', 'PM2 is not installed locally. Install with "npm install -g pm2" to auto-start services locally, or start them manually:', colors.yellow);
            nonContainerPlans.forEach(p => {
              const runDesc = p.mode === 'static'
                ? `npx serve -s ${p.serveDir} -l ${p.port}`
                : (p.mode === 'entry' ? `node ${p.entry}` : (p.startCmd || 'start command'));
              console.log(`    - ${p.key} (${p.cwd}): ${runDesc}`);
            });
          }
        } else {
          console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
          log('STEP 3', `Deploying non-containerized services natively via PM2...`, colors.cyan);
          console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

          const plansB64 = Buffer.from(JSON.stringify(nonContainerPlans), 'utf8').toString('base64');
          const serverArgs = [
            `--host=${sshHost}`,
            `--user=${sshUser}`,
            `--port=${sshPort}`,
            `--dest=${remoteDir}`,
            `--env=${deployEnv}`,
            `--project-type=non-containerized`,
            `--build=${dockerBuild ? 'true' : 'false'}`,
            `--keep-alive=${sshKeepAlive}`,
            `--plans-b64=${plansB64}`
          ];
          if (sshKey) serverArgs.push(`--key=${sshKey}`);
          if (sshPass) serverArgs.push(`--pass=${sshPass}`);
          if (cleanDeploy) serverArgs.push('--clean');

          enabledServices.forEach(s => {
            serverArgs.push(`--${s.key}-port=${s.port}`);
          });

          await runCommand('start-server-pm2.js', serverArgs);
        }
      }
    };

    const handler = step3Handlers[projectType];
    if (!handler) {
      throw new Error(`No Step 3 deployment handler registered for project type "${projectType}".`);
    }
    await handler();
  }

  // ----------------------------------------------------------------------------
  // STEP 4: Setup Reverse Proxy and SSL Certificates
  // ----------------------------------------------------------------------------
  if (setupSsl) {
    if (domainMode === 'local') {
      if (!hasLocalCommand('docker')) {
        log('LOCAL-SSL', 'Docker CLI not found locally; skipping Caddy local SSL proxy (requires Docker).', colors.yellow);
      } else {
        console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
        log('STEP 4', `Configuring Local HTTPS Reverse Proxy & SSL (${localDomain})...`, colors.cyan);
        console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

        const localSslArgs = [
          `--local-domain=${localDomain}`,
          `--services=${enabledServices.map(s => s.key).join(',')}`
        ];
        const localHttpPort = getConf('local-http-port', 'LOCAL_HTTP_PORT', null);
        const localHttpsPort = getConf('local-https-port', 'LOCAL_HTTPS_PORT', null);
        if (localHttpPort) localSslArgs.push(`--http-port=${localHttpPort}`);
        if (localHttpsPort) localSslArgs.push(`--https-port=${localHttpsPort}`);
        enabledServices.forEach(s => {
          localSslArgs.push(`--${s.key}-port=${s.port}`);
          localSslArgs.push(`--${s.key}-sub=${s.subdomain}`);
          if (s.isApex) localSslArgs.push(`--${s.key}-apex=true`);
          if (s.path) localSslArgs.push(`--${s.key}-path=${s.path}`);
        });

        await runCommand('setup-local-ssl.js', localSslArgs);
      }
    } else {
      console.log(`\n${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
      log('STEP 4', `Configuring Nginx Reverse Proxy & SSL (${domainMode === 'free' ? 'free sslip.io' : targetDomain})...`, colors.cyan);
      console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

      const sslArgs = [
        `--host=${sshHost}`,
        `--user=${sshUser}`,
        `--port=${sshPort}`,
        `--dest=${remoteDir}`,
        `--keep-alive=${sshKeepAlive}`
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
        if (s.upstreamProtocol) sslArgs.push(`--${s.key}-upstream-protocol=${s.upstreamProtocol}`);
        if (s.upstreamSslVerify !== undefined) sslArgs.push(`--${s.key}-upstream-ssl-verify=${s.upstreamSslVerify}`);
        if (s.upstreamSslCa) sslArgs.push(`--${s.key}-upstream-ssl-ca=${s.upstreamSslCa}`);
        if (s.upstreamSslProtocols) sslArgs.push(`--${s.key}-upstream-ssl-protocols=${s.upstreamSslProtocols}`);
        if (s.upstreamSslSni) sslArgs.push(`--${s.key}-upstream-ssl-sni=${s.upstreamSslSni}`);
        if (s.healthPath) sslArgs.push(`--${s.key}-health-path=${s.healthPath}`);
      });

      await runCommand('setup-ssl-domain.js', sslArgs);
    }
  }

  // Post-deploy container health check for remote Docker stacks
  if (domainMode !== 'local' && projectType === 'containerized' && !cliFlags['skip-verify'] && !cliFlags['skip-server']) {
    try {
      const { Client } = require('ssh2');
      await new Promise((resolve) => {
        const conn = new Client();
        conn.on('ready', () => {
          const checkCmd = [
            `cd "${remoteDir}" 2>/dev/null || true`,
            'BAD=$(docker ps -a --format "{{.Names}}|{{.Status}}" | grep -iE "restarting|unhealthy|exited \\([1-9]" || true)',
            'if [ -n "$BAD" ]; then',
            '  echo "___UNHEALTHY___"',
            '  echo "$BAD"',
            '  echo "$BAD" | while IFS="|" read -r NAME ST; do',
            '    echo "--- logs: $NAME ($ST) ---"',
            '    docker logs --tail 20 "$NAME" 2>&1 || true',
            '  done',
            'else',
            '  echo "___ALL_HEALTHY___"',
            'fi'
          ].join('\n');
          conn.exec(checkCmd, (err, stream) => {
            if (err) { conn.end(); return resolve(); }
            let out = '';
            stream.on('data', d => { out += d.toString(); });
            stream.stderr.on('data', d => { out += d.toString(); });
            stream.on('close', () => {
              if (out.includes('___UNHEALTHY___')) {
                log('VERIFY', '✖ One or more containers are restarting, exited with error, or unhealthy:', colors.red);
                console.error(out.replace('___UNHEALTHY___', '').trim());
              } else {
                log('VERIFY', '✔ All running containers look healthy (no crash-loops or non-zero exits).', colors.green);
              }
              conn.end();
              resolve();
            });
          });
        }).on('error', () => resolve()).connect({
          host: sshHost,
          port: parseInt(sshPort, 10),
          username: sshUser,
          ...(sshPass ? { password: sshPass } : {}),
          ...(sshKey && fs.existsSync(path.resolve(sshKey)) ? { privateKey: fs.readFileSync(path.resolve(sshKey)) } : {})
        });
      });
    } catch (_) {}
  }

  // ----------------------------------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------------------------------
  console.log(`\n${colors.green}${colors.bright}==============================================================================${colors.reset}`);
  console.log(`${colors.green}${colors.bright}             ✔ CI/CD DEPLOYMENT COMPLETED SUCCESSFULLY!                       ${colors.reset}`);
  console.log(`${colors.green}${colors.bright}==============================================================================${colors.reset}\n`);
  console.log(`  ${colors.bright}Project Type:${colors.reset}          ${projectTypeInfo.label.toUpperCase()} (${projectTypeInfo.source})`);
  console.log(`  ${colors.bright}Deployed Environment:${colors.reset}  ${deployEnv.toUpperCase()}`);
  console.log(`  ${colors.bright}Deployed Mode:${colors.reset}         ${domainMode.toUpperCase()}`);
  console.log(`  ${colors.bright}Target Server:${colors.reset}         ${domainMode === 'local' ? (projectType === 'containerized' ? 'Local Docker' : 'Local Native/PM2') : `${sshUser}@${sshHost}`}`);
  console.log(`\n  ${colors.bright}Active Service URLs & Host Ports (${enabledServices.length} total):${colors.reset}`);
  enabledServices.forEach(s => {
    const icon = s.key === 'web' ? '🌐' : s.key === 'api' ? '⚙️ ' : s.key === 'admin' ? '📊' : s.key === 'editor' ? '🎨' : s.key === 'superadmin' ? '🛡️ ' : '📦';
    const extra = (domainMode === 'local' && localTunnel && s.localSslUrl) ? ` | Local: ${s.localSslUrl}` : '';
    console.log(`    - ${icon} ${s.name.padEnd(16)}: ${colors.cyan}${s.publicUrl}${colors.reset} (Port ${s.port}${extra})`);
  });
  console.log('');

  // ----------------------------------------------------------------------------
  // STEP 5 (Optional): Start Named Cloudflared Tunnel in 'local' mode
  // ----------------------------------------------------------------------------
  if (domainMode === 'local' && localTunnel && cfToken) {
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}`);
    log('STEP 5', `Starting Named Cloudflared Tunnel (${cfDomain})...`, colors.cyan);
    console.log(`${colors.bright}------------------------------------------------------------------------------${colors.reset}\n`);

    await runCommand('local-tunnel.js', [`--cf-token=${cfToken}`]);
  }
}

main().catch(err => {
  console.error(`\n${colors.red}${colors.bright}✖ Pipeline Failed:${colors.reset} ${err.message}\n`);
  if (err.stack) {
    console.error(`${colors.dim}${err.stack}${colors.reset}\n`);
  }
  process.exit(1);
});
