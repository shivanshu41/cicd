const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');

const host = '3.86.15.220';
const keyPath = path.resolve('phc-saas-dev.pem');
const privateKey = fs.readFileSync(keyPath);

const usernames = ['ubuntu', 'ec2-user', 'admin', 'debian', 'root', 'main'];

async function testUser(username) {
  return new Promise((resolve) => {
    console.log(`Testing SSH connection: ${username}@${host}...`);
    const conn = new Client();
    conn.on('ready', () => {
      console.log(`SUCCESS: Connected as ${username}@${host}!`);
      conn.end();
      resolve(username);
    });
    conn.on('error', (err) => {
      console.log(`FAILED (${username}): ${err.message}`);
      resolve(null);
    });
    conn.connect({
      host,
      port: 22,
      username,
      privateKey,
      readyTimeout: 10000
    });
  });
}

async function run() {
  for (const u of usernames) {
    const res = await testUser(u);
    if (res) break;
  }
}

run();
