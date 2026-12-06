import fs from 'node:fs';
import path from 'node:path';
import { ROBOTS, SITE_FILES } from '../lib/site-files.js';
/** Only the Vite shell, the prerendered 更新公告 shell (#1002), the fixed site icons/share card and content-hashed
 * browser assets are publishable. Never copy a directory recursively: reject unexpected files, directories and symlinks. */
const SHELLS = ['index.html', 'updates.html'];
// #1035: the newest release for the Worker's release mail. Read through the ASSETS binding only; serveStatic does not serve it.
const DATA = ['release-latest.json'];
export function collectStaticOutput(root) {
  const files = [];
  function visit(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && name === 'assets') { visit(path.join(dir, entry.name), 'assets/'); continue; }
      if (!entry.isFile() || !(SHELLS.includes(name) || DATA.includes(name) || name === 'robots.txt' || SITE_FILES.includes(name) || /^assets\/[\w.-]+-[\w-]{8,}\.(?:js|css|woff2|svg)$/.test(name))) throw new Error('Non-public file in static build output');
      files.push(name);
    }
  }
  visit(root);
  if (!files.includes('index.html')) throw new Error('Missing static shell');
  if (files.includes('robots.txt') && fs.readFileSync(path.join(root, 'robots.txt'), 'utf8') !== ROBOTS) throw new Error('Unexpected robots policy');
  const inline = /<script\b(?![^>]*\bsrc=)[^>]*>/i;
  // Literal paths: scripts/ci/gateway-paths.test.mjs lists every file this reads.
  const shells = [fs.readFileSync(path.join(root, 'index.html'), 'utf8')];
  if (files.includes('updates.html')) shells.push(fs.readFileSync(path.join(root, 'updates.html'), 'utf8'));
  if (shells.some(html => inline.test(html))) throw new Error('Inline scripts are incompatible with static CSP');
  return files.sort();
}
