const { Client } = require('ssh2');
const fs = require('fs');

const conn = new Client();
conn.on('ready', () => {
  console.log('Stopping and downing compose service to clear orphans...');
  conn.exec(
    'cd /home/ubuntu/phc_commerce && sudo docker compose -f docker-compose.prod.yml down && sudo docker compose -f docker-compose.prod.yml up -d --remove-orphans',
    (err, stream) => {
      if (err) throw err;
      let out = '';
      stream.on('data', d => out += d.toString());
      stream.stderr.on('data', d => out += d.toString());
      stream.on('close', (code) => {
        console.log(`Exit Code: ${code}\nOutput:\n${out}`);
        conn.end();
      });
    }
  );
}).connect({
  host: '3.86.15.220',
  port: 22,
  username: 'ubuntu',
  privateKey: fs.readFileSync('phc-saas-dev.pem')
});
