const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const htmlFile = path.resolve(__dirname, '../docs/PHC_Commerce_SaaS_Implementation_Plan.html');
const pdfFile = path.resolve(__dirname, '../docs/PHC_Commerce_SaaS_Implementation_Plan.pdf');

console.log('Generating PDF from:', htmlFile);
console.log('Target output:', pdfFile);

const res = spawnSync(chromePath, [
  '--headless',
  '--disable-gpu',
  '--no-pdf-header-footer',
  `--print-to-pdf=${pdfFile}`,
  htmlFile
], { encoding: 'utf-8' });

console.log('Chrome execution status:', res.status);
if (fs.existsSync(pdfFile)) {
  const stats = fs.statSync(pdfFile);
  console.log(`Successfully generated PDF: ${pdfFile} (${(stats.size / 1024).toFixed(1)} KB)`);
} else {
  console.error('Failed to generate PDF. Output:', res.stderr || res.stdout);
  process.exit(1);
}
