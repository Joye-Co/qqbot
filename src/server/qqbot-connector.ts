import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { WebSocketServer, type WebSocket } from 'ws';
import { cliFlag, loadEnvFile } from './env.js';
import { openNodeSqlite } from './sqlite.js';
import { FsR2Bucket } from './fs-r2.js';
import { InFlightTracker, internalHttpFetch, startWebServer } from './http-adapter.js';
import connectorWorker, { Router } from '../../connector/worker/index.js';
import { authorized as connectorAuthorized, validKeys as connectorValidKeys } from '../../connector/lib/http-auth.js';
import { PING, PONG } from '../../connector/lib/protocol.js';

export interface ConnectorServerConfig {
  host?: string;
  port: number;
  appUrl: string;
  dataDir: string;
  env?: Record<string, string | undefined>;
  log?: (event: string, data: Record<string, unknown>) => void;
}

interface WrappedSocket {
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

function createDoSqlAdapter(db: DatabaseSync) {
  return {
    exec(sql: string, ...params: unknown[]) {
      const trimmed = sql.trim();
      if (params.length === 0 && trimmed.includes(';')) {
        db.exec(sql);
        return { toArray: () => [], one: () => undefined, rowsWritten: 0 };
      }
      const stmt = db.prepare(sql);
      const isRead = /^(?:SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed);
      if (isRead) {
        const rows = stmt.all(...(params as SQLInputValue[])).map(r => ({ ...r }));
        return {
          toArray: () => rows,
          one: () => rows[0],
          rowsWritten: 0,
        };
      }
      const res = stmt.run(...(params as SQLInputValue[]));
      return {
        toArray: () => [],
        one: () => undefined,
        rowsWritten: Number(res.changes),
      };
    },
  };
}

export async function createConnectorServer(config: ConnectorServerConfig) {
  const rawEnv = config.env ?? process.env;
  const log = config.log ?? ((event, data) => console.log(JSON.stringify({ event, ...data })));
  const dataDir = path.resolve(config.dataDir);
  const dbPath = path.join(dataDir, 'db', 'router-state.sqlite');
  const db = openNodeSqlite(dbPath);
  const MEDIA_BUCKET = new FsR2Bucket(path.join(dataDir, 'blobs', 'media'));
  const tracker = new InFlightTracker();

  const appBase = config.appUrl.replace(/\/+$/, '');
  const getConnectorKey = (): string | undefined => {
    const k = runtimeEnv.CONNECTOR_KEY;
    return typeof k === 'string' && k.length >= 32 ? k : undefined;
  };

  const GROUP_AGENT = {
    idFromName: (name: string) => String(name),
    get(id: unknown) {
      const groupId = String(id);
      return {
        fetch: async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
          const req = input instanceof Request ? input : new Request(String(input), init);
          const { pathname } = new URL(req.url);
          const action = pathname.replace(/^\/+/, '');
          const key = getConnectorKey();
          if (!key) return new Response(null, { status: 503 });
          const body = req.body ? await req.text() : undefined;
          return internalHttpFetch(`${appBase}/internal/group/${encodeURIComponent(groupId)}/${encodeURIComponent(action)}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${key}`,
            },
            ...(body !== undefined ? { body } : {}),
          });
        },
      };
    },
  };

  // Keep qqbot-connector decoupled from qqbot.sqlite by delegating private-bind validation to qqbot-app /internal/bind.
  const remoteBinder = async (_env: Record<string, unknown>, _act: unknown, _now: () => number) => ({
    intercepts: async () => true,
    handleMessage: async (qqId: number, text: string): Promise<string | null> => {
      const key = getConnectorKey();
      if (!key) throw new Error('connector key missing');
      const res = await internalHttpFetch(`${appBase}/internal/bind`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ qqId, text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`bind lookup HTTP ${res.status}`);
      const body = await res.json() as { intercepted?: boolean; reply?: string | null };
      return body.intercepted ? (body.reply ?? null) : null;
    },
  });

  const remotePerkClaim = async (qqId: number, text: string) => {
    const key = getConnectorKey();
    if (!key) throw new Error('connector key missing');
    const res = await internalHttpFetch(`${appBase}/internal/perk-claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ qqId, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`perk claim HTTP ${res.status}`);
    return res.json() as Promise<{ status?: string; reply?: string | null; matchedGroup?: number; groups?: number[] }>;
  };

  // Note: bindingState(env) in connector/lib/private-bind.js checks `typeof env?.DB?.prepare === "function"`.
  // Provide a marker stub for readiness check; actual queries run over /internal/bind inside qqbot-app.
  const dbReadyMarker = { prepare: () => { throw new Error('direct DB disabled in connector'); } };

  const activeSockets = new Set<WrappedSocket>();
  const doCtx = {
    storage: { sql: createDoSqlAdapter(db) },
    getWebSockets: () => [...activeSockets],
    setWebSocketAutoResponse: () => {},
  };

  const runtimeEnv: Record<string, unknown> = {
    ...rawEnv,
    MEDIA_BUCKET,
    GROUP_AGENT,
    DB: dbReadyMarker,
  };

  const router = new Router(doCtx, runtimeEnv, { binder: remoteBinder, perkClaim: remotePerkClaim });
  runtimeEnv.ROUTER = {
    idFromName: () => 'main',
    get: () => ({
      fetch: (input: Request | string | URL, init?: RequestInit) =>
        router.fetch(input instanceof Request ? input : new Request(String(input), init)),
    }),
  };

  const wss = new WebSocketServer({ noServer: true });
  const wsQueue = new WeakMap<WebSocket, Promise<void>>();

  const web = await startWebServer({
    host: config.host ?? '127.0.0.1',
    port: config.port,
    tracker,
    defaultProto: 'http',
    // IMPORTANT: Keep false so /act loopback calls are never annotated with x-real-ip / x-forwarded-*.
    trustLoopbackProxy: false,
    fetch: req => connectorWorker.fetch(req, runtimeEnv),
    onError: err => log('connector_http_error', { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }),
    onUpgrade: (req, socket, head) => {
      void (async () => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/connect') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        const keys = connectorValidKeys(runtimeEnv);
        if (!keys.length) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
          socket.destroy();
          return;
        }
        const headers = new Headers();
        if (req.headers.authorization) headers.set('authorization', String(req.headers.authorization));
        const ok = await connectorAuthorized(new Request(url, { headers }), keys);
        if (!ok) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, ws => {
          for (const old of activeSockets) {
            try { old.close(4000, 'replaced'); } catch {}
          }
          let attachment: unknown;
          const wrapped: WrappedSocket = {
            serializeAttachment(val) { attachment = val; },
            deserializeAttachment() { return attachment; },
            send(data) {
              if (ws.readyState === ws.OPEN) ws.send(data);
            },
            close(code, reason) {
              try { ws.close(code, reason); } catch {}
            },
          };
          activeSockets.add(wrapped);
          wsQueue.set(ws, Promise.resolve());

          const enqueue = (fn: () => Promise<void>) => {
            const prev = wsQueue.get(ws) ?? Promise.resolve();
            const next = prev.then(fn).catch(err => {
              log('connector_ws_error', { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) });
            });
            wsQueue.set(ws, next);
            tracker.waitUntil(next);
          };

          ws.on('message', (data, isBinary) => {
            const payload = isBinary ? new Uint8Array(data as Buffer) : (data as Buffer).toString('utf8');
            if (typeof payload === 'string' && payload === PING) {
              if (ws.readyState === ws.OPEN) ws.send(PONG);
              return;
            }
            enqueue(() => router.webSocketMessage(wrapped, payload));
          });
          ws.on('close', () => {
            activeSockets.delete(wrapped);
            enqueue(() => router.webSocketClose(wrapped));
          });
          ws.on('error', () => {
            activeSockets.delete(wrapped);
            enqueue(() => router.webSocketError(wrapped));
          });
        });
      })().catch(() => {
        try { socket.destroy(); } catch {}
      });
    },
  });

  return {
    port: web.port,
    db,
    env: runtimeEnv,
    router,
    close: async () => {
      for (const s of activeSockets) {
        try { s.close(1001, 'server_shutdown'); } catch {}
      }
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await web.close();
      db.close();
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const envFile = cliFlag(args, '--env-file');
  const fileVars = envFile ? loadEnvFile(envFile) : {};
  const mergedEnv: Record<string, string | undefined> = { ...process.env, ...fileVars };
  const port = Number(cliFlag(args, '--port') ?? mergedEnv.CONNECTOR_PORT ?? 4101);
  const host = cliFlag(args, '--host') ?? mergedEnv.CONNECTOR_HOST ?? '127.0.0.1';
  const appUrl = cliFlag(args, '--app-url') ?? mergedEnv.APP_URL ?? 'http://127.0.0.1:4100';
  const dataDir = cliFlag(args, '--data-dir') ?? mergedEnv.QQBOT_DATA_DIR ?? '/var/lib/qqbot-staging';
  const conn = await createConnectorServer({ host, port, appUrl, dataDir, env: mergedEnv });
  console.log(JSON.stringify({ event: 'qqbot_connector_started', host, port: conn.port, env: mergedEnv.ENVIRONMENT ?? 'staging' }));

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ event: 'qqbot_connector_stopping', signal }));
    await conn.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(JSON.stringify({ event: 'qqbot_connector_fatal', error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
