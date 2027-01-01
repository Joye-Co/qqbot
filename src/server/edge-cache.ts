export type EdgeCacheKey = Request | string | URL;

export interface EdgeCache {
  match(request: EdgeCacheKey): Promise<Response | undefined>;
  put(request: EdgeCacheKey, response: Response): Promise<void>;
  delete(request: EdgeCacheKey): Promise<boolean>;
}

export interface EdgeCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  now?: () => number;
}

export interface InstallEdgeCacheOptions extends EdgeCacheOptions {
  force?: boolean;
}

interface CacheEntry {
  body: Uint8Array;
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  expiresAt: number;
  bytes: number;
  vary: Array<[string, string]> | null;
}

interface GlobalWithCaches {
  caches?: {
    default?: EdgeCache;
    [key: string]: unknown;
  };
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function normalizeKey(input: EdgeCacheKey): { key: string; request: Request | null } | null {
  if (input instanceof Request) {
    if (input.method.toUpperCase() !== 'GET') return null;
    return { key: input.url, request: input };
  }
  if (input instanceof URL) {
    return { key: input.href, request: null };
  }
  try {
    return { key: new URL(input).href, request: null };
  } catch {
    return { key: input, request: null };
  }
}

function parseNonNegativeSeconds(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim().replace(/^"(.*)"$/, '$1');
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function computeTtlMs(
  headers: Headers,
  nowMs: number,
  defaultTtlMs: number,
  maxTtlMs: number,
): number | null {
  const cc = headers.get('cache-control');
  let sMaxAge: number | undefined;
  let hasSMaxAge = false;
  let maxAge: number | undefined;
  let hasMaxAge = false;

  if (cc) {
    for (const part of cc.split(',')) {
      const token = part.trim();
      if (!token) continue;
      const eq = token.indexOf('=');
      const name = (eq === -1 ? token : token.slice(0, eq)).trim().toLowerCase();
      const rawValue = eq === -1 ? undefined : token.slice(eq + 1);

      if (name === 'no-store' || name === 'private' || name === 'no-cache') {
        return null;
      }
      if (name === 's-maxage') {
        hasSMaxAge = true;
        const parsed = parseNonNegativeSeconds(rawValue);
        sMaxAge = parsed ?? 0;
      } else if (name === 'max-age') {
        hasMaxAge = true;
        const parsed = parseNonNegativeSeconds(rawValue);
        maxAge = parsed ?? 0;
      }
    }
  }

  let ttlMs: number | null = null;
  if (hasSMaxAge) {
    if (!sMaxAge || sMaxAge <= 0) return null;
    ttlMs = sMaxAge * 1000;
  } else if (hasMaxAge) {
    if (!maxAge || maxAge <= 0) return null;
    ttlMs = maxAge * 1000;
  } else {
    const expires = headers.get('expires');
    if (expires) {
      const expiresAt = Date.parse(expires);
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) return null;
      ttlMs = expiresAt - nowMs;
    } else if (defaultTtlMs > 0) {
      ttlMs = defaultTtlMs;
    }
  }

  if (ttlMs === null || ttlMs <= 0) return null;
  return maxTtlMs > 0 ? Math.min(ttlMs, maxTtlMs) : ttlMs;
}

function extractVary(
  responseHeaders: Headers,
  request: Request | null,
): Array<[string, string]> | null | 'uncacheable' {
  const vary = responseHeaders.get('vary');
  if (!vary) return null;
  const names: string[] = [];
  for (const part of vary.split(',')) {
    const name = part.trim().toLowerCase();
    if (!name) continue;
    if (name === '*') return 'uncacheable';
    if (!names.includes(name)) names.push(name);
  }
  if (!names.length) return null;
  return names.map(name => [name, request?.headers.get(name) ?? '']);
}

function varyMatches(vary: Array<[string, string]> | null, request: Request | null): boolean {
  if (!vary) return true;
  for (const [name, expected] of vary) {
    if ((request?.headers.get(name) ?? '') !== expected) return false;
  }
  return true;
}

/**
 * Bounded in-memory LRU implementation of Cloudflare Workers' `caches.default` Cache API
 * for the Node.js VPS runtime.
 */
export class MemoryEdgeCache implements EdgeCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly now: () => number;
  private totalBytes = 0;

  constructor(options: EdgeCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  async match(request: EdgeCacheKey): Promise<Response | undefined> {
    const normalized = normalizeKey(request);
    if (!normalized) return undefined;

    const entry = this.entries.get(normalized.key);
    if (!entry) return undefined;

    if (entry.expiresAt <= this.now()) {
      this.removeKey(normalized.key);
      return undefined;
    }

    if (!varyMatches(entry.vary, normalized.request)) {
      return undefined;
    }

    // Refresh LRU recency.
    this.entries.delete(normalized.key);
    this.entries.set(normalized.key, entry);

    const body = NULL_BODY_STATUSES.has(entry.status) ? null : entry.body.slice();
    return new Response(body, {
      status: entry.status,
      statusText: entry.statusText,
      headers: new Headers(entry.headers),
    });
  }

  async put(request: EdgeCacheKey, response: Response): Promise<void> {
    const normalized = normalizeKey(request);
    if (!normalized) return;

    const vary = extractVary(response.headers, normalized.request);
    if (vary === 'uncacheable') return;

    const ttlMs = computeTtlMs(response.headers, this.now(), this.defaultTtlMs, this.maxTtlMs);
    if (ttlMs === null) return;

    if (response.bodyUsed) return;
    const body = new Uint8Array(await response.clone().arrayBuffer());
    const entryBytes = body.byteLength;

    this.removeKey(normalized.key);

    if (this.maxEntries <= 0 || entryBytes > this.maxBytes) {
      return;
    }

    while (this.entries.size >= this.maxEntries || this.totalBytes + entryBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeKey(oldestKey);
    }

    const headers: Array<[string, string]> = [];
    response.headers.forEach((value, name) => {
      headers.push([name, value]);
    });

    this.entries.set(normalized.key, {
      body,
      status: response.status,
      statusText: response.statusText,
      headers,
      expiresAt: this.now() + ttlMs,
      bytes: entryBytes,
      vary,
    });
    this.totalBytes += entryBytes;
  }

  async delete(request: EdgeCacheKey): Promise<boolean> {
    const normalized = normalizeKey(request);
    if (!normalized) return false;
    return this.removeKey(normalized.key);
  }

  private removeKey(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.totalBytes -= existing.bytes;
    return true;
  }
}

export function createMemoryEdgeCache(options?: EdgeCacheOptions): MemoryEdgeCache {
  return new MemoryEdgeCache(options);
}

export function installEdgeCache(options?: InstallEdgeCacheOptions): EdgeCache {
  const target = globalThis as unknown as GlobalWithCaches;
  if (!options?.force && target.caches?.default) {
    return target.caches.default;
  }
  const cache = createMemoryEdgeCache(options);
  target.caches = { ...target.caches, default: cache };
  return cache;
}

export function uninstallEdgeCache(): void {
  const target = globalThis as unknown as GlobalWithCaches;
  if (target.caches) {
    delete target.caches.default;
    if (Object.keys(target.caches).length === 0) {
      delete target.caches;
    }
  }
}
