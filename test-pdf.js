const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const htmlFile = path.resolve(__dirname, '../docs/PHC_Commerce_SaaS_SOW.html');
const pdfFile = path.resolve(__dirname, '../docs/test_sow.pdf');

console.log('Testing Chrome PDF export...');
const res = spawnSync(chromePath, [
  '--headless',
  '--disable-gpu',
  '--no-pdf-header-footer',
  `--print-to-pdf=${pdfFile}`,
  htmlFile
], { encoding: 'utf-8' });

console.log('Status:', res.status);
if (fs.existsSync(pdfFile)) {
  console.log('Success! Created:', pdfFile, 'Size:', fs.statSync(pdfFile).size);
  fs.unlinkSync(pdfFile);
} else {
  console.error('Failed to create PDF:', res.stderr);
}
