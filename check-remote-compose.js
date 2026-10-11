const { Client } = require('ssh2');
const fs = require('fs');

const conn = new Client();
conn.on('ready', () => {
  conn.exec('cat /home/ubuntu/phc_commerce/docker-compose.prod.yml', (err, stream) => {
    if (err) throw err;
    let out = '';
    stream.on('data', d => out += d.toString());
    stream.on('close', () => {
      console.log('=== REMOTE DOCKER-COMPOSE.PROD.YML ===\n' + out);
      conn.end();
    });
  });
}).connect({
  host: '3.86.15.220',
  port: 22,
  username: 'ubuntu',
  privateKey: fs.readFileSync('phc-saas-dev.pem')
});
