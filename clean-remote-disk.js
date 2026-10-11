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
    console.error('Usage: node scripts/clean-remote-disk.js --host=<ip> --user=<user> [--key=<path> | --pass=<password>]');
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
  console.log('SSH connection ready. Cleaning up Docker cache & system disk space...');
  
  const cmd = `
    echo "=== DISK SPACE BEFORE ==="
    df -h /
    echo ""
    echo "=== PRUNING DOCKER BUILD CACHE & UNUSED IMAGES ==="
    sudo docker system prune -a --volumes -f
    sudo docker builder prune -a -f
    echo ""
    echo "=== DISK SPACE AFTER ==="
    df -h /
  `;

  conn.exec(cmd, (err, stream) => {
    if (err) throw err;
    let out = '';
    stream.on('data', d => out += d.toString());
    stream.stderr.on('data', d => console.error(d.toString()));
    stream.on('close', () => {
      console.log(out);
      conn.end();
    });
  });
}).connect(sshOpts);
