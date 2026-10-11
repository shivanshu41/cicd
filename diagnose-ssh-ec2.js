const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');

const host = '3.86.15.220';
const keyPath = path.resolve('phc-saas-dev.pem');
const privateKey = fs.readFileSync(keyPath);

console.log('Testing connection to', host);

const users = ['ubuntu', 'ec2-user', 'admin', 'debian', 'centos', 'root', 'main'];

async function testWithAlgorithms(username) {
  return new Promise((resolve) => {
    const conn = new Client();
    conn.on('ready', () => {
      console.log(`\n🎉 SUCCESS! Connected as user "${username}" on ${host}!`);
      conn.end();
      resolve(true);
    });
    conn.on('error', (err) => {
      console.log(`[-] User "${username}" failed: ${err.message}`);
      resolve(false);
    });

    conn.connect({
      host,
      port: 22,
      username,
      privateKey,
      algorithms: {
        serverHostKey: [
          'ssh-rsa',
          'rsa-sha2-256',
          'rsa-sha2-512',
          'ecdsa-sha2-nistp256',
          'ecdsa-sha2-nistp384',
          'ecdsa-sha2-nistp521',
          'ssh-ed25519'
        ]
      },
      readyTimeout: 10000
    });
  });
}

async function main() {
  for (const user of users) {
    const success = await testWithAlgorithms(user);
    if (success) return;
  }
  console.log('\n❌ None of the standard usernames authenticated with phc-saas-dev.pem on 3.86.15.220');
}

main();
