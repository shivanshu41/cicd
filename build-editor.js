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
    console.error('Usage: node scripts/build-editor.js --host=<ip> --user=<user> [--key=<path> | --pass=<password>]');
    process.exit(1);
  }

  const opts = { host, port: 22, username, readyTimeout: 20000 };
  if (keyPath && fs.existsSync(keyPath)) {
    opts.privateKey = fs.readFileSync(keyPath);
    if (password) opts.passphrase = password;
  } else {
    opts.password = password;
  }
  return { opts, password, username };
}

const { opts, password, username } = getSshConfig();
const conn = new Client();

conn.on('ready', () => {
  const exec = (cmd) => new Promise((resolve) => {
    const b64 = Buffer.from(cmd).toString('base64');
    const sudoPrefix = password ? `echo "${password}" | sudo -S ` : `sudo `;
    const fullCmd = `${sudoPrefix}bash -c "$(echo ${b64} | base64 -d)"`;

    conn.exec(fullCmd, (err, stream) => {
      if (err) {
        console.error('Exec error:', err);
        return resolve();
      }
      stream.on('data', (d) => process.stdout.write(d.toString()));
      stream.stderr.on('data', (d) => process.stderr.write(d.toString()));
      stream.on('close', () => resolve());
    });
  });

  (async () => {
    console.log('=== BUILD 3D-EDITOR-REACT (NO CACHE) ===');
    await exec(`cd /home/${username}/phc_commerce/3d-editor-react && docker build --no-cache -f Dockerfile.prod --progress=plain -t phc_commerce-editor:latest .`);
    conn.end();
  })();
});

conn.connect(opts);
