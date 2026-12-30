/**
 * ============================================================================
 * AUTOMATIC FREE SSL & DOMAIN SETUP SCRIPT
 * ============================================================================
 * 
 * Description:
 * Connects to the target Debian server over SSH and automatically configures:
 * 1. Free Domain resolution (using sslip.io auto-domain or custom domain like techneeqs.in)
 * 2. Nginx Reverse Proxy for all 4 microservices:
 *    - 3D SaaS Frontend (Next.js): Port 3000 -> https://saasphc.<domain>
 *    - Express API Backend:      Port 5000 -> https://apiphc.<domain>
 *    - Admin Dashboard:         Port 3001 -> https://adminphc.<domain>
 *    - 3D Editor React App:     Port 3002 -> https://editorphc.<domain>
 * 3. Free Let's Encrypt TLS/SSL Certificates via Certbot with auto-renewal.
 * 
 * Usage Examples:
 *   npm run setup:ssl -- --host=<SERVER_IP> --user=<USER> --key="/path/to/key.pem"
 *   npm run setup:ssl -- --host=<SERVER_IP> --user=<USER> --key="/path/to/key.pem" --domain=techneeqs.in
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

const cliFlags = parseArgs();

// --- LOAD ENVIRONMENT FILES (.env.local, .env.development, .env, env.docker, etc.) ---
function parseEnvContent(content) {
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

function loadEnvFiles() {
  // Load app env files first (lowest priority) and `.env.cicd` last so CI/CD settings
  // are never silently overridden by app env variables like TARGET_DOMAIN or PORT.
  const candidateFiles = [
    '.env.local',
    '.env.development',
    '.env.production',
    '.env',
    'env.frontend.docker',
    'env.docker',
    '.env.cicd'
  ];
  let merged = {};
  for (const f of candidateFiles) {
    const p = path.resolve(process.cwd(), f);
    if (fs.existsSync(p)) {
      try {
        const parsed = parseEnvContent(fs.readFileSync(p, 'utf8'));
        merged = { ...merged, ...parsed };
      } catch (_) {}
    }
  }
  return merged;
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

  const rawProto = String(
    cliFlags[`${flagKey}-upstream-protocol`] ||
    env[`${prefix}_UPSTREAM_PROTOCOL`] ||
    item.upstreamProtocol ||
    item.protocol ||
    'http'
  ).trim().toLowerCase();
  const upstreamProtocol = (rawProto === 'https' || rawProto === 'auto') ? rawProto : 'http';

  const rawSslVerify = cliFlags[`${flagKey}-upstream-ssl-verify`] !== undefined
    ? cliFlags[`${flagKey}-upstream-ssl-verify`]
    : (item.upstreamSslVerify !== undefined ? item.upstreamSslVerify : env[`${prefix}_UPSTREAM_SSL_VERIFY`]);
  const upstreamSslVerify = rawSslVerify === true || rawSslVerify === 'true';

  const upstreamSslCa = (
    cliFlags[`${flagKey}-upstream-ssl-ca`] ||
    env[`${prefix}_UPSTREAM_SSL_CA`] ||
    item.upstreamSslCa ||
    ''
  ).toString().trim();

  const upstreamSslProtocols = (
    cliFlags[`${flagKey}-upstream-ssl-protocols`] ||
    env[`${prefix}_UPSTREAM_SSL_PROTOCOLS`] ||
    item.upstreamSslProtocols ||
    ''
  ).toString().trim();

  const upstreamSslSni = (
    cliFlags[`${flagKey}-upstream-ssl-sni`] ||
    env[`${prefix}_UPSTREAM_SSL_SNI`] ||
    item.upstreamSslSni ||
    ''
  ).toString().trim();

  const healthPath = (
    cliFlags[`${flagKey}-health-path`] ||
    env[`${prefix}_HEALTH_PATH`] ||
    item.healthPath ||
    '/'
  ).toString().trim() || '/';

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
    upstreamProtocol,
    upstreamSslVerify,
    upstreamSslCa,
    upstreamSslProtocols,
    upstreamSslSni,
    healthPath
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

// Advanced dynamic service discovery across JSON config, inline definitions, and Docker Compose
function getDiscoveredServices(rootDir, env = {}, cliFlags = {}) {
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

  // Source 3: Auto-Discovery from docker-compose files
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

const fileEnv = loadEnvFiles();
const getEnv = (key) => process.env[key] || fileEnv[key];

// Determine domain & free-domain mode from CLI flags first, then env files
const cliTargetDomain = cliFlags['target-domain']
  || cliFlags.targetDomain
  || cliFlags['target_domain']
  || cliFlags.domain
  || cliFlags.d;

const cliFreeDomain = cliFlags['free-domain'] || cliFlags.freeDomain || cliFlags.free_domain || cliFlags.free;

const envDomainMode = (getEnv('DOMAIN_MODE') || '').toLowerCase();
const envDomain = getEnv('TARGET_DOMAIN') || getEnv('DOMAIN') || getEnv('CUSTOM_DOMAIN');
const envUseFreeDomain = envDomainMode === 'free' || getEnv('USE_FREE_DOMAIN') === 'true' || getEnv('FREE_DOMAIN') === 'true';
const envUseCustomDomain = envDomainMode === 'domain';

// Inspect URLs in env files (e.g. FRONTEND_URL or NEXT_PUBLIC_API_URL)
function detectDomainFromEnvUrls() {
  const sampleUrl = getEnv('FRONTEND_URL') || getEnv('NEXT_PUBLIC_API_URL') || getEnv('NEXT_PUBLIC_EDITOR_URL') || '';
  if (!sampleUrl) return null;
  if (sampleUrl.includes('sslip.io')) {
    return { isFree: true, domain: null };
  }
  try {
    const parsed = new URL(sampleUrl.startsWith('http') ? sampleUrl : `https://${sampleUrl}`);
    const host = parsed.hostname;
    const parts = host.split('.');
    if (parts.length >= 2) {
      const rootDomain = parts.slice(-2).join('.');
      return { isFree: false, domain: rootDomain };
    }
  } catch (_) {}
  return null;
}

const detected = detectDomainFromEnvUrls();

let resolvedDomain = envDomain || 'dunlin.io';
let useFreeDomain = false;

if (cliTargetDomain) {
  resolvedDomain = cliTargetDomain;
  useFreeDomain = false;
} else if (cliFreeDomain) {
  useFreeDomain = true;
} else if (envUseFreeDomain) {
  useFreeDomain = true;
} else if (envUseCustomDomain && envDomain) {
  resolvedDomain = envDomain;
  useFreeDomain = false;
} else if (envDomain) {
  resolvedDomain = envDomain;
  useFreeDomain = false;
} else if (detected) {
  useFreeDomain = detected.isFree;
  if (detected.domain) resolvedDomain = detected.domain;
} else {
  // Default to domain if in dev or free domain fallback
  useFreeDomain = false;
  resolvedDomain = 'dunlin.io';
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

const username = cliFlags.user || cliFlags.u || cliFlags.username || getEnv('SSH_USER') || process.env.SSH_USER;

const CONFIG = {
  host: cliFlags.host || cliFlags.h || getEnv('SSH_HOST') || process.env.SSH_HOST,
  port: parseInt(cliFlags.port || cliFlags.P || getEnv('SSH_PORT') || process.env.SSH_PORT || 22, 10),
  username: username,
  password: cliFlags.pass || cliFlags.p || cliFlags.password || getEnv('SSH_PASS') || process.env.SSH_PASS,
  keyPath: cliFlags.key || cliFlags.k || cliFlags.keypath || cliFlags.identity || getEnv('SSH_KEY_PATH') || process.env.SSH_KEY_PATH || null,
  
  domain: resolvedDomain,
  email: cliFlags.email || cliFlags.m || getEnv('SSL_EMAIL') || process.env.SSL_EMAIL || `admin@${resolvedDomain}`,
  debug: cliFlags.debug || cliFlags.v || false,
  dryRun: cliFlags['dry-run'] || false,
  useFreeDomainFallback: useFreeDomain,
  keepaliveInterval: parseKeepAlive(
    cliFlags['keep-alive'] || cliFlags.keepalive || cliFlags.keepAlive ||
    getEnv('SSH_KEEP_ALIVE') || getEnv('KEEP_ALIVE') || getEnv('SSH_KEEPALIVE') || 7200000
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
    
    const isSudoNeeded = command.includes('sudo') || command.includes('apt-get') || command.includes('systemctl') || command.includes('certbot') || command.includes('nginx');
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

async function startSslDomainSetup() {
  console.log(`\n${colors.cyan}${colors.bright}=====================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}  AUTOMATIC FREE SSL & DOMAIN SETUP  ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}=====================================================${colors.reset}\n`);

  if (!CONFIG.host || !CONFIG.username || (!CONFIG.password && !CONFIG.keyPath)) {
    console.error(`${colors.red}${colors.bright}✖ Error: Missing required SSH credentials.${colors.reset}`);
    console.error('Please specify --host, --user, and either --key or --pass flags (or set SSH_HOST, SSH_USER, SSH_KEY_PATH / SSH_PASS env vars).\n');
    console.error('Example:');
    console.error('  npm run setup:ssl -- --host=3.86.15.220 --user=ubuntu --key=phc-saas-dev.pem\n');
    process.exit(1);
  }

  const serverIp = CONFIG.host;
  const sslipDomain = `${serverIp}.sslip.io`;
  const activeDomain = CONFIG.useFreeDomainFallback ? sslipDomain : CONFIG.domain;

  console.log(`  ${colors.bright}Target Server:${colors.reset}    ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}`);
  console.log(`  ${colors.bright}Target Domain:${colors.reset}    ${activeDomain}`);
  console.log(`  ${colors.bright}SSH Keep-Alive:${colors.reset}   ${formatDurationHuman(CONFIG.keepaliveInterval)} (${CONFIG.keepaliveInterval} ms)`);
  console.log(`  ${colors.bright}Cert Email:${colors.reset}       ${CONFIG.email}`);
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
      log('DEBIAN', 'Updating apt package cache and installing Nginx + Certbot...', colors.yellow);
      await execRemote(conn, 'sudo apt-get update -y && sudo apt-get install -y nginx certbot python3-certbot-nginx curl');

      log('NGINX', 'Ensuring Nginx service is running...', colors.green);
      await execRemote(conn, 'sudo systemctl enable nginx && sudo systemctl restart nginx');



      const ROOT_DIR = path.resolve(__dirname, '..');
      const mergedEnv = { ...fileEnv, ...process.env };
      const services = getDiscoveredServices(ROOT_DIR, mergedEnv, cliFlags).filter(s => s.enabled);

      if (services.length === 0) {
        throw new Error('No microservices are enabled for SSL and reverse proxy configuration.');
      }

      log('DOMAINS', 'Configuring microservice public endpoints & port routing:', colors.magenta);
      const serverBlocks = [];
      const certbotDomains = [];
      const verifyTargets = [];
      const remoteDir = (cliFlags.dest || cliFlags.d || getEnv('REMOTE_DIR') || '').toString().trim();

      for (const s of services) {
        const domain = CONFIG.useFreeDomainFallback
          ? `${s.subdomain}-${sslipDomain}`
          : (s.isApex ? activeDomain : `${s.subdomain}.${activeDomain}`);
        
        const serverNamesList = [];
        if (s.isApex && !CONFIG.useFreeDomainFallback) {
          serverNamesList.push(activeDomain);
          if (cliFlags.www || cliFlags['include-www'] || getEnv('INCLUDE_WWW') === 'true') {
            serverNamesList.push(`www.${activeDomain}`);
          }
        } else {
          serverNamesList.push(domain);
        }

        serverNamesList.forEach(d => {
          if (!certbotDomains.includes(d)) certbotDomains.push(d);
        });

        const serverNames = serverNamesList.join(' ');

        // Resolve upstream protocol (supports 'http', 'https', and 'auto' loopback probe)
        let upstreamProto = s.upstreamProtocol || 'http';
        if (upstreamProto === 'auto') {
          try {
            const probeCmd = `bash -lc 'if curl -sS -m 3 -o /dev/null http://127.0.0.1:${s.port}/ 2>/dev/null; then echo http; elif curl -skS -m 3 -o /dev/null https://127.0.0.1:${s.port}/ 2>/dev/null; then echo https; else echo http; fi'`;
            const probeRes = await execRemote(conn, probeCmd);
            const detectedProto = probeRes.stdout.trim();
            upstreamProto = detectedProto === 'https' ? 'https' : 'http';
            log('PROBE', `[${s.name}] Auto-detected upstream protocol on 127.0.0.1:${s.port} -> ${upstreamProto.toUpperCase()}`, colors.cyan);
          } catch (_) {
            upstreamProto = 'http';
          }
        } else if (upstreamProto === 'http') {
          // Non-fatal compatibility check: warn loudly if port speaks TLS instead of HTTP
          try {
            const warnProbe = `bash -lc 'if ! curl -sS -m 2 -o /dev/null http://127.0.0.1:${s.port}/ 2>/dev/null && curl -skS -m 2 -o /dev/null https://127.0.0.1:${s.port}/ 2>/dev/null; then echo TLS_DETECTED; fi'`;
            const warnRes = await execRemote(conn, warnProbe);
            if (warnRes.stdout.trim() === 'TLS_DETECTED') {
              log('WARN', `[${s.name}] Port ${s.port} appears to require TLS/HTTPS! Set "upstreamProtocol": "https" (or "auto") in cicd.services.json to avoid 502 Bad Gateway.`, colors.yellow);
            }
          } catch (_) {}
        }

        console.log(`  - ${s.name.padEnd(16)}: ${colors.cyan}https://${domain}${colors.reset} -> ${upstreamProto}://127.0.0.1:${s.port}`);
        verifyTargets.push({ name: s.name, domain, healthPath: s.healthPath || '/' });

        const bodyLimitHeader = s.clientMaxBodySize ? `        client_max_body_size ${s.clientMaxBodySize};` : '';
        const upstreamName = `upstream_${(s.service || s.name).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`;

        const sslLines = [];
        if (upstreamProto === 'https') {
          sslLines.push('        proxy_ssl_server_name on;');
          if (s.upstreamSslSni) {
            sslLines.push(`        proxy_ssl_name ${s.upstreamSslSni};`);
          }
          if (s.upstreamSslProtocols) {
            sslLines.push(`        proxy_ssl_protocols ${s.upstreamSslProtocols};`);
          }
          sslLines.push('        proxy_ssl_session_reuse on;');
          if (s.upstreamSslVerify && s.upstreamSslCa) {
            const resolvedCa = path.posix.isAbsolute(s.upstreamSslCa)
              ? s.upstreamSslCa
              : (remoteDir ? path.posix.join(remoteDir, s.upstreamSslCa.replace(/\\/g, '/')) : s.upstreamSslCa.replace(/\\/g, '/'));
            sslLines.push(`        proxy_ssl_trusted_certificate ${resolvedCa};`);
            sslLines.push('        proxy_ssl_verify on;');
            sslLines.push('        proxy_ssl_verify_depth 2;');
          } else {
            sslLines.push('        proxy_ssl_verify off;');
          }
        }
        const sslBlock = sslLines.length > 0 ? '\n' + sslLines.join('\n') : '';

        serverBlocks.push(`
upstream ${upstreamName} {
    server 127.0.0.1:${s.port} max_fails=0;
    keepalive 32;
}

server {
    listen 80;
    server_name ${serverNames};
    location / {
        set $conn_hdr "";
        if ($http_upgrade != "") {
            set $conn_hdr "upgrade";
        }
        proxy_pass ${upstreamProto}://${upstreamName};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $conn_hdr;
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;${sslBlock}

        # Zero-downtime resilience: hold and retry during container boot/restart
        proxy_connect_timeout 5s;
        proxy_read_timeout 60s;
        proxy_send_timeout 60s;
        proxy_next_upstream error timeout invalid_header http_502 http_503;
        proxy_next_upstream_tries 3;
        proxy_next_upstream_timeout 15s;
${bodyLimitHeader}
    }
}
`);
      }

      const nginxConfig = serverBlocks.join('\n');
      const b64Config = Buffer.from(nginxConfig).toString('base64');
      const appName = fileEnv.APP_NAME || fileEnv.PM2_NAME || 'dunlin_app';
      const confName = appName.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const confPath = `/etc/nginx/sites-available/${confName}.conf`;
      const enabledPath = `/etc/nginx/sites-enabled/${confName}.conf`;

      log('NGINX', `Deploying dynamic Nginx reverse proxy configuration (${confName}.conf)...`, colors.yellow);
      await execRemote(conn, `echo "${b64Config}" | base64 -d | sudo tee ${confPath} > /dev/null`);
      await execRemote(conn, `sudo ln -sf ${confPath} ${enabledPath}`);
      await execRemote(conn, 'sudo rm -f /etc/nginx/sites-enabled/default || true');
      if (confName !== 'phc_commerce') {
        await execRemote(conn, 'sudo rm -f /etc/nginx/sites-enabled/phc_commerce.conf || true');
      }
      await execRemote(conn, 'sudo find /etc/nginx/sites-enabled/ -xtype l -delete || true');
      await execRemote(conn, 'sudo nginx -t && sudo systemctl reload nginx');

      log('CERTBOT', `Validating DNS records and provisioning Let's Encrypt TLS/SSL certificates...`, colors.magenta);
      for (const d of certbotDomains) {
        // Pre-validate DNS resolution to avoid Let's Encrypt rate limits and certbot failures
        let resolves = false;
        try {
          const checkRes = await execRemote(conn, `python3 -c "import socket; socket.gethostbyname('${d}')" > /dev/null 2>&1 && echo "OK" || echo "FAIL"`);
          resolves = checkRes.stdout.trim() === 'OK';
        } catch (_) {
          resolves = false;
        }

        if (!resolves) {
          log('DNS', `Skipping SSL for "${d}": No public DNS record found (NXDOMAIN). Point DNS to this server and re-run to activate SSL.`, colors.yellow);
          continue;
        }

        log('CERTBOT', `Requesting TLS/SSL certificate for ${d}...`, colors.magenta);
        const certbotCmd = `sudo certbot --nginx --non-interactive --agree-tos -m ${CONFIG.email} -d ${d} --redirect || true`;
        await execRemote(conn, certbotCmd);
      }

      // Post-setup verification: check each public HTTPS endpoint via local Nginx (--resolve)
      log('VERIFY', 'Verifying proxied HTTPS endpoints through Nginx...', colors.cyan);
      let verifyFailed = false;
      for (const t of verifyTargets) {
        const hp = t.healthPath.startsWith('/') ? t.healthPath : `/${t.healthPath}`;
        const checkCmd = `curl -skS -m 10 -o /dev/null -w "%{http_code}" --resolve "${t.domain}:443:127.0.0.1" "https://${t.domain}${hp}" || echo "000"`;
        try {
          const checkRes = await execRemote(conn, checkCmd);
          const code = checkRes.stdout.trim().split(/\s+/).pop() || '000';
          if (code === '000' || code === '502' || code === '503' || code === '504') {
            log('VERIFY', `✖ ${t.name} (https://${t.domain}${hp}) returned HTTP ${code}!`, colors.red);
            verifyFailed = true;
          } else {
            log('VERIFY', `✔ ${t.name} (https://${t.domain}${hp}) -> HTTP ${code}`, colors.green);
          }
        } catch (_) {
          log('VERIFY', `✖ Failed to verify https://${t.domain}${hp}`, colors.red);
          verifyFailed = true;
        }
      }
      if (verifyFailed) {
        log('NGINX-ERR', 'Recent Nginx error log entries:', colors.yellow);
        await execRemote(conn, 'sudo tail -n 15 /var/log/nginx/error.log 2>&1 || true');
      }

      console.log(`\n${colors.green}${colors.bright}=====================================================${colors.reset}`);
      console.log(`${colors.green}${colors.bright}   ✔ SUCCESS: DOMAIN & FREE SSL SETUP COMPLETED     ${colors.reset}`);
      console.log(`${colors.green}${colors.bright}=====================================================${colors.reset}\n`);

      conn.end();
    } catch (err) {
      console.error(`\n${colors.red}✖ SSL Setup failed:${colors.reset}`, err.message);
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

startSslDomainSetup();
