const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');

const host = '3.238.233.87';
const keyPath = 'C:\\Users\\SHIVANGI\\Downloads\\phc_n.pem';

if (!fs.existsSync(keyPath)) {
  console.error('File not found:', keyPath);
  process.exit(1);
}

const privateKey = fs.readFileSync(keyPath);

const users = ['ubuntu', 'ec2-user', 'admin', 'debian', 'root', 'main'];

async function testUser(username) {
  return new Promise((resolve) => {
    const conn = new Client();
    conn.on('ready', () => {
      console.log(`\n🎉 SUCCESS! Connected as user "${username}" to ${host} using phc_n.pem!`);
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
      readyTimeout: 10000
    });
  });
}

async function main() {
  console.log(`Testing key: ${keyPath} on host ${host}...`);
  for (const u of users) {
    const ok = await testUser(u);
    if (ok) return;
  }
  console.log('\n❌ phc_n.pem did not match any standard username on 3.238.233.87');
}

main();
