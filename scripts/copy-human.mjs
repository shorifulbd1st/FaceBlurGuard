// Copies the prebuilt Human library and the two models we need out of
// node_modules into the extension folder. Run with: npm run copy-human
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(root, 'node_modules/@vladmandic/human');
const lib = path.join(root, 'extension/lib');
const models = path.join(root, 'extension/models');
mkdirSync(lib, { recursive: true });
mkdirSync(models, { recursive: true });

let code = readFileSync(path.join(from, 'dist/human.esm.js'), 'utf8');
// 1. We do not ship the source map, so drop the pointer to it.
code = code.replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
// 2. The library has a default CDN address for its (unused) WASM backend.
//    Blank it, so the extension contains no address code could be loaded from.
const before = code;
code = code.replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/@tensorflow\/tfjs-backend-wasm@\$\{[^}]*\}\/dist\//g, '');
if (code === before || code.includes('cdn.jsdelivr.net')) throw new Error('CDN address was not removed: check the new library version');
writeFileSync(path.join(lib, 'human.esm.js'), code);
copyFileSync(path.join(from, 'LICENSE'), path.join(lib, 'human.LICENSE.txt'));

for (const name of ['blazeface', 'faceres']) {
  for (const ext of ['json', 'bin']) copyFileSync(path.join(from, 'models', `${name}.${ext}`), path.join(models, `${name}.${ext}`));
}
console.log('Human library and models copied.');
