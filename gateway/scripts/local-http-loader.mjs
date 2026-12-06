// Node 24 native TypeScript + gateway/node_modules fallback loader for local gateway HTTP checks.
// Uses only Node 24 built-ins so CI's gateway job runs without installing repo-root node_modules.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GATEWAY_PKG_URL = new URL('../package.json', import.meta.url).href;

const REWRITES = new Map([
  ['.js', ['.ts', '.tsx', '.mts']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
]);

const EXTENSIONLESS = ['.ts', '.mts', '.tsx', '.js', '.mjs', '/index.ts', '/index.mts', '/index.js'];

function findCandidate(basePath) {
  if (basePath.includes(`${path.sep}node_modules${path.sep}`)) return null;
  const ext = path.extname(basePath);
  const candidates = ext
    ? (REWRITES.get(ext)?.map((next) => basePath.slice(0, -ext.length) + next) ?? [])
    : EXTENSIONLESS.map((suffix) => basePath + suffix);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep probing
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !context.parentURL) throw error;
      if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/') || specifier.startsWith('file:')) {
        const clean = specifier.split(/[?#]/, 1)[0];
        const basePath = clean.startsWith('file:')
          ? fileURLToPath(clean)
          : path.resolve(path.dirname(fileURLToPath(context.parentURL)), clean);
        const hit = findCandidate(basePath);
        if (hit) {
          const suffix = specifier.slice(clean.length);
          return nextResolve(pathToFileURL(hit).href + suffix, context);
        }
        throw error;
      }
      if (!specifier.startsWith('node:') && !specifier.startsWith('data:') && context.parentURL !== GATEWAY_PKG_URL) {
        return nextResolve(specifier, { ...context, parentURL: GATEWAY_PKG_URL });
      }
      throw error;
    }
  },
});
