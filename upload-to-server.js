#!/usr/bin/env node

/**
 * ==============================================================================
 * SERVER DEPLOYMENT & UPLOAD SCRIPT
 * ==============================================================================
 *
 * OVERVIEW & USAGE INSTRUCTIONS:
 * ------------------------------
 *
 * 1. FULL UPLOAD MODE (Default):
 *    Streams the full repository (~700MB of 3D models, textures, images, and code)
 *    at maximum SSH network speed (~7.5 MB/s) into remote tar.
 *    Command:
 *      npm run upload
 *      node scripts/upload-to-server.js
 *
 * 2. QUICK INCREMENTAL SYNC MODE (--quick):
 *    Only uploads the files you modified, added, or edited locally (takes 1-2 seconds).
 *    Command:
 *      npm run upload -- --quick
 *      node scripts/upload-to-server.js --quick
 *
 * 3. CLEAN FRESH RE-DEPLOY MODE (--clean):
 *    Clears/wipes `/home/main/phc_commerce` on the remote server before extracting.
 *    Command:
 *      npm run upload -- --clean
 *      node scripts/upload-to-server.js --clean
 *
 * 4. DEBUG LOGS MODE (--debug / -v):
 *    Enables verbose logging, timestamped step-by-step traces, SFTP file put progress,
 *    and real-time extraction progress.
 *    Command:
 *      npm run upload -- --debug
 *      node scripts/upload-to-server.js --debug
 *
 * 5. SSH PRIVATE KEY / CUSTOM CREDENTIALS MODE (--key, --host, --user, --pass):
 *    Command:
 *      npm run upload -- --host=<SERVER_IP> --user=<USER> --key="/path/to/key.pem"
 *      npm run upload -- --host=<SERVER_IP> --user=<USER> --pass="<PASSWORD>"
 *
 * CREDENTIAL FLAGS:
 * --------------------
 *   Host:       --host / -h / process.env.SSH_HOST
 *   User:       --user / -u / process.env.SSH_USER
 *   Password:   --pass / -p / process.env.SSH_PASS
 *   Key Path:   --key / -k / --identity / process.env.SSH_KEY_PATH
 *   Keep Alive: --keep-alive / --keepalive / process.env.SSH_KEEP_ALIVE (default: 7200000ms / 2hrs)
 *   Dest:       /home/<user>/phc_commerce (--dest / -d / process.env.SSH_DEST)
 *   Port:       22 (--port / -P / process.env.SSH_PORT)
 *   Excluded:   node_modules (root and all subprojects)
 * ==============================================================================
 */

const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { spawn, execSync } = require('child_process');

// CLI Argument & NPM Config Parsing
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

const CONFIG = {
  host: cliFlags.host || cliFlags.h || getVal('SSH_HOST'),
  port: parseInt(cliFlags.port || cliFlags.P || getVal('SSH_PORT', 22), 10),
  username: username,
  password: cliFlags.pass || cliFlags.p || cliFlags.password || getVal('SSH_PASS'),
  keyPath: cliFlags.key || cliFlags.k || cliFlags.keypath || cliFlags.identity || getVal('SSH_KEY_PATH', null),
  remoteDir: cliFlags.dest || cliFlags.d || cliFlags.dir || getVal('REMOTE_DIR') || getVal('SSH_DEST') || (username ? `/home/${username}/phc_commerce` : null),
  clean: Boolean(cliFlags.clean || cliFlags.c || cliFlags.wipe),
  dryRun: cliFlags['dry-run'] || false,
  debug: cliFlags.debug || cliFlags.verbose || cliFlags.v || process.env.DEBUG === 'true' || getVal('VERBOSE') === 'true',
  quick: cliFlags.quick || cliFlags.diff || cliFlags.fast || getVal('QUICK_SYNC') === 'true' || false,
  keepaliveInterval: parseKeepAlive(
    cliFlags['keep-alive'] || cliFlags.keepalive || cliFlags.keepAlive ||
    getVal('SSH_KEEP_ALIVE') || getVal('KEEP_ALIVE') || getVal('SSH_KEEPALIVE') || 7200000
  )
};

const ROOT_DIR = path.resolve(__dirname, '..');
const REMOTE_TEMP_ARCHIVE = `/home/${CONFIG.username}/phc_upload_temp_${Date.now()}.tar.gz`;

// Terminal Colors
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

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function formatDuration(ms) {
  const seconds = (ms / 1000).toFixed(1);
  return `${seconds}s`;
}

// Ignore patterns for directory traversal & archive creation
const IGNORE_PATTERNS = [
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'coverage',
  '.DS_Store',
  '*.log',
  '*.tmp',
  'tmp',
  'phc_ci_cd.pem',
  'phc-saas-dev.pem',
  'phc_upload_temp_*.tar.gz'
];

function shouldIgnorePath(relativePath) {
  const normalized = relativePath.replace(/\\/g, '/');
  const parts = normalized.split('/');

  if (parts.includes('node_modules') || parts.includes('.git') || parts.includes('.next') || parts.includes('scratch') || parts.includes('dist') || parts.includes('build')) {
    return true;
  }

  const baseName = path.basename(normalized);
  if (baseName.endsWith('.log') || baseName === '.DS_Store' || baseName.startsWith('phc_upload_temp_') || baseName.endsWith('.pem')) {
    return true;
  }

  return false;
}

// Remote Command Execution over SSH Socket
function execRemote(conn, command, showOutput = CONFIG.debug) {
  return new Promise((resolve, reject) => {
    debugLog('REMOTE_EXEC', `Executing: ${command}`);

    const isSudoNeeded = command.includes('sudo') || command.includes('docker') || command.includes('apt-get');
    const baseCmd = command.replace(/^sudo -S\s+|^sudo\s+/, '');
    const b64 = Buffer.from(baseCmd).toString('base64');
    const sudoCmd = isSudoNeeded && CONFIG.password
      ? `echo "${CONFIG.password}" | sudo -S bash -c "$(echo ${b64} | base64 -d)"`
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
          const res = new String(stdout.trim());
          res.stdout = stdout.trim();
          res.stderr = stderr.trim();
          res.code = code;
          resolve(res);
        } else {
          reject(new Error(`Remote command failed (code ${code}): ${stderr || stdout}`));
        }
      });
    });
  });
}

// Fast streaming deployment: tar czf - . | ssh exec cat > remote_archive.tar.gz
function highSpeedSshStream(conn) {
  return new Promise((resolve, reject) => {
    log('UPLOAD', `Streaming codebase via high-speed SSH socket to ${REMOTE_TEMP_ARCHIVE}...`, colors.cyan);

    const execCommand = `cat > "${REMOTE_TEMP_ARCHIVE}"`;
    debugLog('STREAM', `Remote target: ${execCommand}`);

    conn.exec(execCommand, (err, stream) => {
      if (err) return reject(err);

      // Spawn local tar process excluding node_modules and build dirs
      const tarArgs = [
        'czf',
        '-',
        '--exclude=node_modules',
        '--exclude=*/node_modules/*',
        '--exclude=.git',
        '--exclude=.next',
        '--exclude=dist',
        '--exclude=build',
        '--exclude=scratch',
        '--exclude=*.log',
        '--exclude=phc_upload_temp_*.tar.gz',
        '--exclude=*.pem',
        '--exclude=._*',
        '--exclude=.DS_Store',
        '.'
      ];

      debugLog('LOCAL_TAR', `Spawning: tar ${tarArgs.join(' ')}`);
      const tarProcess = spawn('tar', tarArgs, {
        cwd: ROOT_DIR,
        // Stop macOS bsdtar from embedding AppleDouble (._*) metadata files
        env: { ...process.env, COPYFILE_DISABLE: '1' }
      });

      let transferredBytes = 0;
      const startTime = Date.now();
      let lastDrawTime = 0;
      let lastLogTime = 0;

      // Drain remote stdout/stderr so ssh2 can emit 'close' once `cat` exits
      stream.resume();
      let remoteError = null;
      stream.stderr.on('data', (data) => {
        const msg = data.toString().trim();
        debugLog('REMOTE_STDERR', msg);
        if (msg.toLowerCase().includes('error') || msg.toLowerCase().includes('no space left')) {
          remoteError = msg;
        }
      });

      tarProcess.stdout.on('data', (chunk) => {
        transferredBytes += chunk.length;
        // Respect backpressure: pause tar until the SSH socket drains, so progress reflects real network speed
        if (!stream.write(chunk)) {
          tarProcess.stdout.pause();
          stream.once('drain', () => tarProcess.stdout.resume());
        }

        const now = Date.now();
        // Throttle terminal updates to every 250ms so text updates smoothly without flickering or rapid flashing
        if (now - lastDrawTime >= 250) {
          lastDrawTime = now;
          const elapsedSec = (now - startTime) / 1000 || 0.1;
          const speed = (transferredBytes / (1024 * 1024) / elapsedSec).toFixed(2);
          const text = `${formatBytes(transferredBytes)} transferred @ ${speed} MB/s (${formatDuration(now - startTime)})`;

          if (CONFIG.debug) {
            if (now - lastLogTime >= 1000) {
              lastLogTime = now;
              debugLog('PROGRESS', `Uploading: ${text}`);
            }
          } else {
            const line = `  ${colors.bright}${colors.cyan}Uploading:${colors.reset} ${text}`;
            if (process.stdout.isTTY) {
              readline.cursorTo(process.stdout, 0);
              readline.clearLine(process.stdout, 0);
              process.stdout.write(line);
            } else {
              process.stdout.write(`\r${line}`);
            }
          }
        }
      });

      tarProcess.stdout.on('end', () => {
        if (!CONFIG.debug) console.log('');
        log('UPLOAD', `Data transfer finished (${formatBytes(transferredBytes)}). Finalizing remote file...`, colors.yellow);
        stream.end();
      });

      tarProcess.on('close', (code) => {
        if (code !== 0) {
          stream.end();
          return reject(new Error(`Local tar compression failed with exit code ${code}`));
        }
      });

      let isResolved = false;
      const finishUpload = (err) => {
        if (isResolved) return;
        isResolved = true;
        if (err) reject(err);
        else resolve(transferredBytes);
      };

      stream.on('close', () => {
        if (remoteError) {
          return finishUpload(new Error(`Remote upload stream failed: ${remoteError}`));
        }
        log('UPLOAD', `Upload complete! ${formatBytes(transferredBytes)} sent to remote server.`, colors.green);
        finishUpload();
      });

      stream.on('exit', (code) => {
        if (code !== undefined && code !== null && code !== 0) {
          return finishUpload(new Error(`Remote process exited with code ${code}${remoteError ? ': ' + remoteError : ''}`));
        }
        setTimeout(() => {
          if (!isResolved) {
            log('UPLOAD', `Upload finalized (${formatBytes(transferredBytes)}).`, colors.green);
            finishUpload();
          }
        }, 1500);
      });

      stream.on('error', (error) => {
        reject(error);
      });
    });
  });
}

// Remote Archive Extraction with Live Checkpoint Reporting
async function extractRemoteArchive(conn) {
  log('EXTRACT', `Extracting archive into ${CONFIG.remoteDir}...`, colors.yellow);

  let extractedFilesCount = 0;
  let lastDrawTime = 0;

  await new Promise((resolve, reject) => {
    const extractCmd = `tar -xzvf "${REMOTE_TEMP_ARCHIVE}" -C "${CONFIG.remoteDir}" && rm -f "${REMOTE_TEMP_ARCHIVE}"`;
    const b64 = Buffer.from(extractCmd).toString('base64');
    const isSudoNeeded = CONFIG.clean || extractCmd.includes('sudo');
    const sudoCmd = isSudoNeeded && CONFIG.password
      ? `echo "${CONFIG.password}" | sudo -S bash -c "$(echo ${b64} | base64 -d)"`
      : `bash -c "$(echo ${b64} | base64 -d)"`;

    conn.exec(sudoCmd, (err, stream) => {
      if (err) return reject(err);

      let lineBuffer = '';

      stream.on('data', (data) => {
        lineBuffer += data.toString();
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop(); // keep last incomplete line in buffer

        extractedFilesCount += lines.filter(l => l.trim().length > 0).length;

        const now = Date.now();
        if (now - lastDrawTime >= 300) {
          lastDrawTime = now;
          if (CONFIG.debug) {
            debugLog('EXTRACT', `Unpacked ${extractedFilesCount.toLocaleString()} files...`);
          } else {
            const line = `  ${colors.bright}${colors.yellow}Extracting:${colors.reset} ${extractedFilesCount.toLocaleString()} files unpacked into ${CONFIG.remoteDir}`;
            if (process.stdout.isTTY) {
              readline.cursorTo(process.stdout, 0);
              readline.clearLine(process.stdout, 0);
              process.stdout.write(line);
            } else {
              process.stdout.write(`\r${line}`);
            }
          }
        }
      });

      stream.stderr.on('data', (data) => {
        debugLog('EXTRACT_STDERR', data.toString().trim());
      });

      stream.on('close', (code) => {
        if (!CONFIG.debug) console.log('');
        if (code === 0) {
          log('EXTRACT', `Extraction completed cleanly! ${extractedFilesCount.toLocaleString()} files unpacked. Temporary archive cleaned up.`, colors.green);
          resolve();
        } else {
          reject(new Error(`Extraction failed with exit code ${code}`));
        }
      });
    });
  });
}

// Quick Incremental Sync (Changed / Modified Files Only)
function getAllFiles(dirPath, relativeTo = ROOT_DIR) {
  let results = [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relPath = path.relative(relativeTo, fullPath).replace(/\\/g, '/');
      if (shouldIgnorePath(relPath)) continue;
      if (entry.isDirectory()) {
        results = results.concat(getAllFiles(fullPath, relativeTo));
      } else if (entry.isFile()) {
        results.push({ status: '??', filePath: relPath });
      }
    }
  } catch (err) {
    debugLog('DIR_READ_ERR', `Failed to read dir ${dirPath}: ${err.message}`);
  }
  return results;
}

function getGitChangedFiles() {
  try {
    const diffFiles = execSync('git status --porcelain', { cwd: ROOT_DIR, encoding: 'utf8' });
    const rawList = diffFiles
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => {
        if (line.length < 4) return null;
        const status = line.substring(0, 2).trim();
        const filePath = line.substring(3).trim().replace(/^"|"$/g, '');
        return { status, filePath };
      })
      .filter(item => item !== null && !shouldIgnorePath(item.filePath));

    const finalFiles = [];
    const seen = new Set();

    for (const item of rawList) {
      const fullLocalPath = path.join(ROOT_DIR, item.filePath);
      if (!fs.existsSync(fullLocalPath)) continue;

      try {
        const stat = fs.statSync(fullLocalPath);
        if (stat.isDirectory()) {
          const nested = getAllFiles(fullLocalPath);
          for (const n of nested) {
            if (!seen.has(n.filePath)) {
              seen.add(n.filePath);
              finalFiles.push(n);
            }
          }
        } else if (stat.isFile()) {
          if (!seen.has(item.filePath)) {
            seen.add(item.filePath);
            finalFiles.push(item);
          }
        }
      } catch (e) {
        // ignore
      }
    }

    return finalFiles;
  } catch (err) {
    debugLog('GIT_ERROR', `Git status failed: ${err.message}`);
    return [];
  }
}

async function syncUntrackedFiles(conn, isQuickMode = false) {
  const filesToSync = isQuickMode ? getGitChangedFiles() : [];

  if (isQuickMode && filesToSync.length === 0) {
    log('QUICK', `No changed or modified files detected by git. Everything is up to date!`, colors.green);
    return;
  }

  if (isQuickMode) {
    log('SYNC', `Uploading ${filesToSync.length} changed file(s)...`, colors.yellow);
  }

  const sftp = await new Promise((resolve, reject) => {
    conn.sftp((err, sftpSession) => (err ? reject(err) : resolve(sftpSession)));
  });

  let syncedCount = 0;
  for (const item of filesToSync) {
    const localFilePath = path.join(ROOT_DIR, item.filePath);
    const remoteFilePath = `${CONFIG.remoteDir}/${item.filePath.replace(/\\/g, '/')}`;

    const remoteParentDir = path.posix.dirname(remoteFilePath);
    await execRemote(conn, `mkdir -p "${remoteParentDir}"`);

    await new Promise((resolve, reject) => {
      sftp.fastPut(localFilePath, remoteFilePath, (err) => {
        if (err) return reject(err);
        syncedCount++;
        log('SYNC', `  + synchronized [${syncedCount}/${filesToSync.length}]: ${item.filePath}`, colors.dim);
        resolve();
      });
    });
  }

  sftp.end();
  log('SYNC', `Synchronized all ${syncedCount} changed file(s).`, colors.green);
}

// MAIN FUNCTION
async function main() {
  const globalStart = Date.now();

  console.log(`\n${colors.cyan}${colors.bright}=====================================================${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}  SERVER DEPLOYMENT & UPLOADER  ${colors.reset}`);
  console.log(`${colors.cyan}${colors.bright}=====================================================${colors.reset}\n`);

  if (!CONFIG.host || !CONFIG.username || (!CONFIG.password && !CONFIG.keyPath)) {
    console.error(`${colors.red}${colors.bright}✖ Error: Missing required SSH credentials.${colors.reset}`);
    console.error('Please specify --host, --user, and either --key or --pass flags (or set SSH_HOST, SSH_USER, SSH_KEY_PATH / SSH_PASS env vars).\n');
    console.error('Example:');
    console.error('  npm run upload -- --host=3.86.15.220 --user=ubuntu --key=phc-saas-dev.pem\n');
    process.exit(1);
  }

  console.log(`  ${colors.bright}Target Server:${colors.reset}    ${CONFIG.username}@${CONFIG.host}:${CONFIG.port}`);
  console.log(`  ${colors.bright}Destination Path:${colors.reset} ${CONFIG.remoteDir}`);
  console.log(`  ${colors.bright}SSH Keep-Alive:${colors.reset}   ${formatDurationHuman(CONFIG.keepaliveInterval)} (${CONFIG.keepaliveInterval} ms)`);
  console.log(`  ${colors.bright}Upload Mode:${colors.reset}      ${CONFIG.quick ? 'QUICK INCREMENTAL SYNC (Changed files only)' : 'FULL DEPLOYMENT'}`);
  console.log(`  ${colors.bright}Clean Target:${colors.reset}     ${CONFIG.clean ? 'YES (Wipe ~/phc_commerce first)' : 'NO (Merge/Update)'}`);
  console.log(`  ${colors.bright}Debug Mode:${colors.reset}       ${CONFIG.debug ? 'ENABLED (Verbose logging)' : 'DISABLED'}`);
  console.log(`  ${colors.bright}Node Modules:${colors.reset}     EXCLUDED\n`);

  const conn = new Client();

  conn.on('ready', async () => {
    log('SSH', `Authentication successful!`, colors.green);

    if (CONFIG.dryRun) {
      log('SSH', `Dry-run mode: SSH authentication verified successfully! Exiting without changes.`, colors.green);
      conn.end();
      return;
    }

    try {
      // Ensure required remote extraction tools are present
      const reqCheck = (await execRemote(conn, 'which tar gzip || true')) || '';
      const reqStr = typeof reqCheck === 'object' && reqCheck.stdout !== undefined ? reqCheck.stdout : String(reqCheck);
      if (!reqStr.includes('tar') || !reqStr.includes('gzip')) {
        log('PREREQ', 'Missing tar/gzip on server. Installing required extraction utilities...', colors.yellow);
        await execRemote(conn, 'sudo apt-get update -y && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y tar gzip');
      }

      debugLog('CLEANUP', 'Removing any leftover temporary upload archives...');
      await execRemote(conn, `rm -f /home/${CONFIG.username}/phc_upload_temp_*.tar.gz`);

      if (CONFIG.clean) {
        log('CLEAN', `Clearing existing files in ${CONFIG.remoteDir}...`, colors.magenta);
        const cleanCmd = CONFIG.password
          ? `echo "${CONFIG.password}" | sudo -S rm -rf ${CONFIG.remoteDir}/* 2>/dev/null || rm -rf ${CONFIG.remoteDir}/* 2>/dev/null || true`
          : `rm -rf ${CONFIG.remoteDir}/* 2>/dev/null || true`;
        await execRemote(conn, cleanCmd);
      }

      log('MKDIR', `Ensuring destination directory exists: ${CONFIG.remoteDir}`, colors.dim);
      await execRemote(conn, `mkdir -p "${CONFIG.remoteDir}"`);

      if (CONFIG.quick) {
        log('QUICK', `Quick sync mode active: Uploading changed files only...`, colors.cyan);
        await syncUntrackedFiles(conn, true);
      } else {
        await highSpeedSshStream(conn);
        await extractRemoteArchive(conn);
        await syncUntrackedFiles(conn, false);
      }

      log('PERM', `Ensuring proper ownership for ${CONFIG.username}...`, colors.dim);
      await execRemote(conn, `sudo chown -R ${CONFIG.username}:${CONFIG.username} "${CONFIG.remoteDir}" || true`);

      log('VERIFY', `Inspecting remote server directory...`, colors.yellow);
      const verifyOutput = await execRemote(conn, `ls -la ${CONFIG.remoteDir} && echo "" && du -sh ${CONFIG.remoteDir}`);

      console.log('\n' + colors.dim + '--- REMOTE SERVER DIRECTORY STATUS ---' + colors.reset);
      console.log(verifyOutput.trim());
      console.log(colors.dim + '--------------------------------------' + colors.reset + '\n');

      conn.end();
      console.log(colors.green + colors.bright + `✔ Successfully uploaded to ${CONFIG.username}@${CONFIG.host}:${CONFIG.remoteDir}` + colors.reset);
      console.log(`  Total deployment time: ${formatDuration(Date.now() - globalStart)}\n`);
    } catch (error) {
      conn.end();
      console.error(colors.red + colors.bright + `\n✖ Upload failed: ${error.message}` + colors.reset + '\n');
      process.exit(1);
    }
  });

  conn.on('error', (err) => {
    console.error(colors.red + colors.bright + `SSH connection error: ${err.message}` + colors.reset);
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
        console.warn(colors.yellow + `[SSH] Warning: Private key file not found at "${resolvedKeyPath}". Falling back to password authentication.` + colors.reset);
      }
    }

    return options;
  }

  debugLog('SSH', 'Initiating SSH connection...');
  conn.connect(getSshConnectOptions(CONFIG));
}

if (require.main === module) {
  main();
}

module.exports = {
  CONFIG,
  main,
  getGitChangedFiles,
  syncUntrackedFiles
};

