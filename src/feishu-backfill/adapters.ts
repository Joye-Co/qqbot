import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import { promisify } from 'node:util';
import { cleanPublicUrl } from '../dashboard/public-links.js';
import { normalizeLinkUrl } from '../link-digest/normalize.js';
import { parseFeishuTimestampMs } from './parser.js';
import type {
  BackfillAdapter,
  FeishuDocRef,
  FeishuRawMessage,
  FetchedDoc,
  FetchedLink,
  ListMessagesPage,
  ListMessagesParams,
} from './types.js';

const execFileAsync = promisify(execFile);

const PERMISSION_CODES = new Set([99991672, 99991679, 1770032, 131006, 1061004, 1063003, 230027, 91009, 91010, 403]);
const PERMISSION_TEXT_RE = /\b(?:403|forbidden|permission|no\s+access|unauthorized|not\s+authorized)\b|无权限|没有权限/i;

export interface LarkCliAdapterOptions {
  bin?: string;
  as?: 'user' | 'bot';
  profile?: string;
  timeoutMs?: number;
  exec?: (bin: string, args: string[], opts: { timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;
  fetchLink?: (normalizedUrl: string) => Promise<Omit<FetchedLink, 'fetchedAt'>>;
  generate?: (system: string, prompt: string, timeoutMs: number) => Promise<string>;
}

function unwrapLarkPayload(raw: string): { ok: true; data: any } | { ok: false; code?: number; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: 'empty_response' };
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, message: trimmed.slice(0, 200) };
  }
  if (parsed && typeof parsed === 'object' && typeof parsed.code === 'number' && parsed.code !== 0) {
    return { ok: false, code: parsed.code, message: String(parsed.msg ?? parsed.message ?? `code_${parsed.code}`) };
  }
  return { ok: true, data: parsed?.data ?? parsed };
}

function isPermissionDenied(code: number | undefined, message: string): boolean {
  return (code !== undefined && PERMISSION_CODES.has(code)) || PERMISSION_TEXT_RE.test(message);
}

export function createLarkCliAdapter(opts: LarkCliAdapterOptions = {}): BackfillAdapter {
  const bin = opts.bin ?? 'lark-cli';
  const asIdentity = opts.as ?? 'user';
  const timeoutMs = Math.max(5_000, opts.timeoutMs ?? 60_000);
  const runExec = opts.exec ?? ((file, args, execOpts) => execFileAsync(file, args, execOpts));

  async function callLark(subcommand: string[], params: Record<string, unknown>): Promise<{ ok: true; data: any } | { ok: false; code?: number; message: string }> {
    const args: string[] = [];
    if (opts.profile) args.push('--profile', opts.profile);
    args.push(...subcommand, '--as', asIdentity, '--params', JSON.stringify(params));
    try {
      const { stdout } = await runExec(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      });
      return unwrapLarkPayload(stdout);
    } catch (err: any) {
      const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
      const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
      const unwrapped = stdout ? unwrapLarkPayload(stdout) : undefined;
      if (unwrapped && !unwrapped.ok) return unwrapped;
      const msg = (stderr || err?.message || 'lark_cli_error').slice(0, 200);
      return { ok: false, message: msg };
    }
  }

  async function fetchDocx(documentId: string, knownTitle?: string): Promise<Omit<FetchedDoc, 'fetchedAt'>> {
    const contentRes = await callLark(['docx', 'documents', 'raw_content'], { document_id: documentId });
    if (!contentRes.ok) {
      if (isPermissionDenied(contentRes.code, contentRes.message)) {
        return { token: documentId, kind: 'docx', status: 'permission_denied', reason: contentRes.code ? `code_${contentRes.code}` : 'permission_denied' };
      }
      return { token: documentId, kind: 'docx', status: 'error', reason: contentRes.code ? `code_${contentRes.code}` : 'fetch_failed' };
    }
    let title = knownTitle;
    if (!title) {
      const metaRes = await callLark(['docx', 'documents', 'get'], { document_id: documentId });
      if (metaRes.ok && typeof metaRes.data?.document?.title === 'string') title = metaRes.data.document.title;
    }
    const content = typeof contentRes.data?.content === 'string' ? contentRes.data.content : '';
    return { token: documentId, kind: 'docx', status: 'ok', ...(title ? { title } : {}), content };
  }

  return {
    async listMessages(params: ListMessagesParams): Promise<ListMessagesPage> {
      const res = await callLark(['im', 'messages', 'list'], {
        container_id_type: 'chat',
        container_id: params.chatId,
        start_time: String(params.startTimeSec),
        end_time: String(params.endTimeSec),
        sort_type: 'ByCreateTimeDesc',
        page_size: params.pageSize,
        ...(params.pageToken ? { page_token: params.pageToken } : {}),
      });
      if (!res.ok) throw new Error(`lark im.messages.list failed: ${res.message}`);
      const items = Array.isArray(res.data?.items) ? res.data.items as FeishuRawMessage[] : [];
      return {
        items,
        hasMore: Boolean(res.data?.has_more),
        ...(typeof res.data?.page_token === 'string' && res.data.page_token ? { pageToken: res.data.page_token } : {}),
      };
    },

    async listThreadMessages({ threadId, pageSize, pageToken }): Promise<ListMessagesPage> {
      const res = await callLark(['im', 'messages', 'list'], {
        container_id_type: 'thread',
        container_id: threadId,
        page_size: pageSize,
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      if (!res.ok) throw new Error(`lark thread list failed: ${res.message}`);
      const items = Array.isArray(res.data?.items) ? res.data.items as FeishuRawMessage[] : [];
      return {
        items,
        hasMore: Boolean(res.data?.has_more),
        ...(typeof res.data?.page_token === 'string' && res.data.page_token ? { pageToken: res.data.page_token } : {}),
      };
    },

    async fetchDoc(ref: FeishuDocRef): Promise<Omit<FetchedDoc, 'fetchedAt'>> {
      if (ref.kind === 'docx') return fetchDocx(ref.token);
      if (ref.kind === 'wiki') {
        const nodeRes = await callLark(['wiki', 'spaces', 'get_node'], { token: ref.token });
        if (!nodeRes.ok) {
          if (isPermissionDenied(nodeRes.code, nodeRes.message)) {
            return { token: ref.token, kind: 'wiki', status: 'permission_denied', reason: nodeRes.code ? `code_${nodeRes.code}` : 'permission_denied' };
          }
          return { token: ref.token, kind: 'wiki', status: 'error', reason: nodeRes.code ? `code_${nodeRes.code}` : 'wiki_node_failed' };
        }
        const node = nodeRes.data?.node ?? nodeRes.data;
        const objType = String(node?.obj_type ?? '');
        const objToken = typeof node?.obj_token === 'string' ? node.obj_token : '';
        const title = typeof node?.title === 'string' ? node.title : undefined;
        if (objType === 'docx' && objToken) {
          const doc = await fetchDocx(objToken, title);
          return { ...doc, token: ref.token, kind: 'wiki' };
        }
        return { token: ref.token, kind: 'wiki', status: 'unsupported', ...(title ? { title } : {}), reason: `wiki_obj_${objType || 'unknown'}` };
      }
      return { token: ref.token, kind: ref.kind, status: 'unsupported', reason: `unsupported_kind_${ref.kind}` };
    },

    ...(opts.fetchLink ? { fetchLink: opts.fetchLink } : {}),
    ...(opts.generate ? { generate: opts.generate } : {}),
  };
}

export function isPrivateIp(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1' || /^(?:0+:){7}[01]$/.test(ip)) return true;
    if (/^(?:fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      if (net.isIPv4(mapped)) return isPrivateIp(mapped);
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1]!, 16), lo = parseInt(hexMatch[2]!, 16);
        return isPrivateIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
      }
      return true;
    }
    return false;
  }
  return true;
}

export function extractHtmlSummary(html: string): { title: string; excerpt: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const decode = (s: string) => s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const title = titleMatch ? decode(titleMatch[1]!).replace(/\s+/g, ' ').trim() : '';
  const body = html
    .replace(/<(head|script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|br|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const excerpt = decode(body)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { title, excerpt };
}

export interface SafeHttpLinkFetcherOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  lookupHost?: (hostname: string) => Promise<Array<{ address: string }>>;
}

/** Public-only HTTP link fetcher with SSRF IP validation on initial host and every redirect hop. */
export function createSafeHttpLinkFetcher(opts: SafeHttpLinkFetcherOptions = {}): (normalizedUrl: string) => Promise<Omit<FetchedLink, 'fetchedAt'>> {
  const timeoutMs = Math.max(2_000, opts.timeoutMs ?? 15_000);
  const maxBytes = Math.max(4_096, opts.maxBytes ?? 256 * 1024);
  const maxRedirects = Math.min(5, Math.max(0, opts.maxRedirects ?? 3));
  const doFetch = opts.fetchImpl ?? fetch;
  const lookup = opts.lookupHost ?? ((hostname: string) => dns.lookup(hostname, { all: true }));

  async function validateTarget(rawUrl: string): Promise<{ ok: true; url: string } | { ok: false; reason: string }> {
    const normalized = normalizeLinkUrl(rawUrl);
    if (!normalized || !/^https?:\/\//.test(cleanPublicUrl(normalized))) {
      return { ok: false, reason: 'unsafe_or_private_url' };
    }
    const { hostname } = new URL(normalized);
    if (net.isIP(hostname) && isPrivateIp(hostname)) return { ok: false, reason: 'private_ip' };
    try {
      const records = await lookup(hostname);
      if (!records.length || records.some((r) => isPrivateIp(r.address))) {
        return { ok: false, reason: 'private_dns_target' };
      }
    } catch {
      return { ok: false, reason: 'dns_failed' };
    }
    return { ok: true, url: normalized };
  }

  return async (normalizedUrl: string): Promise<Omit<FetchedLink, 'fetchedAt'>> => {
    let current = normalizedUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const check = await validateTarget(current);
      if (!check.ok) return { normalizedUrl, status: 'blocked', reason: check.reason };

      const response = await doFetch(check.url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'qqbot-feishu-backfill/1.0 (+public-link-digest)' },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || hop === maxRedirects) return { normalizedUrl, status: 'blocked', reason: 'redirect_limit' };
        current = new URL(location, check.url).toString();
        continue;
      }

      if (!response.ok) return { normalizedUrl, status: 'error', reason: `http_${response.status}` };
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType && !/(?:text\/html|text\/plain|text\/markdown|application\/xhtml)/.test(contentType)) {
        return { normalizedUrl, status: 'blocked', reason: 'non_text_content' };
      }

      const reader = response.body?.getReader();
      let rawText = '';
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = maxBytes - total;
          chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
          total += Math.min(value.byteLength, remaining);
        }
        await reader.cancel().catch(() => undefined);
        rawText = Buffer.concat(chunks).toString('utf8');
      } else {
        rawText = (await response.text()).slice(0, maxBytes);
      }

      if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
        return { normalizedUrl, status: 'ok', title: new URL(normalizedUrl).hostname, excerpt: rawText.trim() };
      }
      const { title, excerpt } = extractHtmlSummary(rawText);
      return { normalizedUrl, status: 'ok', ...(title ? { title } : {}), excerpt };
    }
    return { normalizedUrl, status: 'blocked', reason: 'redirect_limit' };
  };
}

export function loadFeishuMessagesFromFile(filePath: string): FeishuRawMessage[] {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as FeishuRawMessage[];
    if (Array.isArray(parsed?.items)) return parsed.items as FeishuRawMessage[];
    if (Array.isArray(parsed?.data?.items)) return parsed.data.items as FeishuRawMessage[];
    if (parsed && typeof parsed === 'object' && typeof parsed.message_id === 'string') {
      return [parsed as FeishuRawMessage];
    }
    throw new Error('unsupported JSON message export structure');
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const out: FeishuRawMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as FeishuRawMessage);
  }
  return out;
}

export function createJsonFileAdapter(opts: {
  messages: readonly FeishuRawMessage[];
  docs?: Record<string, Omit<FetchedDoc, 'fetchedAt'>>;
  links?: Record<string, Omit<FetchedLink, 'fetchedAt'>>;
  fetchLink?: (normalizedUrl: string) => Promise<Omit<FetchedLink, 'fetchedAt'>>;
  generate?: (system: string, prompt: string, timeoutMs: number) => Promise<string>;
}): BackfillAdapter {
  const sorted = [...opts.messages].sort((a, b) => {
    const ta = parseFeishuTimestampMs(a.create_time) ?? 0;
    const tb = parseFeishuTimestampMs(b.create_time) ?? 0;
    return tb - ta;
  });

  return {
    async listMessages(params: ListMessagesParams): Promise<ListMessagesPage> {
      const startMs = params.startTimeSec * 1000;
      const endMs = params.endTimeSec * 1000;
      const inSlice = sorted.filter((m) => {
        const ts = parseFeishuTimestampMs(m.create_time);
        return ts !== undefined && ts >= startMs && ts <= endMs;
      });
      const offset = params.pageToken ? Number(params.pageToken) || 0 : 0;
      const pageItems = inSlice.slice(offset, offset + params.pageSize);
      const nextOffset = offset + pageItems.length;
      return {
        items: pageItems,
        hasMore: nextOffset < inSlice.length,
        ...(nextOffset < inSlice.length ? { pageToken: String(nextOffset) } : {}),
      };
    },

    async fetchDoc(ref: FeishuDocRef): Promise<Omit<FetchedDoc, 'fetchedAt'>> {
      const hit = opts.docs?.[ref.token];
      if (hit) return hit;
      return { token: ref.token, kind: ref.kind, status: 'unsupported', reason: 'offline_no_doc_fixture' };
    },

    ...(opts.links || opts.fetchLink
      ? {
        async fetchLink(normalizedUrl: string): Promise<Omit<FetchedLink, 'fetchedAt'>> {
          const hit = opts.links?.[normalizedUrl];
          if (hit) return hit;
          if (opts.fetchLink) return opts.fetchLink(normalizedUrl);
          return { normalizedUrl, status: 'error', reason: 'offline_no_link_fixture' };
        },
      }
      : {}),

    ...(opts.generate ? { generate: opts.generate } : {}),
  };
}

export function createOpenAiCompatGenerator(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): (system: string, prompt: string, timeoutMs: number) => Promise<string> {
  const endpoint = `${opts.apiBase.replace(/\/+$/, '')}/chat/completions`;
  const doFetch = opts.fetchImpl ?? fetch;
  return async (system: string, prompt: string, timeoutMs: number): Promise<string> => {
    const response = await doFetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!response.ok) throw new Error(`llm_http_${response.status}`);
    const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const text = payload.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('llm_empty_content');
    return text;
  };
}
