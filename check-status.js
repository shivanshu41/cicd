const { Client } = require('ssh2');
const fs = require('fs');

function getSshConfig() {
  const args = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else if (args[i + 1] && !args[i + 1].startsWith('-')) {
        flags[arg.slice(2)] = args[i + 1];
        i++;
      }
    }
  }
  const host = flags.host || process.env.SSH_HOST;
  const username = flags.user || flags.username || process.env.SSH_USER;
  const password = flags.pass || flags.password || process.env.SSH_PASS;
  const keyPath = flags.key || flags.keypath || process.env.SSH_KEY_PATH;

  if (!host || !username || (!password && !keyPath)) {
    console.error('Error: Missing required SSH credentials.');
    console.error('Usage: node scripts/check-status.js --host=<ip> --user=<user> [--key=<path> | --pass=<password>]');
    process.exit(1);
  }

  const opts = { host, port: 22, username, readyTimeout: 20000 };
  if (keyPath && fs.existsSync(keyPath)) {
    opts.privateKey = fs.readFileSync(keyPath);
    if (password) opts.passphrase = password;
  } else {
    opts.password = password;
  }
  return opts;
}

const sshOpts = getSshConfig();
const conn = new Client();
conn.on('ready', () => {
  conn.exec(
    `export PATH=$PATH:/home/${sshOpts.username}/.nvm/versions/node/$(ls /home/${sshOpts.username}/.nvm/versions/node 2>/dev/null | tail -n 1)/bin; ` +
    'echo "=== [1] PM2 STATUS ==="; pm2 list; echo ""; ' +
    'echo "=== [2] RUNNING 3D SAAS DOCKER CONTAINERS ==="; sudo docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"; echo ""; ' +
    'echo "=== [3] HEALTHCHECK PROBES ==="; ' +
    'curl -s -o /dev/null -w "Backend API (/health): HTTP %{http_code}\n" http://localhost:5000/health || echo "API unreachable"; ' +
    'curl -s -o /dev/null -w "Theme Engine (/theme): HTTP %{http_code}\n" http://localhost:5000/api/v1/theme || echo "Theme unreachable"; ' +
    'curl -s -o /dev/null -w "Next.js Frontend (port 3000): HTTP %{http_code}\n" http://localhost:3000 || echo "Frontend unreachable"; ' +
    'curl -s -o /dev/null -w "Admin Panel (port 3001): HTTP %{http_code}\n" http://localhost:3001 || echo "Admin unreachable"; ' +
    'curl -s -o /dev/null -w "3D Editor (port 3002): HTTP %{http_code}\n" http://localhost:3002 || echo "Editor unreachable"; ' +
    'echo ""; echo "=== [4] RECENT BACKEND LOGS ==="; pm2 logs --lines 25 --nostream',
    (err, stream) => {
      if (err) throw err;
      let out = '';
      stream.on('data', d => out += d.toString());
      stream.on('close', () => {
        console.log(out);
        conn.end();
      });
    }
  );
}).connect(sshOpts);
