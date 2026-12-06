// #1526: wrangler/npx calls that capture output must go through run-captured.mjs, not execFileSync/execSync with
// an in-memory pipe (1MB maxBuffer -> ENOBUFS on wrangler's per-migration logs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(import.meta.dirname, '..', 'scripts');

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
  test(`${file}: npx/wrangler calls do not capture output via a pipe`, async () => {
    const src = await fs.promises.readFile(path.join(dir, file), 'utf8');
    for (const m of src.matchAll(/(?:execFileSync|spawnSync|execSync)\(\s*'(?:npx|wrangler)'[^;]*?\)\s*;?/gs)) {
      assert.match(m[0], /stdio:\s*'inherit'/, `${file}: ${m[0].slice(0, 80)} must use stdio inherit or runCaptured`);
    }
    assert.doesNotMatch(src, /(?:execFileSync|spawnSync)\([^)]*wrangler[^)]*encoding/s);
  });
}
