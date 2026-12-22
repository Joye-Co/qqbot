// qqbot-connector（#327、#328）：QQ 接入端的入口。转发程序用一条出站 WebSocket 连到这里，
// 由路由 DO（Router）接收事件、去重、确认，并把动作下发给转发程序。
//
// 这个 Worker 单独部署、很少改动：Worker 每次部署都会断开它名下所有 DO 的 WebSocket，业务代码不放在这里。
//
// 环境变量（Worker 设置；keep_vars 保留控制台里的值）：
//   CONNECTOR_KEY        secret，必需，至少 32 个字符。转发程序连接和查询统计用的密钥；缺失时一律 503
//   CONNECTOR_KEY_NEXT   secret，可选。轮换期间同时接受的新密钥
//   ENVIRONMENT          "production" 或 "staging"（wrangler.jsonc 里按环境写死）。转发程序 hello 里的 env 必须一致
//   MEDIA_BUCKET         可选，R2 绑定。只在 staging 的 wrangler 里声明；没有绑定时 /media 返回 503（#329）
//   GROUP_AGENT          可选，群 DO 绑定（#723）。只在 staging 声明，指向 qqbot-group-agent-staging
//   CLOUD_GROUPS         可选，云上群名单，逗号分隔的群号（#723）。只有这些群的消息交给群 DO，也只有往这些群的群消息能下发。
//                        没有或为空就是纯影子模式。在控制台里设成密钥，群号不写进仓库
//   GROUP_INGEST         默认打开；设成 "off" 时跳过云上群消息的 /ingest 存档（#334, #1742）。
//   CLOUD_BINDING        绑定码私信（#852, #1742）：默认打开，设成 "off" 关闭。开着时只收本环境的绑定码
//                        和随后的「确认」，其余私信丢弃。还要 DB（D1，wrangler.jsonc）、ACCOUNT_SECRET（secret，和 gateway 同值）、
//                        PUBLIC_GROUPS（密钥，公开群号），缺任何一项就不处理。转发程序按 bot 配置的 cloudBinding 用同一条规则放行回复。
//   BIND_REPLY           可选，"private" 时绑定回复不带群号（和 bot 的 dashboard.accounts.bindReply 同义），默认按临时会话带公开群
import { authorized, validKeys } from "../lib/http-auth.js";
import { CODES, LIMITS, PING, PONG, PROTOCOL_VERSION, actionKind, dedupeMaterial, eventKind, parseConnectorFrame } from "../lib/protocol.js";
import { groupTurnFromEvent, interviewFromEvent } from "../lib/group-turn.js";
import { feedbackIntent } from "../../src/answer-feedback-rules.js";
import { controlCommand } from "../../src/control-command-rules.js";
import { CloudMessages, MODE, cloudGroupSet, groupSendAllowed, messageKey } from "../lib/mode.js";
import { RepeatStreaks, failureReason, moderateRepeats } from "../../src/repeat-streak.js";
import { fortuneCandidate, fortuneNotice, muteFortuneTeller, quotesBot } from "../../src/fortune-mute.js";
import { admitGroupMessage, managesGroup } from "../../src/group-trigger.js";
import { DEFAULT_RATE_LIMIT, createRateLimiter } from "../../src/rate-limit.js";
import { GROUP_AGENT_DEFAULT } from "../../src/model-aliases.js";
import { handleMedia } from "./media.js";
import { BindReplies, bindReplyParams, bindReplyKind, bindingState, handlePrivateBind, publicGroupList } from "../lib/private-bind.js";
import { PerkReplies, perkReplyParams, plainPrivateText } from "../lib/perk-passphrase.js";

const empty = (status) => new Response(null, { status });
/** #878: /refusal and /reply-blocklist carry their arguments; the other commands are the whole text. */
const commandText = (command, event) => command === "refusal" || command === "reply_blocklist"
  ? { text: (Array.isArray(event?.message) ? event.message : []).filter((s) => s?.type === "text").map((s) => s.data?.text ?? "").join("").trim().slice(0, 200) }
  : undefined;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

// 仪表盘只经 POST /act 调用路由 DO。白名单以外的动作不进连接。业务判断仍在账本那一侧，不放在这个 Worker 里。
// get_group_member_info（#334）：调度 Worker 经 DO 绑定刷新群成员身份。只读，影子模式照常放行。
// get_image（#892）：群 DO 的 see_image 让转发程序把本条消息的图片传进 R2（#329），只回 r2Key。只读。
// qqbot_strict_image_read（#976）：see_image 先用它，NapCat 核对图片属于本群这条消息后直接给字节，转发程序传进 R2。只读。
// get_msg（#881）：群 DO 按 bot 的规则读这一轮引用的原消息（get_forward_msg 读合并转发）。只读。
// upload_group_file（#882）：群 DO 回发本群存档文件，只带 r2Key，转发程序自己取字节落临时文件（lib/mode.js）。
// get_group_info：只读群聚合信息（仅返回 group_name、member_count、max_member_count，剥离其他字段）。
// #880、#882：三个严格文档动作都是读取。群 DO 读附件、存档群文件时用，转发程序把读出的字节传进 R2，只回 r2Key（connector/host/media.js）。
const ACT_ACTIONS = new Set(["get_login_info", "get_group_info", "get_group_msg_history", "get_msg", "get_forward_msg", "get_group_member_info", "get_image",
  "qqbot_strict_image_read", "qqbot_strict_document_capability", "qqbot_strict_document_notice", "qqbot_strict_document_read", "send_group_msg", "send_group_forward_msg", "upload_group_file"]);

/** get_group_info 只放行正整数 group_id（及可选布尔 no_cache），响应只留群名与聚合人数。 */
function groupInfoParams(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const raw = params.group_id;
  const groupId = typeof raw === "number" ? raw : (typeof raw === "string" && /^[1-9][0-9]{0,18}$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null;
  return typeof params.no_cache === "boolean" ? { group_id: groupId, no_cache: params.no_cache } : { group_id: groupId };
}

function sanitizeGroupInfo(result) {
  if (!result || typeof result !== "object" || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) return result;
  const { group_name, member_count, max_member_count } = result.data;
  const data = {};
  if (typeof group_name === "string") data.group_name = group_name;
  if (typeof member_count === "number" && Number.isFinite(member_count)) data.member_count = member_count;
  if (typeof max_member_count === "number" && Number.isFinite(max_member_count)) data.max_member_count = max_member_count;
  return { ...result, data };
}

/** 公网边缘会加上的头。/act 拒绝它们，避免拿着密钥从浏览器或公网直接发。/connect 和 /stats 不拒绝：转发程序就在公网上。 */
function edgeAnnotated(request) {
  for (const key of request.headers.keys()) {
    const name = key.toLowerCase();
    if (name === "origin" || name === "forwarded" || name === "via" || name === "x-real-ip" || name === "referer") return true;
    if (name.startsWith("x-forwarded-") || name.startsWith("sec-fetch-") || name.startsWith("cf-")) return true;
  }
  return false;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    // Bytes stay on this Worker. The routing DO is not woken for an upload or a read (#329).
    if (pathname === "/media") return handleMedia(request, env);
    if (pathname !== "/connect" && pathname !== "/stats" && pathname !== "/act") return empty(404);
    const keys = validKeys(env);
    if (!keys.length) return empty(503);
    if (!(await authorized(request, keys))) return empty(401);
    if (pathname === "/act") {
      if (request.method !== "POST") return empty(405);
      if (edgeAnnotated(request)) return empty(403);
    }
    // 每个环境一个 bot 账号，所以只有一个路由实例。
    const router = env.ROUTER.get(env.ROUTER.idFromName("main"));
    if (pathname === "/stats") return request.method === "GET" ? router.fetch("https://router/stats") : empty(405);
    if (pathname === "/act") return router.fetch(request);
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") return empty(426);
    return router.fetch(request);
  },
};

const DAY_MS = 86_400_000;
const SEEN_KEEP_MS = DAY_MS;
const STATS_DAYS = 14;
/** #1147 复读计数和重放去重的有效期：超过就不算连续。 */
const REPEAT_TTL_MS = 10 * 60_000;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * 路由 DO。这里的 SQLite 只给这条长连接用（休眠或重启后不丢）：去重、按日计数、最近一次 hello。
 * 不提供存储接口。群状态、对话记忆、发送账本、会话在 D1；群 DO 只跑循环。
 * - seen：去重记录，保留 24 小时；
 * - daily：按 UTC 日、按种类的计数，带延迟合计和最大值，用来和 Mac mini 上 bot 的计数对比；
 * - state：最近一次 hello 的信息和 NapCat 连接状态。
 * 每条事件写两行（seen 一行、daily 一行），按 2026-10 的计费规则远低于包含额度。
 */
export class Router {
  constructor(ctx, env, deps = {}) {
    this.ctx = ctx;
    this.env = env;
    this.now = deps.now ?? Date.now;
    this.sql = ctx.storage.sql;
    /** action id → { resolve, timer } */
    this.pending = new Map();
    this.inserts = 0;
    this.rates = createRateLimiter();
    // #334 撤回复读：连续计数和最近的云上群消息。内存里是缓存，#1147 起同步写进本 DO 的 SQLite，休眠驱逐重建后读回。
    this.repeats = new RepeatStreaks(() => true);
    this.cloudMessages = new CloudMessages();
    this.cloudNotes = 0;
    // #334 算命禁言：处理过的请求（群:消息），只在内存。重放由 seen 去重挡住，这里再挡一次同一 DO 实例里的并发。
    this.fortunes = new Set();
    // #852 绑定码私信：放行登记只在内存，一条回复用一次。绑定处理一条接一条，「确认」不会跑到码的前面。
    this.bindReplies = new BindReplies(this.now);
    this.perkReplies = new PerkReplies(this.now);
    this.bindChain = Promise.resolve();
    this.makeBinder = deps.binder ?? (async (env, act, now) => (await import("./bind.js")).cloudBinder(env, act, now));
    this.claimPerk = typeof deps.perkClaim === "function" ? deps.perkClaim : null;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS seen_at ON seen(at);
      CREATE TABLE IF NOT EXISTS daily (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, lat_sum INTEGER NOT NULL, lat_max INTEGER NOT NULL, PRIMARY KEY(day, kind));
      CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repeat_streaks (grp TEXT PRIMARY KEY, key TEXT NOT NULL, ids TEXT NOT NULL, triggered INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS repeat_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_messages (id TEXT PRIMARY KEY, grp TEXT NOT NULL, usr TEXT NOT NULL, at INTEGER NOT NULL);`);
    this.restoreModeration();
    // 心跳由运行时直接应答，不叫醒 DO，也就不计持续时间。
    if (typeof WebSocketRequestResponsePair !== "undefined") ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** #1147 读回复读计数和云上群消息 id：过期的计数丢掉，云上群消息按写入顺序恢复。 */
  restoreModeration() {
    const now = this.now(), floor = now - REPEAT_TTL_MS;
    this.sql.exec("DELETE FROM repeat_streaks WHERE at < ?", floor);
    this.sql.exec("DELETE FROM repeat_seen WHERE at < ?", floor);
    this.streakAt = new Map();
    for (const r of this.sql.exec("SELECT grp, key, ids, triggered, at FROM repeat_streaks").toArray()) {
      this.repeats.streaks.set(Number(r.grp), { key: r.key, ids: JSON.parse(r.ids), triggered: r.triggered === 1 });
      this.streakAt.set(Number(r.grp), r.at);
    }
    for (const r of this.sql.exec("SELECT id, grp, usr FROM cloud_messages ORDER BY at, rowid").toArray()) this.cloudMessages.ids.set(r.id, { group: r.grp, user: r.usr });
  }

  /** 把一个群的复读计数写回（没有计数就删行）。 */
  saveStreak(group) {
    const s = this.repeats.streaks.get(group);
    if (!s) { this.streakAt.delete(group); this.sql.exec("DELETE FROM repeat_streaks WHERE grp = ?", String(group)); return; }
    const at = this.now();
    this.streakAt.set(group, at);
    this.sql.exec("INSERT INTO repeat_streaks VALUES (?, ?, ?, ?, ?) ON CONFLICT(grp) DO UPDATE SET key = excluded.key, ids = excluded.ids, triggered = excluded.triggered, at = excluded.at",
      String(group), s.key, JSON.stringify(s.ids), s.triggered ? 1 : 0, at);
  }

  /** 记下一条云上群消息，并写进 SQLite；表和内存同一个上限。 */
  noteCloudMessage(event, groups) {
    const id = messageKey(event.message_id);
    this.cloudMessages.note(event, groups);
    const seen = id && this.cloudMessages.ids.get(id);
    if (!seen) return;
    this.sql.exec("INSERT INTO cloud_messages VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET grp = excluded.grp, usr = excluded.usr, at = excluded.at", id, seen.group, seen.user, this.now());
    if (++this.cloudNotes % 256 === 0) this.sql.exec("DELETE FROM cloud_messages WHERE rowid NOT IN (SELECT rowid FROM cloud_messages ORDER BY at DESC, rowid DESC LIMIT ?)", this.cloudMessages.limit);
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/stats") return json(200, this.stats());
    if (pathname === "/act") return this.actHttp(request);
    const [client, server] = Object.values(new WebSocketPair());
    // 同一时间只保留一条连接：新的连上来，旧的关掉。
    for (const old of this.ctx.getWebSockets()) { try { old.close(4000, "replaced"); } catch {} }
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const f = parseConnectorFrame(typeof message === "string" ? message : new TextDecoder().decode(message));
    if (!f) { this.bump("malformed"); return; }
    if (f.type === "hello") return this.hello(ws, f);
    const att = ws.deserializeAttachment();
    if (!att?.connectorId) { try { ws.close(4002, "hello first"); } catch {} return; }
    if (f.type === "event") return this.event(ws, f);
    if (f.type === "result") return this.result(f);
    if (f.type === "late-result") { this.bump("late_result"); return; }
    if (f.type === "napcat") {
      ws.serializeAttachment({ ...att, napcat: f.connected });
      this.setState({ napcat: f.connected });
      this.bump(f.connected ? "napcat_up" : "napcat_down");
    }
  }

  hello(ws, f) {
    const expected = this.env.ENVIRONMENT || "production";
    if (f.env !== expected) { this.bump("wrong_env"); try { ws.close(4003, "wrong environment"); } catch {} return; }
    ws.serializeAttachment({ connectorId: f.connectorId, selfId: f.selfId, napcat: f.napcat });
    this.setState({ connectorId: f.connectorId, selfId: f.selfId, napcat: f.napcat, lastHelloAt: this.now() });
    this.bump("hello");
    // 转发程序缓冲满了丢弃的事件：只能计数和告警，找不回来。
    if (f.dropped) this.bump("dropped", f.dropped);
    ws.send(JSON.stringify({ type: "welcome", version: PROTOCOL_VERSION, mode: MODE }));
  }

  async event(ws, f) {
    const now = this.now();
    const key = await sha256(dedupeMaterial(f.event));
    // 先查再交给群 DO。去重记录等对方收下之后才写，接受失败不占键，转发程序重发仍是新事件。
    const seen = this.sql.exec("SELECT 1 AS n FROM seen WHERE key = ?", key).toArray().length > 0;
    if (seen) { this.bump("duplicate"); ws.send(JSON.stringify({ type: "ack", upTo: f.seq })); return; }
    // #1018：存档失败不挡住这一轮。对象不可达仍不回 ack，转发程序会重发。
    try {
      await this.ingest(f);
    } catch {
      return;
    }
    // #882 群文件在复读判断之前交出去：被撤回的复读也和 bot 一样先存档。失败只计数，不挡 ack。
    await this.groupFiles(f);
    // 被判为复读的消息不交给群 DO，和 bot 一样不回答（src/handler.ts 的 anti_repeat）。
    const att = ws.deserializeAttachment();
    const consumed = await this.feedback(f) || this.privateMessage(f) || this.moderate(f) || await this.fortune(f, att);
    const pending = consumed ? undefined : this.interview(f, att) ?? this.handOff(f, att);
    if (pending) {
      let res;
      try { res = await pending; } catch { return; }
      if (!res || (res.status !== 200 && res.status !== 202)) return;
    }
    const fresh = this.sql.exec("INSERT OR IGNORE INTO seen VALUES (?, ?)", key, now).rowsWritten > 0;
    if (fresh) {
      this.bump(`event:${eventKind(f.event)}`, 1, Math.max(0, now - f.receivedAt));
      if (++this.inserts % 256 === 0) this.sql.exec("DELETE FROM seen WHERE at < ?", now - SEEN_KEEP_MS);
    } else this.bump("duplicate");
    ws.send(JSON.stringify({ type: "ack", upTo: f.seq }));
  }

  /**
   * #334 撤回复读，和 bot 的 src/onebot.ts 同一份判断（src/repeat-streak.js）。只看云上群的群消息，
   * 并且转发程序按 bot 配置标了 antiRepeat（groupPolicies 没关掉）。第四条起撤回，第四条时发一次警告。
   * 不需要群 DO 绑定。返回 true 表示这条是复读，不再交给群 DO。
   */
  moderate(frame) {
    const event = frame.event;
    if (!event || event.post_type !== "message" || event.message_type !== "group") return false;
    const groups = cloudGroupSet(this.env && this.env.CLOUD_GROUPS);
    const groupKey = typeof event.group_id === "number" || typeof event.group_id === "string" ? String(event.group_id) : "";
    if (!groups.has(groupKey)) return false;
    this.noteCloudMessage(event, groups);
    if (frame.antiRepeat !== true) return false;
    const group = Number(groupKey), now = this.now();
    // 超过有效期的计数不算连续。
    if (now - (this.streakAt.get(group) ?? now) > REPEAT_TTL_MS) this.repeats.streaks.delete(group);
    // 重放的事件（同一群同一消息 id）不再计数：repeat_seen 跨实例，RepeatStreaks 自己的 seen 只管当前实例。
    const seenKey = `${group}:${Number(event.message_id)}`;
    if (this.sql.exec("INSERT OR IGNORE INTO repeat_seen VALUES (?, ?)", seenKey, now).rowsWritten === 0) return false;
    if (++this.cloudNotes % 256 === 0) this.sql.exec("DELETE FROM repeat_seen WHERE at < ?", now - REPEAT_TTL_MS);
    const decision = this.repeats.observe(event);
    this.saveStreak(group);
    if (!decision.triggered) return false;
    this.bump("anti_repeat");
    const call = (action, params) => this.act({ action, params });
    // 失败只记原因标签（retcode 或动作结果 code），不记群号、QQ 号、消息内容。
    void moderateRepeats(decision, group, call, (_id, error) => this.bump(error ? `anti_repeat_failed:${failureReason(error)}` : "anti_repeat_withdrawn"))
      .catch((error) => this.bump(`anti_repeat_warn_failed:${failureReason(error)}`));
    return true;
  }

  /**
   * #334 算命禁言，和 bot 的 GroupModeration 同一份判断（src/fortune-mute.js）。只看云上群、转发程序按 bot 配置标了
   * fortuneMute 的群消息。引用回复先核对引用的是夹夹自己的消息，核对不了就不算（交给群 DO 照常处理）。
   * 认下之后先返回，事件照常写去重记录、回 ack；禁言在后台只做一次，结果不明不重试。转发程序标的 admin（管理员或群管理）不禁言。
   */
  async fortune(frame, att) {
    const event = frame.event;
    if (frame.fortuneMute !== true || !event || event.post_type !== "message" || event.message_type !== "group") return false;
    const groups = cloudGroupSet(this.env && this.env.CLOUD_GROUPS);
    if (!groups.has(String(event.group_id))) return false;
    const selfId = Number(att && att.selfId) || 0;
    const candidate = fortuneCandidate(event, selfId);
    if (!candidate) return false;
    const call = (action, params) => this.act({ action, params });
    if (candidate.replyId !== null) {
      try { if (!await quotesBot(event, selfId, candidate.replyId, call)) return false; }
      catch { return false; }
    }
    const key = `${event.group_id}:${event.message_id}`;
    if (this.fortunes.has(key)) return true;
    this.fortunes.add(key);
    if (this.fortunes.size > 4096) this.fortunes.delete(this.fortunes.values().next().value);
    this.bump("fortune");
    void (async () => {
      const state = await muteFortuneTeller(event, selfId, { protectedUser: frame.admin === true, call });
      this.bump(`fortune_${state.replace(/-/g, "_")}`);
      if (await fortuneNotice(Number(event.group_id), call) !== "ok") this.bump("fortune_notice_failed");
    })();
    return true;
  }

  /**
   * #852 私信只在这里看。CLOUD_BINDING 打开且配置齐全时，绑定码和「确认」在后台交给 BindingService 处理一次：
   * 和算命禁言一样先写去重记录、回 ack，结果不明的回复不重发。其他私信、开关没开时，私信都只计数，不交给群 DO，也不存。
   * 返回 true 表示这条私信已经处理完（包括丢弃）。
   */
  privateMessage(frame) {
    const event = frame.event;
    if (!event || event.post_type !== "message" || event.message_type !== "private") return false;
    const bindOn = bindingState(this.env) === "on";
    const perkOn = typeof this.claimPerk === "function";
    if (!bindOn && !perkOn) return true;
    const env = this.env;
    const environment = env.ENVIRONMENT === "staging" ? "staging" : "production";
    const count = (kind) => this.bump(kind);
    const act = (req) => this.act(req);
    this.bindChain = this.bindChain.then(async () => {
      if (perkOn) {
        const qqId = Number(event?.user_id);
        const text = plainPrivateText(event);
        if (text !== null && Number.isSafeInteger(qqId) && qqId > 0) {
          let claim;
          try { claim = await this.claimPerk(qqId, text); } catch { count("perk_claim_failed"); claim = null; }
          if (claim?.status === "hit" && typeof claim.reply === "string") {
            const allowedGroups = Array.isArray(claim.groups) ? claim.groups.map(Number).filter((g) => Number.isSafeInteger(g) && g > 0) : [];
            const params = perkReplyParams(event, claim.reply, allowedGroups, claim.matchedGroup, env.BIND_REPLY);
            if (!this.perkReplies.allow(params.user_id, params.group_id, claim.reply)) { count("perk_claim_reply_rejected"); return; }
            const res = await this.act({ action: "send_private_msg", params });
            count(res?.code === CODES.OK ? "perk_claim_hit" : "perk_claim_reply_failed");
            return;
          }
          if (claim?.status === "denied_not_member") { count("perk_claim_denied_not_member"); return; }
          if (claim?.status === "lookup_failed") { count("perk_claim_lookup_failed"); return; }
        }
      }
      if (!bindOn) return;
      let binder;
      try { binder = await this.makeBinder(env, act, this.now); } catch { count("bind_failed"); return; }
      await handlePrivateBind({
        event, environment, binder, count,
        send: async (text) => {
          const params = bindReplyParams(event, text, publicGroupList(env.PUBLIC_GROUPS), env.BIND_REPLY);
          this.bindReplies.allow(params.user_id, params.group_id, text);
          const res = await this.act({ action: "send_private_msg", params });
          count(res?.code === CODES.OK ? `bind_${bindReplyKind(text)}` : "bind_reply_failed");
        },
      });
    }).catch(() => count("bind_failed"));
    return true;
  }

  /**
   * #334: with GROUP_INGEST=on, every group message of a cloud group (复读 and messages that do not mention
   * the bot included) goes to that group's object at /ingest, which stores the raw row in R2 and the
   * dashboard row in D1. True when there is nothing to store or the object stored it. A non-200 is an
   * archive failure: counted, and the caller still opens the turn (#1018). A thrown fetch means the
   * object is unreachable and is rethrown so the event stays unacked. Event content is not logged here.
   */
  async ingest(frame) {
    const ns = this.env && this.env.GROUP_AGENT;
    if (!this.env || this.env.GROUP_INGEST === "off" || !ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return true;
    const event = frame.event;
    if (!event || event.post_type !== "message" || event.message_type !== "group") return true;
    const groupKey = typeof event.group_id === "number" || typeof event.group_id === "string" ? String(event.group_id) : "";
    if (!cloudGroupSet(this.env.CLOUD_GROUPS).has(groupKey)) return true;
    try {
      const res = await ns.get(ns.idFromName(groupKey)).fetch(new Request("https://group-agent/ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receivedAt: frame.receivedAt, event }),
      }));
      if (res && res.status === 200) { this.bump("ingest"); return true; }
    } catch (error) {
      this.bump("ingest_failed");
      throw error;
    }
    this.bump("ingest_failed");
    return false;
  }

  /**
   * #923: an interview command in a cloud group goes to the group object's /interview, with or without @ and outside
   * the rate limit, like the bot's reception layer (src/handler.ts). It never reaches /turn or the model. Undefined
   * when this event is not one, so handOff runs as before.
   */
  interview(frame, att) {
    const ns = this.env && this.env.GROUP_AGENT;
    if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return;
    const event = frame.event;
    const groupKey = event && (typeof event.group_id === "number" || typeof event.group_id === "string") ? String(event.group_id) : "";
    if (!cloudGroupSet(this.env.CLOUD_GROUPS).has(groupKey) || !this.inScope(frame, groupKey)) return;
    const submission = interviewFromEvent(event, Number(event?.self_id) || Number(att?.selfId) || 0);
    if (!submission) return;
    this.bump("interview");
    try {
      return Promise.resolve(ns.get(ns.idFromName(submission.groupId)).fetch(new Request("https://group-agent/interview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(submission),
      })));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /** The bot config's group whitelist, as the host annotated it; without an annotation, env.groups or every group. */
  inScope(frame, groupKey) {
    return typeof frame.inScope === "boolean"
      ? frame.inScope
      : Array.isArray(this.env.groups)
        ? this.env.groups.map(String).includes(groupKey)
        : true;
  }

  /**
   * #882: a cloud group's file messages, group_upload notices and recalls go to that group's object at /files.
   * The object records the rows and archives in the background, the same events the bot's archive takes
   * (src/group-files-runtime.ts). A failure is counted and the event is still acked: archiving never holds
   * message handling, as on the bot. Event content is not logged here.
   */
  async groupFiles(frame) {
    const ns = this.env && this.env.GROUP_AGENT;
    if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return;
    const event = frame.event;
    const fileMessage = event?.post_type === "message" && event.message_type === "group" && Array.isArray(event.message) && event.message.some((s) => s?.type === "file");
    const notice = event?.post_type === "notice" && (event.notice_type === "group_upload" || event.notice_type === "group_recall");
    if (!fileMessage && !notice) return;
    const groupKey = typeof event.group_id === "number" || typeof event.group_id === "string" ? String(event.group_id) : "";
    if (!cloudGroupSet(this.env.CLOUD_GROUPS).has(groupKey)) return;
    try {
      const res = await ns.get(ns.idFromName(groupKey)).fetch(new Request("https://group-agent/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event }),
      }));
      if (res && (res.status === 200 || res.status === 202)) { this.bump("group_files"); return; }
    } catch {}
    this.bump("group_files_failed");
  }

  /**
   * #1205: a cloud group member's quoting reply 有用 / 没用 / 撤销反馈 goes to the group object's /feedback. True when it
   * was feedback on a recorded bot answer: the message is then not a question, even with an @. Any failure is false:
   * the event is handled as before and feedback never holds the ack.
   */
  async feedback(frame) {
    const ns = this.env && this.env.GROUP_AGENT;
    if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return false;
    const event = frame.event;
    if (!feedbackIntent(event)) return false;
    const groupKey = typeof event.group_id === "number" || typeof event.group_id === "string" ? String(event.group_id) : "";
    if (!cloudGroupSet(this.env.CLOUD_GROUPS).has(groupKey)) return false;
    try {
      const res = await ns.get(ns.idFromName(groupKey)).fetch(new Request("https://group-agent/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receivedAt: this.now(), event }),
      }));
      if (res && res.status === 200) return (await res.json()).matched === true;
    } catch {}
    this.bump("feedback_failed");
    return false;
  }

  /**
   * Start the group loop when a binding exists. Mention check and rate limit run first,
   * the same functions the bot uses. The group model file is passed as selected.
   * Undefined when this event is not handed to the object.
   */
  handOff(frame, att) {
    const ns = this.env && this.env.GROUP_AGENT;
    if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return;
    const event = frame.event;
    const groupKey = event && (typeof event.group_id === "number" || typeof event.group_id === "string") ? String(event.group_id) : "";
    // 只有云上群交给群 DO（#723）。其他群仍是影子：记下就算收下，不调用模型。
    if (!cloudGroupSet(this.env.CLOUD_GROUPS).has(groupKey)) return;
    // #877: control commands, recognised by the bot's rules, go to the group object's /control before the trigger
    // check and the rate limit. They never become a question. Who may run them is the group object's check.
    const command = controlCommand(event?.message, Number(event?.self_id) || Number(att?.selfId) || 0);
    // 「结束文件对话」stays a turn: the group object's document round handles it (#880).
    if (command && command !== "exit_document") return this.control(ns, groupKey, event, command);
    const limits = frame.rateLimit || this.env.rateLimit || DEFAULT_RATE_LIMIT;
    const inScope = this.inScope(frame, groupKey);
    const userId = Number(event?.user_id);
    const groupId = Number(event?.group_id);
    const isAdmin = typeof frame.admin === "boolean"
      ? frame.admin
      : managesGroup(userId, groupId, {
        groups: Array.isArray(this.env.groups) ? this.env.groups : [groupId],
        admins: this.env.admins ?? [],
        groupAdmins: this.env.groupAdmins ?? {},
      });
    const now = this.now();
    const scope = `group:${event?.group_id}`;
    const decision = admitGroupMessage(event, {
      selfId: Number(event?.self_id) || Number(att?.selfId) || 0,
      inScope,
      isAdmin,
      limits,
      selected: GROUP_AGENT_DEFAULT,
      now,
      rateCheck: (id, admin, rateScope, at) => this.rates.peek(id, admin, rateScope, at, limits),
    });
    if (decision.kind === "reply") {
      void this.act({
        action: "send_group_msg",
        params: { group_id: groupId, message: [{ type: "text", data: { text: decision.text } }] },
      });
      return;
    }
    if (decision.kind !== "model") return;
    const turn = groupTurnFromEvent(event, decision.question);
    if (!turn) return;
    this.rates.commit(userId, isAdmin, scope, now);
    const stub = ns.get(ns.idFromName(turn.groupId));
    const release = () => this.rates.cancel(userId, isAdmin, scope, now);
    if (!stub || typeof stub.fetch !== "function") {
      release();
      return Promise.reject(new Error("group agent"));
    }
    let pending;
    try {
      pending = stub.fetch(new Request("https://group-agent/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(turn),
      }));
    } catch (error) {
      release();
      return Promise.reject(error);
    }
    return Promise.resolve(pending).then((res) => {
      if (!res || (res.status !== 200 && res.status !== 202)) release();
      return res;
    }, (error) => {
      release();
      throw error;
    });
  }

  /** POST /control on the group object. A command the object does not handle yet is still consumed (200). */
  control(ns, groupKey, event, command) {
    const turnId = /^[1-9][0-9]{0,18}$/.test(String(event?.message_id ?? "")) ? String(event.message_id) : "";
    const userId = /^[1-9][0-9]{0,18}$/.test(String(event?.user_id ?? "")) ? String(event.user_id) : undefined;
    if (!turnId) return;
    this.bump(`control_${command}`);
    let stub;
    try { stub = ns.get(ns.idFromName(groupKey)); } catch (error) { return Promise.reject(error); }
    return stub.fetch(new Request("https://group-agent/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: groupKey, turnId, command, ...(userId ? { userId } : {}), ...(commandText(command, event) ?? {}) }),
    }));
  }

  result(f) {
    const p = this.pending.get(f.id);
    if (!p) { this.bump("orphan_result"); return; }
    this.pending.delete(f.id);
    clearTimeout(p.timer);
    p.resolve({ code: f.code, status: f.status ?? null, retcode: f.retcode ?? null, data: f.data ?? null });
  }

  async webSocketClose(ws, code) {
    this.closed();
    try { ws.close(code === 1005 ? 1000 : code, "closing"); } catch {}
  }

  async webSocketError() {
    this.closed();
  }

  closed() {
    this.bump("disconnect");
    // 已经下发、还没回来的动作：结果未知，绝不自动重发。
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.resolve({ code: CODES.CONNECTION_CLOSED }); this.pending.delete(id); }
  }

  /** POST /act。只接受 ACT_ACTIONS 里的动作，请求体不写日志。 */
  async actHttp(request) {
    let text;
    try { text = await request.text(); }
    catch { return json(200, { code: CODES.REFUSED, error: "invalid action" }); }
    if (text.length > 1_000_000) return json(413, { error: "body too large" });
    let body;
    try { body = JSON.parse(text); }
    catch { return json(200, { code: CODES.REFUSED, error: "invalid action" }); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !ACT_ACTIONS.has(body.action)) {
      return json(200, { code: CODES.REFUSED, error: "invalid action" });
    }
    let params = body.params ?? {};
    if (body.action === "get_group_info") {
      params = groupInfoParams(body.params);
      if (!params) return json(200, { code: CODES.REFUSED, error: "invalid action" });
    }
    const result = await this.act({ action: body.action, params, timeoutMs: body.timeoutMs });
    return json(200, body.action === "get_group_info" ? sanitizeGroupInfo(result) : result);
  }

  /**
   * 下发一个 NapCat 动作（业务处理用 RPC 调用）。影子模式下发送类一律拒绝，只有往 CLOUD_GROUPS 里的群发群消息放行（#723），
   * 以及撤回这里收到过的云上群消息、按算命规则禁言在云上群说过话的人 24 小时（#334），和绑定处理刚登记的那一条私聊回复（#852）；
   * 读取类照常执行。
   * 返回 { code, status, retcode, data }。
   */
  async act({ action, params = {}, timeoutMs = LIMITS.defaultActionTimeoutMs } = {}) {
    if (typeof action !== "string" || !/^[a-z_]{1,80}$/.test(action) || !params || typeof params !== "object" || Array.isArray(params)) return { code: CODES.REFUSED, error: "invalid action" };
    const kind = actionKind(action);
    const groups = cloudGroupSet(this.env?.CLOUD_GROUPS);
    if (kind === "send" && !groupSendAllowed(action, params, groups) && !this.cloudMessages.allows(action, params, groups)
      && !this.bindReplies.take(action, params) && !this.perkReplies.take(action, params)) { this.bump("refused_send"); return { code: CODES.REFUSED, error: "not allowed" }; }
    if (kind === "send") this.bump("cloud_send");
    const ws = this.ctx.getWebSockets().find((s) => s.deserializeAttachment()?.connectorId);
    if (!ws || ws.deserializeAttachment().napcat !== true) return { code: CODES.NOT_CONNECTED };
    if (this.pending.size >= LIMITS.inFlightActions) return { code: CODES.REFUSED, error: "busy" };
    const timeout = Math.min(Math.max(1, Number(timeoutMs) || LIMITS.defaultActionTimeoutMs), LIMITS.maxActionTimeoutMs);
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      // 转发程序自己按 timeout 回报 TIMEOUT；这里多等 5 秒给传输留余量。
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ code: CODES.TIMEOUT }); }, timeout + 5_000);
      timer?.unref?.();
      this.pending.set(id, { resolve, timer });
      try { ws.send(JSON.stringify({ type: "action", id, action, params, kind, timeoutMs: timeout })); }
      catch { clearTimeout(timer); this.pending.delete(id); resolve({ code: CODES.NOT_CONNECTED }); }
    });
  }

  bump(kind, n = 1, latency = 0) {
    this.sql.exec(`INSERT INTO daily VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, kind) DO UPDATE SET
      n = n + excluded.n, lat_sum = lat_sum + excluded.lat_sum, lat_max = max(lat_max, excluded.lat_max)`, day(this.now()), kind, n, latency, latency);
  }

  setState(values) {
    for (const [k, v] of Object.entries(values)) this.sql.exec("INSERT INTO state VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v));
  }

  /** 最近 14 天的计数，用来和 bot 的 /health 对比（#328 的验收）。 */
  stats() {
    const since = day(this.now() - (STATS_DAYS - 1) * DAY_MS);
    const days = {};
    for (const r of this.sql.exec("SELECT day, kind, n, lat_sum, lat_max FROM daily WHERE day >= ? ORDER BY day, kind", since).toArray()) {
      const d = (days[r.day] ??= {});
      d[r.kind] = r.kind.startsWith("event:") ? { n: r.n, latencyAvgMs: Math.round(r.lat_sum / r.n), latencyMaxMs: r.lat_max } : r.n;
    }
    const state = Object.fromEntries(this.sql.exec("SELECT k, v FROM state").toArray().map((r) => [r.k, JSON.parse(r.v)]));
    // 只报名单里有几个群，不报群号。
    return { mode: MODE, cloudGroups: cloudGroupSet(this.env?.CLOUD_GROUPS).size, binding: bindingState(this.env), connected: this.ctx.getWebSockets().length > 0, ...state, days };
  }
}
