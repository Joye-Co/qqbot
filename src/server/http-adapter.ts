import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { Readable } from 'node:stream';

/**
 * Tracks background `ctx.waitUntil(...)` tasks so graceful shutdown waits for them to drain.
 */
export class InFlightTracker {
  private readonly pending = new Set<Promise<unknown>>();

  get size(): number {
    return this.pending.size;
  }

  readonly waitUntil = (promise: Promise<unknown>): void => {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => { this.pending.delete(tracked); });
    this.pending.add(tracked);
  };

  async drain(timeoutMs = 15_000): Promise<void> {
    if (!this.pending.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([
        (async () => {
          while (this.pending.size) {
            await Promise.allSettled([...this.pending]);
          }
        })(),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export interface WebRequestOptions {
  defaultProto?: 'http' | 'https';
  /**
   * Set true behind Caddy so X-Forwarded-Proto and X-Real-IP are trusted.
   * Keep false for internal loopback-only servers (e.g. qqbot-connector /act where proxy headers are forbidden).
   */
  trustLoopbackProxy?: boolean;
  abortController?: AbortController;
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD']);

export function toWebRequest(req: http.IncomingMessage, options: WebRequestOptions = {}): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const trustProxy = options.trustLoopbackProxy === true;
  if (trustProxy) {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp) {
      headers.set('x-real-ip', realIp);
    }
  }
  const forwardedProto = trustProxy ? headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() : undefined;
  const proto = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : (options.defaultProto ?? 'http');
  const host = headers.get('host') || '127.0.0.1';
  const url = `${proto}://${host}${req.url || '/'}`;
  const method = (req.method || 'GET').toUpperCase();
  const controller = options.abortController ?? new AbortController();
  req.on('aborted', () => controller.abort());
  req.on('close', () => {
    if (!req.readableEnded && !req.complete) controller.abort();
  });

  if (BODYLESS_METHODS.has(method)) {
    return new Request(url, { method, headers, signal: controller.signal });
  }
  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  return new Request(url, {
    method,
    headers,
    body,
    duplex: 'half',
    signal: controller.signal,
  } as RequestInit & { duplex: 'half' });
}

export async function writeWebResponse(webRes: Response, res: http.ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await webRes.body?.cancel().catch(() => {});
    return;
  }
  const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  const headerEntries: Record<string, string | string[]> = {};
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    headerEntries[key] = value;
  }
  if (setCookies.length) headerEntries['set-cookie'] = setCookies;

  res.writeHead(webRes.status, webRes.statusText, headerEntries);
  const contentType = webRes.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders?.();
  }
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  const cancelOnClose = () => { reader.cancel().catch(() => {}); };
  res.once('close', cancelOnClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      const ok = res.write(value);
      if (!ok) {
        await new Promise<void>(resolve => res.once('drain', resolve));
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } finally {
    res.removeListener('close', cancelOnClose);
  }
}

export interface StartWebServerOptions {
  host?: string;
  port: number;
  fetch: (request: Request, ctx: { waitUntil(p: Promise<unknown>): void }) => Promise<Response>;
  onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;
  tracker?: InFlightTracker;
  defaultProto?: 'http' | 'https';
  trustLoopbackProxy?: boolean;
  onError?: (err: unknown) => void;
}

export async function startWebServer(options: StartWebServerOptions): Promise<{
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}> {
  const tracker = options.tracker ?? new InFlightTracker();
  const server = http.createServer(async (req, res) => {
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abortController.abort();
    });
    try {
      const webReq = toWebRequest(req, {
        defaultProto: options.defaultProto,
        trustLoopbackProxy: options.trustLoopbackProxy,
        abortController,
      });
      const webRes = await options.fetch(webReq, { waitUntil: tracker.waitUntil });
      await writeWebResponse(webRes, res);
    } catch (error) {
      options.onError?.(error);
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('internal server error');
      } else if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
    }
  });
  if (options.onUpgrade) {
    server.on('upgrade', options.onUpgrade);
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : options.port;
  return {
    server,
    port,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await tracker.drain();
    },
  };
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Loopback HTTP client for `qqbot-app` <-> `qqbot-connector` IPC.
 * Uses `node:http` instead of global `fetch` (undici) so Node never injects `sec-fetch-mode: cors`,
 * which `/act` and `/internal/*` deliberately reject as edge/browser headers.
 */
export async function internalHttpFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const parsed = url instanceof URL ? url : new URL(url);
  const method = (init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (init.headers) {
    for (const [k, v] of new Headers(init.headers).entries()) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'transfer-encoding') continue;
      if (lower.startsWith('sec-fetch-')) continue;
      headers[k] = v;
    }
  }

  let bodyBuf: Buffer | undefined;
  if (init.body !== undefined && init.body !== null && !BODYLESS_METHODS.has(method)) {
    if (typeof init.body === 'string') {
      bodyBuf = Buffer.from(init.body, 'utf8');
    } else if (init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    } else {
      bodyBuf = Buffer.from(await new Response(init.body).arrayBuffer());
    }
    headers['content-length'] = String(bodyBuf.byteLength);
  }

  const transport = parsed.protocol === 'https:' ? https : http;
  return new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        signal: init.signal ?? undefined,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else {
              resHeaders.set(k, v);
            }
          }
          const raw = chunks.length ? Buffer.concat(chunks) : null;
          const body = NULL_BODY_STATUSES.has(status) || !raw?.byteLength ? null : new Uint8Array(raw);
          resolve(new Response(body, { status, statusText: res.statusMessage, headers: resHeaders }));
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf && bodyBuf.byteLength > 0) req.write(bodyBuf);
    req.end();
  });
}
