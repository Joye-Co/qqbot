// #1391: CopilotKit's open-source runtime (@copilotkit/runtime, MIT, the /v2 interface) on the gateway Worker.
// It is a plain Fetch handler. It forwards each run to the AG-UI endpoint of #1389 with an HttpAgent, in this process
// (never a fetch to our own origin), and reads the thread from our own D1 (copilot-threads.js); the endpoint writes it. Intelligence (cloud or self-hosted), AG-UI Streams, memory, learning and
// telemetry are not used. Off unless COPILOTKIT_AT_EDGE is "1". Do not create an agent or a runtime at module top:
// Workers refuse random numbers in the
// global scope (CopilotKit PR #3550), and test/copilot-runtime.test.js imports this file with them forbidden.
import { readHistory, resolveThreadId, threadAccess } from "./copilot-threads.js";

export const COPILOT_RUNTIME_PATH = "/api/agent/ag-ui/copilotkit";
/** The AG-UI endpoint of #1389. Its path is decided there; the HttpAgent only needs this one constant to move. */
export const AGUI_ASK_PATH = "/api/agent/ag-ui";
export const AGENT_ID = "default";
const MAX_BODY = 256 * 1024;
const MAX_MESSAGE = 2000;
/** A run that has produced no event for this long is over: RUN_ERROR, upstream cancelled. A stream that goes quiet must not hold the client's pull open (#1418). */
export const IDLE_MS = 60_000;
/**
 * #1502: someone else's thread is refused the same way on every entry (run, connect, and /api/agent/ag-ui itself):
 * a 200 stream that ends in RUN_ERROR not_found, with the words of /api/agent/chat (CHAT_ERROR.not_found in
 * src/web-agent/edge-http.ts). It reads like a thread that does not exist, so it does not confirm that the id is in use.
 */
export const THREAD_NOT_FOUND = Object.freeze({ type: "RUN_ERROR", code: "not_found", message: "找不到这个对话" });
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((p) => (p && p.type === "text" && typeof p.text === "string" ? p.text : "")).join("") : "";

/** The question of a run: the last user message the client sent. Earlier messages come from D1, not from the client. */
export function lastQuestion(messages) {
  for (let i = (Array.isArray(messages) ? messages.length : 0) - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return textOf(messages[i].content);
  }
  return "";
}

// What the CopilotKit client sees of a thread is what D1 holds, never what it sends. The runner does not write: the
// endpoint behind the HttpAgent is /api/agent/chat, which already stores the turn, so a write here would make one
// conversation two threads. The runner hands it the D1 thread id (state.jiajiaThreadId), so a follow-up has its context.
function threadRunner({ AgentRunner, Observable }, ctx) {
  const { db, who, idleMs } = ctx;
  const userId = "userId" in who ? who.userId : undefined;
  return new (class D1ThreadRunner extends AgentRunner {
    // The runtime asks this before a run and answers false with its own HTTP 404; run and connect below make the real
    // check and end in THREAD_NOT_FOUND, so every entry refuses someone else's thread alike (#1502). The method has to
    // exist: without it the runtime refuses every request once identifyUser is set. stop and isRunning reach nothing.
    async isThreadAccessible() {
      return true;
    }
    run({ threadId, agent, input }) {
      return new Observable((out) => {
        let inner;
        let closed = false;
        let idle;
        const finish = () => { closed = true; clearTimeout(idle); };
        // Unsubscribing does not cancel the HTTP call of an HttpAgent; abortRun does.
        const stopUpstream = () => { inner?.unsubscribe(); try { agent.abortRun?.(); } catch { /* already over */ } };
        const fail = (code, message) => { if (closed) return; finish(); stopUpstream(); out.next({ type: "RUN_ERROR", code, message }); out.complete(); };
        const arm = () => { clearTimeout(idle); idle = setTimeout(() => fail("timeout", "夹夹迟迟没有回应，请稍后再试"), idleMs); };
        (async () => {
          const question = lastQuestion(input.messages).trim();
          if (!question || [...question].length > MAX_MESSAGE) return fail("invalid_request", "消息为空或超过 2000 字");
          // A guest has no thread: the id is not passed on (the endpoint would refuse it with 401 login).
          const id = userId ? resolveThreadId(threadId, input.state) : undefined;
          // The runtime's threadId and a thread id in the state are both the client's word: checked here, before anything runs.
          if (userId && (await threadAccess(db, userId, threadId)) === "foreign") return fail(THREAD_NOT_FOUND.code, THREAD_NOT_FOUND.message);
          if (id && id !== threadId && (await threadAccess(db, userId, id)) === "foreign") return fail(THREAD_NOT_FOUND.code, THREAD_NOT_FOUND.message);
          const state = { ...(input.state && typeof input.state === "object" ? input.state : {}) };
          delete state.jiajiaThreadId;
          if (id) state.jiajiaThreadId = id;
          const runInput = { ...input, state, messages: [{ id: crypto.randomUUID(), role: "user", content: question }] };
          arm();
          inner = agent.run(runInput).subscribe({
            next: (event) => { if (closed) return; arm(); out.next(event); },
            error: (err) => fail("failed", err instanceof Error ? err.message : "failed"),
            complete: () => { if (closed) return; finish(); out.complete(); },
          });
        })().catch((err) => fail("failed", err instanceof Error ? err.message : "failed"));
        return () => { const over = closed; finish(); if (!over) stopUpstream(); };
      });
    }
    // The runtime hands connect the threadId and nothing of the client's state, so a reload finds its thread only when the
    // threadId is the D1 id; a run keeps working with either.
    connect({ threadId }) {
      return new Observable((out) => {
        (async () => {
          const id = userId ? resolveThreadId(threadId) : undefined;
          if (userId && (await threadAccess(db, userId, threadId)) === "foreign") {
            out.next({ ...THREAD_NOT_FOUND });
            return out.complete();
          }
          const messages = id ? await readHistory(db, userId, id) : [];
          const runId = crypto.randomUUID();
          out.next({ type: "RUN_STARTED", threadId, runId });
          if (id && messages.length) out.next({ type: "STATE_SNAPSHOT", snapshot: { jiajiaThreadId: id } });
          out.next({ type: "MESSAGES_SNAPSHOT", messages });
          out.next({ type: "RUN_FINISHED", threadId, runId });
          out.complete();
        })().catch((err) => out.error(err));
      });
    }
    // A run lives only in the request that started it, so there is nothing to look up or stop by thread id. The client stops
    // a run by aborting its request (the runner then aborts the in-process endpoint) and frees the turn with
    // POST /api/agent/stop, as the legacy panel does.
    async isRunning() { return false; }
    async stop() { return false; }
  })();
}

/** CopilotKit must not call anything of its own. COPILOTKIT_TELEMETRY_DISABLED is its documented switch; DO_NOT_TRACK is the convention it also reads. */
function silenceTelemetry() {
  if (typeof process === "undefined" || !process.env) return;
  process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";
  process.env.DO_NOT_TRACK = "1";
}

async function loadRuntime() {
  silenceTelemetry();
  const [copilot, agui, rx] = await Promise.all([import("@copilotkit/runtime/v2"), import("@ag-ui/client"), import("rxjs")]);
  return { CopilotRuntime: copilot.CopilotRuntime, createCopilotRuntimeHandler: copilot.createCopilotRuntimeHandler, AgentRunner: copilot.AgentRunner, HttpAgent: agui.HttpAgent, Observable: rx.Observable };
}

const isRun = (request, pathname) => request.method === "POST" && /\/agent\/[^/]+\/run$/.test(pathname);

/**
 * deps (tests only): gate(request, env, run) → Response | { who, guest, spentCookie? }; now(); aguiFetch(url, init) → Response;
 * agent(request, env) → Response (the in-process /api/agent/ag-ui); load() → the runtime classes; idleMs.
 * The Worker passes none: the gate is the one of /api/agent/chat and the AG-UI endpoint is called in this process.
 */
export async function handleCopilotRuntime(request, env, deps = {}) {
  if (env.COPILOTKIT_AT_EDGE !== "1") return json(404, { error: "not found" });
  const url = new URL(request.url);
  if (url.pathname !== COPILOT_RUNTIME_PATH && !url.pathname.startsWith(`${COPILOT_RUNTIME_PATH}/`)) return json(404, { error: "not found" });
  const run = isRun(request, url.pathname);
  const gate = await (deps.gate ?? (async (req, e, r) => (await import("../../src/web-agent/edge-http.js")).webAgentGate(req, e, r, { now: deps.now })))(request, env, run);
  if (gate instanceof Response) return gate;
  const { who, guest, spentCookie } = gate;
  if (!env.DB) return json(503, { error: "网页夹夹还没打开" });

  let body;
  if (run) {
    const text = await request.clone().text();
    try {
      if (text.length > MAX_BODY) throw new Error("too large");
      body = JSON.parse(text);
    } catch { return json(400, { error: "请求格式不正确" }); }
    // A guest has one free question and no thread (/api/agent/chat answers a guest's follow-up the same way).
    if (guest && Array.isArray(body?.messages) && body.messages.some((m) => m?.role === "assistant")) return json(401, { error: "登录后可以接着问", code: "login" });
  }
  if (guest && url.pathname.endsWith("/connect")) return json(401, { error: "请先登录", code: "login" });

  // The endpoint is answered by this Worker, so it is called in this process. A fetch to our own origin is a subrequest
  // to ourselves: Cloudflare refuses it (error 1042) or loops it through the same route.
  const rt = await (deps.load ?? loadRuntime)();
  const forwarded = Object.fromEntries(["cookie", "x-real-ip", "origin", "sec-fetch-site"].map((k) => [k, request.headers.get(k)]).filter(([, v]) => v));
  const upstream = new URL(AGUI_ASK_PATH, url.origin).href;
  // The gate above already counted this POST against AUTH_LIMIT; the endpoint runs the chat route's own checks again,
  // so it gets the bindings without the limiter, or every run would cost two requests of the per-IP limit.
  const innerEnv = env.AUTH_LIMIT ? { ...env, AUTH_LIMIT: undefined } : env;
  const aguiFetch = deps.aguiFetch ?? (async (input, init) => {
    const call = deps.agent ?? (async (req, e) => (await import("./web-agent.js")).handleAgent(req, e));
    return call(new Request(input, init), innerEnv);
  });
  // Created here, per request, and only now: see the note at the top.
  const runtime = new rt.CopilotRuntime({
    agents: () => ({ [AGENT_ID]: new rt.HttpAgent({ agentId: AGENT_ID, url: upstream, headers: forwarded, fetch: aguiFetch }) }),
    runner: threadRunner(rt, { db: env.DB, who, idleMs: deps.idleMs ?? IDLE_MS }),
    identifyUser: () => ({ id: "userId" in who ? `u:${who.userId}` : `g:${who.guestKey}` }),
    threads: { access: "owner" },
  });
  const handler = rt.createCopilotRuntimeHandler({ runtime, basePath: COPILOT_RUNTIME_PATH });
  const res = await handler(request);
  if (!spentCookie || res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.append("set-cookie", spentCookie);
  return new Response(res.body, { status: res.status, headers });
}
