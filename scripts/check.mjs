import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(process.argv[2] || '.');
let count = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(mjs|js|cjs)$/.test(file) && !file.endsWith('html5-qrcode.min.js')) {
      const result = spawnSync(process.execPath, ['--check', file], { encoding:'utf8', windowsHide:true, timeout:30_000 });
      if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr);
      count++;
    }
  }
}
walk(root);
console.log(`Syntax checked ${count} JavaScript files (no DB/server startup).`);
