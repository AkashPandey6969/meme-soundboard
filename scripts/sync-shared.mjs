import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const SHARED_DIR = path.join(ROOT, 'shared');
const WEB_DIR = path.join(ROOT, 'web');
const WEB_SHARED_DIR = path.join(WEB_DIR, 'shared');
const DIST_DIR = path.join(ROOT, 'dist');
const makeDist = process.argv.includes('--dist');

// 1. Always sync shared/ -> web/shared/ (ignored by git)
fs.rmSync(WEB_SHARED_DIR, { recursive: true, force: true });
fs.cpSync(SHARED_DIR, WEB_SHARED_DIR, { recursive: true });
console.log('Synced shared/ -> web/shared/');

// 2. Optionally produce a clean static deploy folder in dist/
if (makeDist) {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.cpSync(WEB_DIR, DIST_DIR, { recursive: true });
  console.log('Built deployable static site in dist/');
}
