// Copies xterm.js from node_modules into ui/vendor so the app needs no bundler.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const out = path.join(root, 'ui', 'vendor');
fs.mkdirSync(out, { recursive: true });
for (const f of [
  '@xterm/xterm/lib/xterm.js',
  '@xterm/xterm/css/xterm.css',
  '@xterm/addon-fit/lib/addon-fit.js',
  '@xterm/addon-serialize/lib/addon-serialize.js',
]) {
  fs.copyFileSync(path.join(root, 'node_modules', f), path.join(out, path.basename(f)));
}
console.log('vendored xterm into ui/vendor');
