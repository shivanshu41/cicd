const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');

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
    console.error('Usage: node scripts/add-authorized-key.js --host=<ip> --user=<user> [--key=<path> | --pass=<password>]');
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

const pubKeyPath = path.resolve(__dirname, '../phc_cicd_pub.pub');
if (!fs.existsSync(pubKeyPath)) {
  console.error('Public key file not found:', pubKeyPath);
  process.exit(1);
}

const pubKey = fs.readFileSync(pubKeyPath, 'utf8').trim();
const sshOpts = getSshConfig();

const conn = new Client();
conn.on('ready', () => {
  console.log('SSH connection established. Adding public key to ~/.ssh/authorized_keys...');
  
  const cmd = `
    mkdir -p ~/.ssh
    chmod 700 ~/.ssh
    touch ~/.ssh/authorized_keys
    chmod 600 ~/.ssh/authorized_keys
    if ! grep -q "${pubKey.slice(0, 40)}" ~/.ssh/authorized_keys; then
      echo "${pubKey}" >> ~/.ssh/authorized_keys
      echo "ADDED_KEY"
    else
      echo "KEY_ALREADY_EXISTS"
    fi
  `;

  conn.exec(cmd, (err, stream) => {
    if (err) throw err;
    let out = '';
    stream.on('data', d => out += d.toString());
    stream.on('close', () => {
      console.log('Result:', out.trim());
      conn.end();
    });
  });
}).connect(sshOpts);
