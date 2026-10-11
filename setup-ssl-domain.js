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
 *   Host:     --host / -h / process.env.SSH_HOST
 *   User:     --user / -u / process.env.SSH_USER
 *   Password: --pass / -p / process.env.SSH_PASS
 *   Key Path: --key / -k / --identity / process.env.SSH_KEY_PATH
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
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      env[key] = val;
    }
  }
  return env;
}

function loadEnvFiles() {
  const candidateFiles = [
    '.env.cicd',
    'env.docker',
    'env.frontend.docker',
    '.env',
    '.env.production',
    '.env.development',
    '.env.local'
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

const username = cliFlags.user || cliFlags.u || cliFlags.username || getEnv('SSH_USER') || process.env.SSH_USER;

const CONFIG = {
  host: cliFlags.host || cliFlags.h || getEnv('SSH_HOST') || process.env.SSH_HOST,
  port: parseInt(cliFlags.port || cliFlags.P || getEnv('SSH_PORT') || process.env.SSH_PORT || 22, 10),
  username: username,
  password: cliFlags.pass || cliFlags.p || cliFlags.password || getEnv('SSH_PASS') || process.env.SSH_PASS,
  keyPath: cliFlags.key || cliFlags.k || cliFlags.keypath || cliFlags.identity || getEnv('SSH_KEY_PATH') || process.env.SSH_KEY_PATH || null,
  
  domain: resolvedDomain,
  email: cliFlags.email || cliFlags.m || getEnv('SSL_EMAIL') || process.env.SSL_EMAIL || `admin@${resolvedDomain}`,
  
  webEnabled: cliFlags['web-enabled'] !== undefined ? (cliFlags['web-enabled'] === true || cliFlags['web-enabled'] === 'true') : (getEnv('WEB_ENABLED') !== 'false'),
  webSubdomain: cliFlags['web-sub'] || getEnv('WEB_SUBDOMAIN') || 'saasphc',
  webPort: parseInt(cliFlags['web-port'] || getEnv('WEB_PORT') || 3000, 10),

  apiEnabled: cliFlags['api-enabled'] !== undefined ? (cliFlags['api-enabled'] === true || cliFlags['api-enabled'] === 'true') : (getEnv('API_ENABLED') !== 'false'),
  apiSubdomain: cliFlags['api-sub'] || getEnv('API_SUBDOMAIN') || 'apiphc',
  apiPort: parseInt(cliFlags['api-port'] || getEnv('API_PORT') || 5000, 10),

  adminEnabled: cliFlags['admin-enabled'] !== undefined ? (cliFlags['admin-enabled'] === true || cliFlags['admin-enabled'] === 'true') : (getEnv('ADMIN_ENABLED') !== 'false'),
  adminSubdomain: cliFlags['admin-sub'] || getEnv('ADMIN_SUBDOMAIN') || 'adminphc',
  adminPort: parseInt(cliFlags['admin-port'] || getEnv('ADMIN_PORT') || 3001, 10),

  editorEnabled: cliFlags['editor-enabled'] !== undefined ? (cliFlags['editor-enabled'] === true || cliFlags['editor-enabled'] === 'true') : (getEnv('EDITOR_ENABLED') !== 'false'),
  editorSubdomain: cliFlags['editor-sub'] || getEnv('EDITOR_SUBDOMAIN') || 'editorphc',
  editorPort: parseInt(cliFlags['editor-port'] || getEnv('EDITOR_PORT') || 3002, 10),

  superadminEnabled: cliFlags['superadmin-enabled'] !== undefined ? (cliFlags['superadmin-enabled'] === true || cliFlags['superadmin-enabled'] === 'true') : (getEnv('SUPERADMIN_ENABLED') !== 'false'),
  superadminSubdomain: cliFlags['superadmin-sub'] || getEnv('SUPERADMIN_SUBDOMAIN') || 'superadminphc',
  superadminPort: parseInt(cliFlags['superadmin-port'] || getEnv('SUPERADMIN_PORT') || 3003, 10),
  
  debug: cliFlags.debug || cliFlags.v || false,
  useFreeDomainFallback: useFreeDomain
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
  console.log(`  ${colors.bright}Cert Email:${colors.reset}       ${CONFIG.email}`);
  console.log(`  ${colors.bright}Debug Mode:${colors.reset}       ${CONFIG.debug ? 'ENABLED' : 'DISABLED'}\n`);

  const conn = new Client();

  conn.on('ready', async () => {
    log('SSH', `Authentication successful!`, colors.green);

    try {
      log('DEBIAN', 'Updating apt package cache and installing Nginx + Certbot...', colors.yellow);
      await execRemote(conn, 'sudo apt-get update -y && sudo apt-get install -y nginx certbot python3-certbot-nginx curl');

      log('NGINX', 'Ensuring Nginx service is running...', colors.green);
      await execRemote(conn, 'sudo systemctl enable nginx && sudo systemctl restart nginx');



      const services = getDiscoveredServices(fileEnv, cliFlags).filter(s => s.enabled);

      if (services.length === 0) {
        throw new Error('No microservices are enabled for SSL and reverse proxy configuration.');
      }

      log('DOMAINS', 'Configuring microservice public endpoints & port routing:', colors.magenta);
      const serverBlocks = [];
      const certbotDomains = [];

      for (const s of services) {
        const domain = CONFIG.useFreeDomainFallback
          ? `${s.subdomain}-${sslipDomain}`
          : `${s.subdomain}.${activeDomain}`;
        
        certbotDomains.push(domain);

        const serverNames = (s.isApex && !CONFIG.useFreeDomainFallback)
          ? `${domain} ${activeDomain} www.${activeDomain}`
          : domain;

        console.log(`  - ${s.name.padEnd(16)}: ${colors.cyan}https://${domain}${colors.reset} -> http://127.0.0.1:${s.port}`);

        const bodyLimitHeader = s.clientMaxBodySize ? `        client_max_body_size ${s.clientMaxBodySize};` : '';

        serverBlocks.push(`
server {
    listen 80;
    server_name ${serverNames};
    location / {
        proxy_pass http://127.0.0.1:${s.port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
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
      await execRemote(conn, 'sudo nginx -t && sudo systemctl reload nginx');

      log('CERTBOT', `Provisioning Let's Encrypt TLS/SSL certificates for ${certbotDomains.join(', ')}...`, colors.magenta);
      const certbotArgs = certbotDomains.map(d => `-d ${d}`).join(' ');
      const certbotCmd = `sudo certbot --nginx --non-interactive --agree-tos -m ${CONFIG.email} ${certbotArgs} --redirect || true`;
      await execRemote(conn, certbotCmd);

      if (!CONFIG.useFreeDomainFallback && services.some(s => s.isApex)) {
        log('CERTBOT', `Attempting TLS/SSL certificates for apex domains: ${activeDomain}, www.${activeDomain}...`, colors.magenta);
        const certbotApexCmd = `sudo certbot --nginx --non-interactive --agree-tos -m ${CONFIG.email} -d ${activeDomain} -d www.${activeDomain} --redirect || true`;
        await execRemote(conn, certbotApexCmd);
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
      keepaliveInterval: 10000
    };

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
        options.password = config.password;
      }
    } else {
      options.password = config.password;
    }

    return options;
  }

  log('SSH', `Connecting to ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}...`, colors.yellow);
  conn.connect(getSshConnectOptions(CONFIG));
}

startSslDomainSetup();
