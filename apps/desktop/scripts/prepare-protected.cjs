const fs = require('fs');
const path = require('path');

const distDir = path.join(__dirname, '../dist');

// Copy bytenode runtime to dist
try {
  const bytenodePath = require.resolve('bytenode');
  const runtimeContent = fs.readFileSync(bytenodePath, 'utf8');
  fs.writeFileSync(path.join(distDir, 'bytenode-runtime.js'), runtimeContent);
  console.log('Copied bytenode runtime to dist.');
} catch (e) {
  console.error('Failed to copy bytenode runtime:', e.message);
}

// Copy icon.ico to dist
try {
  const iconSrc = path.join(__dirname, '../build/icon.ico');
  const iconDest = path.join(distDir, 'icon.ico');
  if (fs.existsSync(iconSrc)) {
    fs.copyFileSync(iconSrc, iconDest);
    console.log('Copied icon.ico to dist.');
  }
} catch (e) {
  console.error('Failed to copy icon.ico:', e.message);
}

// Loader content
const loaderContent = (bytecodeFile) => `
const path = require('path');
const bytenode = require('./bytenode-runtime.js');
require(path.join(__dirname, '${bytecodeFile}'));
`;

// Esbuild output: dist/main.bundled.js
// Bytenode output: dist/main.bundled.jsc
const jscSource = path.join(distDir, 'main.bundled.jsc');
const mainJs = path.join(distDir, 'main.js');

if (fs.existsSync(jscSource)) {
  // We keep main.bundled.jsc as is in the dist folder
  // We just need to overwrite the main.js (which was the tsc output)
  // with our loader that points to main.bundled.jsc
  fs.writeFileSync(mainJs, loaderContent('main.bundled.jsc'));
  console.log('Created main.js loader for main.bundled.jsc');

  // Optional: Cleanup the bundled JS to save space
  const bundledJs = path.join(distDir, 'main.bundled.js');
  if (fs.existsSync(bundledJs)) {
    fs.unlinkSync(bundledJs);
    console.log('Cleaned up bundled JS file');
  }
} else {
  console.error('Error: Bytecode main.bundled.jsc not found.');
  process.exit(1);
}
