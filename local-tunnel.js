#!/usr/bin/env node

/**
 * ==============================================================================
 * CLOUDFLARED HTTPS TUNNEL MANAGER (Docker-based, Cross-Platform)
 * ==============================================================================
 *
 * Exposes local Docker services over public HTTPS using Cloudflare Tunnel
 * (`cloudflare/cloudflared:latest` container — no local binary install needed):
 *
 * 1. Named Tunnel Mode (CLOUDFLARE_TUNNEL_TOKEN set):
 *    Runs `cloudflared tunnel --no-autoupdate run --token <TOKEN>` in Docker.
 *    Provides stable custom HTTPS subdomains (e.g. https://feedback.dunlin.io).
 *
 * 2. Quick Tunnel Mode (no token required):
 *    Runs one `cloudflared tunnel --url http://host.docker.internal:<port>`
 *    container per enabled service, captures the generated
 *    `https://<random>.trycloudflare.com` URLs, and writes them to
 *    `.cicd-local/tunnel-urls.json`.
 *
 * Usage:
 *   node scripts/local-tunnel.js
 *   node scripts/local-tunnel.js --cf-token=<TOKEN>
 *   node scripts/local-tunnel.js --quick
 * ==============================================================================
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const LOCAL_DIR = path.resolve(ROOT_DIR, '.cicd-local');
const URLS_FILE = path.resolve(LOCAL_DIR, 'tunnel-urls.json');

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m'
};

function log(prefix, msg, color = colors.cyan) {
  const ts = new Date().toLocaleTimeString('en-US', { hour12: false });
  console.log(`${colors.dim}[${ts}]${colors.reset} ${color}[${prefix}]${colors.reset} ${msg}`);
}

function parseArgs() {
  const args = process.argv.slice(2);
  const flags = {};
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
    }
  }
  return flags;
}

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

function loadServices(flags, env) {
  if (flags.services && typeof flags.services === 'string' && !flags.services.includes(':')) {
    return flags.services
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(key => ({
        key,
        name: key,
        port: parseInt(flags[`${key}-port`] || '3000', 10),
        subdomain: (flags[`${key}-sub`] || key).trim(),
        isApex: flags[`${key}-apex`] === 'true' || flags[`${key}-apex`] === true,
        path: (flags[`${key}-path`] || '').trim(),
        enabled: true
      }));
  }

  const candidateFiles = [
    flags['services-file'],
    env.SERVICES_FILE,
    path.resolve(ROOT_DIR, 'cicd.services.json'),
    path.resolve(ROOT_DIR, 'cicd.config.json'),
    path.resolve(ROOT_DIR, 'services.json')
  ].filter(Boolean);

  for (const f of candidateFiles) {
    const resolved = path.isAbsolute(f) ? f : path.resolve(ROOT_DIR, f);
    if (fs.existsSync(resolved)) {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed.services || []);
      return list
        .filter(item => item.enabled !== false)
        .map(item => {
          const key = (item.service || item.name || '').trim().toLowerCase();
          return {
            key,
            name: item.name || key,
            port: parseInt(item.port || 3000, 10),
            subdomain: (item.subdomain || item.sub || key).trim(),
            isApex: Boolean(item.isApex),
            path: (item.path || '').trim(),
            enabled: true
          };
        });
    }
  }

  return [];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForQuickTunnelUrl(containerName, timeoutMs = 30000) {
  const start = Date.now();
  const regex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

  while (Date.now() - start < timeoutMs) {
    const res = spawnSync('docker', ['logs', containerName], { encoding: 'utf8' });
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    const match = output.match(regex);
    if (match) {
      return match[0];
    }
    await sleep(1000);
  }

  throw new Error(`Timed out waiting for trycloudflare.com URL from container ${containerName}.`);
}

async function startNamedTunnel(token) {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const composePath = path.resolve(LOCAL_DIR, 'docker-compose.cloudflared.yml');

  const composeContent =
    `# Auto-generated by scripts/local-tunnel.js\n` +
    `services:\n` +
    `  cloudflared:\n` +
    `    image: cloudflare/cloudflared:latest\n` +
    `    container_name: dunlin-cloudflared\n` +
    `    restart: unless-stopped\n` +
    `    extra_hosts:\n` +
    `      - "host.docker.internal:host-gateway"\n` +
    `    command: tunnel --no-autoupdate run --token ${token}\n`;

  fs.writeFileSync(composePath, composeContent, 'utf8');
  log('CLOUDFLARED', 'Starting named Cloudflare Tunnel container (dunlin-cloudflared)...', colors.cyan);
  execFileSync('docker', ['compose', '-f', composePath, 'up', '-d', '--force-recreate'], {
    cwd: ROOT_DIR,
    stdio: 'inherit'
  });
  log('CLOUDFLARED', 'Named Cloudflare Tunnel is running in the background.', colors.green);
}

async function startQuickTunnels(services) {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
  const composePath = path.resolve(LOCAL_DIR, 'docker-compose.cloudflared.yml');

  const lines = [
    '# Auto-generated by scripts/local-tunnel.js (Quick Tunnels)',
    'services:'
  ];

  for (const svc of services) {
    const containerName = `dunlin-cloudflared-${svc.key}`;
    lines.push(
      `  cloudflared-${svc.key}:`,
      `    image: cloudflare/cloudflared:latest`,
      `    container_name: ${containerName}`,
      `    restart: unless-stopped`,
      `    extra_hosts:`,
      `      - "host.docker.internal:host-gateway"`,
      `    command: tunnel --no-autoupdate --url http://host.docker.internal:${svc.port}`
    );
  }

  fs.writeFileSync(composePath, lines.join('\n') + '\n', 'utf8');

  log('CLOUDFLARED', `Starting ${services.length} Quick Tunnel container(s) (no token required)...`, colors.cyan);
  execFileSync('docker', ['compose', '-f', composePath, 'up', '-d', '--force-recreate'], {
    cwd: ROOT_DIR,
    stdio: 'inherit'
  });

  const urlMap = {};
  for (const svc of services) {
    const containerName = `dunlin-cloudflared-${svc.key}`;
    const baseUrl = await waitForQuickTunnelUrl(containerName);
    const fullUrl = `${baseUrl}${svc.path || ''}`;
    urlMap[svc.key] = fullUrl;
    log('TUNNEL', `${svc.key.padEnd(16)} -> ${colors.green}${fullUrl}${colors.reset} (http://127.0.0.1:${svc.port})`, colors.cyan);
  }

  fs.writeFileSync(URLS_FILE, JSON.stringify(urlMap, null, 2) + '\n', 'utf8');
  log('CLOUDFLARED', `Saved active tunnel URLs to ${path.relative(ROOT_DIR, URLS_FILE)}`, colors.green);
  return urlMap;
}

async function main() {
  const flags = parseArgs();
  const cicdEnv = parseEnvFile(path.resolve(ROOT_DIR, '.env.cicd'));

  const getConf = (cliKey, envKey, fallback) => {
    if (flags[cliKey] !== undefined) return flags[cliKey];
    if (process.env[envKey] !== undefined) return process.env[envKey];
    if (cicdEnv[envKey] !== undefined) return cicdEnv[envKey];
    return fallback;
  };

  const cfToken = getConf('cf-token', 'CLOUDFLARE_TUNNEL_TOKEN', '');
  const forceQuick = flags.quick === true || flags.quick === 'true';

  if (cfToken && !forceQuick) {
    await startNamedTunnel(cfToken);
    return;
  }

  const services = loadServices(flags, cicdEnv);
  if (services.length === 0) {
    throw new Error('No enabled services found in cicd.services.json or CLI flags.');
  }

  await startQuickTunnels(services);
}

main().catch(err => {
  console.error(`\n${colors.red}${colors.bright}✖ Cloudflared Tunnel Failed:${colors.reset} ${err.message}\n`);
  process.exit(1);
});
