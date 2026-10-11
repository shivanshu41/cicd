const { Client } = require('ssh2');
const fs = require('fs');

const conn = new Client();
conn.on('ready', () => {
  conn.sftp((err, sftp) => {
    if (err) throw err;
    console.log('Uploading docker-compose.prod.yml and env.docker...');
    sftp.fastPut('docker-compose.prod.yml', '/home/ubuntu/phc_commerce/docker-compose.prod.yml', (err1) => {
      if (err1) console.error('Error compose:', err1);
      else console.log('✔ docker-compose.prod.yml uploaded.');

      sftp.fastPut('env.docker', '/home/ubuntu/phc_commerce/env.docker', (err2) => {
        if (err2) console.error('Error env:', err2);
        else console.log('✔ env.docker uploaded.');
        sftp.end();
        conn.end();
      });
    });
  });
}).connect({
  host: '3.86.15.220',
  port: 22,
  username: 'ubuntu',
  privateKey: fs.readFileSync('phc-saas-dev.pem')
});
