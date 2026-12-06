/** Builds the dashboard into a scratch dir and reads which JS chunks the HTML shell loads up front (#1341). */
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const ROOT = path.join(import.meta.dirname, '..')
const REPO = path.join(ROOT, '..')
const STALE_LOCK_MS = 5 * 60_000
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function hashInputs(hash: crypto.Hash, target: string) {
  if (!fs.existsSync(target)) return
  const stat = fs.statSync(target)
  const rel = path.relative(REPO, target)
  if (stat.isFile()) {
    hash.update(rel).update('\0').update(fs.readFileSync(target)).update('\0')
    return
  }
  if (!stat.isDirectory()) return
  for (const name of fs.readdirSync(target).sort()) {
    hashInputs(hash, path.join(target, name))
  }
}

function cacheKey(): string {
  const hash = crypto.createHash('sha256')
  hash.update(`site:${process.env.SITE_URL ?? ''}\0`)
  for (const rel of [
    'dashboard-ui/index.html',
    'dashboard-ui/package.json',
    'dashboard-ui/pnpm-lock.yaml',
    'dashboard-ui/vite.config.ts',
    'dashboard-ui/tsconfig.json',
    'dashboard-ui/tsconfig.app.json',
    'dashboard-ui/tsconfig.node.json',
    'dashboard-ui/font-woff2-only.ts',
    'dashboard-ui/release-notes.ts',
    'dashboard-ui/site-images.ts',
    'dashboard-ui/public',
    'dashboard-ui/release-history',
    'dashboard-ui/site-images',
    'dashboard-ui/src',
    'gateway/lib',
    'release-notes',
    'scripts/ci/release-tag.mjs',
  ]) {
    hashInputs(hash, path.join(REPO, rel))
  }
  return hash.digest('hex').slice(0, 16)
}

function buildIntoCache(cacheDir: string) {
  const readyFile = path.join(cacheDir, '.ready')
  const lockDir = `${cacheDir}.lock`
  while (!fs.existsSync(readyFile)) {
    try {
      fs.mkdirSync(lockDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {
        continue
      }
      Atomics.wait(LOCK_SLEEP, 0, 0, 100)
      continue
    }
    try {
      if (!fs.existsSync(readyFile)) {
        fs.rmSync(cacheDir, { recursive: true, force: true })
        const built = spawnSync('pnpm', ['exec', 'vite', 'build', '--outDir', cacheDir, '--emptyOutDir'], { cwd: ROOT, encoding: 'utf8' })
        if (built.status !== 0) throw new Error((built.stderr || built.stdout).slice(-800))
        fs.writeFileSync(readyFile, '1')
      }
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true })
    }
  }
}

function resolvedBuildDir(): string {
  const prebuilt = path.join(ROOT, 'build')
  if (process.env.QQBOT_REUSE_DASHBOARD_BUILD === '1' && !process.env.SITE_URL && fs.existsSync(path.join(prebuilt, 'index.html'))) {
    return prebuilt
  }
  const base = process.env.RUNNER_TEMP && fs.existsSync(process.env.RUNNER_TEMP) ? process.env.RUNNER_TEMP : os.tmpdir()
  const cacheDir = path.join(base, `qqbot-dash-build-${cacheKey()}`)
  buildIntoCache(cacheDir)
  return cacheDir
}

/** Shared read-only build dir (zero copy). Use `buildTo()` when tests mutate files or re-import the same entry in one process. */
export function readonlyBuild(): string {
  return resolvedBuildDir()
}

export function buildTo(): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-dash-'))
  const sourceDir = resolvedBuildDir()
  fs.cpSync(sourceDir, out, { recursive: true, filter: src => path.basename(src) !== '.ready' })
  return out
}

/** Chunks fetched before any user action: the HTML's script and modulepreload tags plus their static imports. */
export function initialChunks(dir: string): string[] {
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
  const seen = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const source = fs.readFileSync(path.join(dir, file), 'utf8')
    // Static edges only: `import"./x.js"` and `import{a}from"./x.js"`. Dynamic `import("./x.js")` is not a match.
    for (const m of source.matchAll(/(?:^|[;}\n])\s*(?:import|export)\s*(?:[^"'`;(]*?\bfrom\s*)?"\.\/([^"]+\.js)"/g)) visit(`assets/${m[1]}`)
  }
  for (const m of html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)) visit(m[1])
  return [...seen]
}

export function entryChunk(dir: string): string {
  const src = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').match(/<script[^>]+src="\/(assets\/[^"]+\.js)"/)?.[1]
  if (!src) throw new Error('index.html has no entry script')
  return src
}

export const brotliSize = (dir: string, files: string[]) => files.reduce((sum, f) => sum + zlib.brotliCompressSync(fs.readFileSync(path.join(dir, f))).length, 0)
