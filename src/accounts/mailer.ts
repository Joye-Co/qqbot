/**
 * Outbound mail for login codes (#211, #212). One small adapter per provider over its HTTP API;
 * no SDKs. Credentials come from the caller (a private config file), never from the repository.
 * Results carry only status information: never the recipient, the body or a credential.
 */
export type ProviderName = 'resend' | 'postmark';
export const PROVIDERS: readonly ProviderName[] = ['resend', 'postmark'];

export interface ProviderConfig {
  from: string;
  /** resend: API key. postmark: server token. */
  token: string;
}
/** `html` is optional (#304): without it every request stays plain text. `headers` (#1035, List-Unsubscribe) go to
 * resend and postmark. */
export interface MailMessage { to: string; subject: string; text: string; html?: string; headers?: Record<string, string> }
export interface SendResult { accepted: boolean; status: number; error?: string; ms: number }

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const FROM = /^(?:[^<>]+ <[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

export function validateProvider(name: string, raw: unknown): ProviderConfig {
  if (!PROVIDERS.includes(name as ProviderName)) throw new Error(`unknown provider ${name}`);
  const c = raw as Partial<ProviderConfig> | undefined;
  if (!c || typeof c.token !== 'string' || !c.token || typeof c.from !== 'string' || !FROM.test(c.from)) throw new Error(`${name}: token and from are required`);
  return { from: c.from, token: c.token };
}
export const validRecipient = (to: unknown): to is string => typeof to === 'string' && EMAIL.test(to);

function request(name: ProviderName, c: ProviderConfig, m: MailMessage): { url: string; init: RequestInit } {
  const json = { 'content-type': 'application/json' };
  const html = m.html ? { html: m.html } : {};
  const headers = m.headers && Object.keys(m.headers).length ? m.headers : undefined;
  switch (name) {
    case 'resend':
      return { url: 'https://api.resend.com/emails', init: { method: 'POST', headers: { ...json, authorization: `Bearer ${c.token}` }, body: JSON.stringify({ from: c.from, to: [m.to], subject: m.subject, text: m.text, ...html, ...(headers ? { headers } : {}) }) } };
    case 'postmark':
      return { url: 'https://api.postmarkapp.com/email', init: { method: 'POST', headers: { ...json, accept: 'application/json', 'x-postmark-server-token': c.token }, body: JSON.stringify({ From: c.from, To: m.to, Subject: m.subject, TextBody: m.text, ...(m.html ? { HtmlBody: m.html } : {}), ...(headers ? { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) } : {}), MessageStream: 'outbound' }) } };
  }
}

/** Provider error text may echo the recipient; keep a short code-like summary only. */
function errorCode(body: any): string {
  const raw = body?.name ?? body?.ErrorCode ?? body?.errors?.[0]?.message ?? 'error';
  const code = String(raw).trim().split(/\s/)[0].slice(0, 80);
  return /^[\w.:-]+$/.test(code) ? code : 'error';
}

export async function sendMail(name: ProviderName, config: ProviderConfig, message: MailMessage, fetchImpl: typeof fetch = fetch): Promise<SendResult> {
  if (!validRecipient(message.to)) throw new Error('invalid recipient');
  const { url, init } = request(name, config, message);
  const started = Date.now();
  try {
    // "manual", not "error": the Worker runtime throws for "error". A redirect is not ok, so it is not accepted.
    const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => ({}));
    const ms = Date.now() - started;
    // Postmark reports ErrorCode in the body even on 2xx responses.
    const accepted = res.ok && body?.success !== false && !(name === 'postmark' && body?.ErrorCode);
    return accepted ? { accepted, status: res.status, ms } : { accepted, status: res.status, error: errorCode(body), ms };
  } catch (e: any) {
    return { accepted: false, status: 0, error: String(e?.name ?? 'network_error'), ms: Date.now() - started };
  }
}
