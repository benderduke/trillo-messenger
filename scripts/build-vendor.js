// Ricostruisce public/vendor/noble-pq.js (ML-KEM-768) da @noble/post-quantum.
// Uso: npm run build:vendor   (l'app resta "senza build": il file generato e' versionato)
'use strict';
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const dir = path.join(__dirname, '..', 'node_modules', '@noble', 'post-quantum');
const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
const out = path.join(__dirname, '..', 'public', 'vendor', 'noble-pq.js');
const license = fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8');

const res = esbuild.buildSync({
  stdin: { contents: "export { ml_kem768 } from '@noble/post-quantum/ml-kem.js';", resolveDir: path.join(__dirname, '..') },
  bundle: true,
  format: 'esm',
  target: 'es2020',
  legalComments: 'none',
  write: false,
});
const header =
  `/*! @noble/post-quantum ${pkg.version} (ML-KEM-768, FIPS 203) - bundle generato da scripts/build-vendor.js\n` +
  license.trim().split('\n').map((l) => ' * ' + l).join('\n') + '\n */\n';
fs.writeFileSync(out, header + res.outputFiles[0].text);
console.log('scritto', path.relative(process.cwd(), out));
