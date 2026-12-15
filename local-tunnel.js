#!/usr/bin/env node

/**
 * ==============================================================================
 * SELF-HOSTED PUBLIC HTTPS TUNNEL (SSH Reverse Port Forwarding + Nginx/SSL)
 * ==============================================================================
 *
 * Exposes local Docker services over public HTTPS URLs using your own remote
 * server (SSH_HOST) with zero third-party tunnel providers (no Cloudflare/ngrok):
 *
 *   Public HTTPS -> SSH_HOST (Nginx + Let's Encrypt / sslip.io)
 *                -> SSH Reverse Tunnel (127.0.0.1:<remotePort>)
 *                -> Local Machine Docker (127.0.0.1:<localPort>)
 *
 * Usage:
 *   node scripts/local-tunnel.js
 *   node scripts/local-tunnel.js --mode=free
 *   node scripts/local-tunnel.js --mode=domain --target-domain=dunlin.io
 *   node scripts/local-tunnel.js --skip-ssl   # If Nginx/SSL is already configured
 * ==============================================================================
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('ssh2');

const ROOT_DIR = path.resolve(__dirname, '..');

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
        clientMaxBodySize: flags[`${key}-body-size`] || null,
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
            clientMaxBodySize: item.clientMaxBodySize || null,
            enabled: true
          };
        });
    }
  }

  return [];
}

function runSetupSsl(sslArgs) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.resolve(__dirname, 'setup-ssl-domain.js');
    log('SSL', 'Configuring Nginx & Let\'s Encrypt SSL on tunnel host...', colors.cyan);
    const child = spawn(process.execPath, [scriptPath, ...sslArgs], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: process.env
    });
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`setup-ssl-domain.js exited with code ${code}`));
    });
    child.on('error', reject);
  });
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

  const sshHost = getConf('host', 'SSH_HOST', null);
  const sshPort = parseInt(getConf('port', 'SSH_PORT', 22), 10);
  const sshUser = getConf('user', 'SSH_USER', null);
  const sshPass = getConf('pass', 'SSH_PASS', '');
  const sshKeyPath = getConf('key', 'SSH_KEY_PATH', null);

  if (!sshHost || !sshUser || (!sshPass && !sshKeyPath)) {
    console.error(`\n${colors.red}${colors.bright}✖ Error: Self-hosted tunnel requires SSH_HOST, SSH_USER, and SSH_KEY_PATH or SSH_PASS in .env.cicd or CLI flags.${colors.reset}\n`);
    process.exit(1);
  }

  const services = loadServices(flags, cicdEnv);
  if (services.length === 0) {
    console.error(`\n${colors.red}${colors.bright}✖ Error: No enabled services found in cicd.services.json or CLI flags.${colors.reset}\n`);
    process.exit(1);
  }

  const portOffset = parseInt(getConf('remote-port-offset', 'LOCAL_TUNNEL_PORT_OFFSET', '0'), 10) || 0;
  const tunnelDomainMode = (flags['tunnel-domain-mode'] || cicdEnv.LOCAL_TUNNEL_DOMAIN_MODE || (flags.mode === 'domain' ? 'domain' : 'free')).toLowerCase();
  const targetDomain = getConf('target-domain', 'TARGET_DOMAIN', 'dunlin.io');
  const sslEmail = getConf('email', 'SSL_EMAIL', `admin@${targetDomain}`);
  const skipSsl = flags['skip-ssl'] === true || flags['skip-ssl'] === 'true' || getConf('setup-ssl', 'SETUP_SSL', 'true') === 'false';

  const portMap = new Map();
  const tunnelMappings = services.map(svc => {
    const remotePort = svc.port + portOffset;
    portMap.set(remotePort, svc.port);
    const publicUrl = tunnelDomainMode === 'domain'
      ? `https://${svc.isApex ? targetDomain : `${svc.subdomain}.${targetDomain}`}${svc.path}`
      : `https://${svc.subdomain}-${sshHost}.sslip.io${svc.path}`;
    return { ...svc, remotePort, publicUrl };
  });

  const connConfig = {
    host: sshHost,
    port: sshPort,
    username: sshUser,
    keepaliveInterval: 15000,
    keepaliveCountMax: 6
  };

  if (sshKeyPath) {
    const resolvedKey = path.isAbsolute(sshKeyPath) ? sshKeyPath : path.resolve(ROOT_DIR, sshKeyPath);
    if (!fs.existsSync(resolvedKey)) {
      throw new Error(`SSH private key not found: ${resolvedKey}`);
    }
    connConfig.privateKey = fs.readFileSync(resolvedKey);
  }
  if (sshPass) {
    connConfig.password = sshPass;
  }

  const conn = new Client();

  conn.on('tcp connection', (info, accept, reject) => {
    const localPort = portMap.get(info.destPort);
    if (!localPort) {
      reject();
      return;
    }

    const stream = accept();
    const localSocket = net.connect({ host: '127.0.0.1', port: localPort });

    stream.pipe(localSocket);
    localSocket.pipe(stream);

    localSocket.on('error', err => {
      log('TUNNEL', `Local connection error on 127.0.0.1:${localPort} (${err.message})`, colors.yellow);
      stream.end();
    });

    stream.on('error', () => {
      localSocket.end();
    });
  });

  conn.on('ready', async () => {
    log('TUNNEL', `Connected to ${sshUser}@${sshHost}:${sshPort}`, colors.green);

    try {
      for (const svc of tunnelMappings) {
        await new Promise((resolve, reject) => {
          conn.forwardIn('127.0.0.1', svc.remotePort, err => {
            if (err) {
              return reject(new Error(`Failed to bind remote port 127.0.0.1:${svc.remotePort} on ${sshHost}: ${err.message}. Tip: stop remote services on that port or set LOCAL_TUNNEL_PORT_OFFSET=10000.`));
            }
            log('FORWARD', `${sshHost}:127.0.0.1:${svc.remotePort}  ==>  local 127.0.0.1:${svc.port} (${svc.key})`, colors.cyan);
            resolve();
          });
        });
      }

      if (!skipSsl) {
        const sslArgs = [
          `--host=${sshHost}`,
          `--user=${sshUser}`,
          `--port=${sshPort}`
        ];
        if (sshKeyPath) sslArgs.push(`--key=${sshKeyPath}`);
        if (sshPass) sslArgs.push(`--pass=${sshPass}`);

        if (tunnelDomainMode === 'domain') {
          sslArgs.push(`--target-domain=${targetDomain}`);
          sslArgs.push(`--email=${sslEmail}`);
        } else {
          sslArgs.push('--free-domain');
        }

        sslArgs.push(`--services=${tunnelMappings.map(s => s.key).join(',')}`);
        tunnelMappings.forEach(s => {
          sslArgs.push(`--${s.key}-port=${s.remotePort}`);
          sslArgs.push(`--${s.key}-sub=${s.subdomain}`);
          sslArgs.push(`--${s.key}-enabled=true`);
          if (s.isApex) sslArgs.push(`--${s.key}-apex=true`);
          if (s.path) sslArgs.push(`--${s.key}-path=${s.path}`);
          if (s.clientMaxBodySize) sslArgs.push(`--${s.key}-body-size=${s.clientMaxBodySize}`);
        });

        await runSetupSsl(sslArgs);
      }

      console.log(`\n${colors.green}${colors.bright}==============================================================================${colors.reset}`);
      console.log(`${colors.green}${colors.bright}         ✔ SELF-HOSTED HTTPS TUNNEL ACTIVE (Press Ctrl+C to stop)            ${colors.reset}`);
      console.log(`${colors.green}${colors.bright}==============================================================================${colors.reset}\n`);
      tunnelMappings.forEach(s => {
        console.log(`  - ${s.name.padEnd(24)}: ${colors.cyan}${s.publicUrl}${colors.reset} -> 127.0.0.1:${s.port}`);
      });
      console.log('');
    } catch (err) {
      log('TUNNEL', `Setup error: ${err.message}`, colors.red);
      conn.end();
      process.exit(1);
    }
  });

  conn.on('error', err => {
    log('TUNNEL', `SSH connection error: ${err.message}`, colors.red);
    process.exit(1);
  });

  const shutdown = () => {
    log('TUNNEL', 'Closing self-hosted SSH reverse tunnel...', colors.yellow);
    conn.end();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log('TUNNEL', `Connecting to ${sshUser}@${sshHost}:${sshPort}...`, colors.cyan);
  conn.connect(connConfig);
}

main().catch(err => {
  console.error(`\n${colors.red}${colors.bright}✖ Self-Hosted Tunnel Failed:${colors.reset} ${err.message}\n`);
  process.exit(1);
});
