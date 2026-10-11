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
    console.error('Usage: node scripts/check-logs-raw.js --host=<ip> --user=<user> [--key=<path> | --pass=<password>]');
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
    'echo "=== [1] RECENT PM2 LOGS ==="; ' +
    'pm2 logs --lines 100 --nostream; echo ""; ' +
    'echo "=== [2] RECENT DOCKER LOGS FOR API CONTAINER ==="; ' +
    'sudo docker logs phc_commerce-api-1 2>&1 | tail -n 50; echo ""; ' +
    `echo "=== [3] ECOSYSTEM CONFIG CONTENT ==="; ` +
    `cat /home/${sshOpts.username}/phc_commerce/ecosystem.config.js 2>/dev/null || echo "MISSING"; echo ""; ` +
    'echo "=== [4] DIRECT DOCKER COMPOSE TEST RUN ==="; ' +
    `cd /home/${sshOpts.username}/phc_commerce && sudo docker compose -f docker-compose.prod.yml config 2>&1 | head -n 40`,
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
