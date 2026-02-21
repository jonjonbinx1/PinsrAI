const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'src', 'ui', 'renderer', 'index.html');
const destDir = path.join(__dirname, '..', 'dist', 'ui', 'renderer');
const dest = path.join(destDir, 'index.html');

if (!fs.existsSync(src)) {
  console.error('Source renderer index.html not found:', src);
  process.exit(1);
}

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log('Copied renderer index.html to', dest);
