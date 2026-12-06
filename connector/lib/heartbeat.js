// 心跳内容（#319）：只认白名单里的字段，类型不对就整条拒绝，多余字段直接丢掉。
// 源站那边按同一份白名单生成（src/heartbeat.ts），这里再校验一次，Worker 不存任何别的东西。

export const MAX_BODY = 4 * 1024;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const FEATURE = /^[\w.-]{1,40}$/;

/** 合法时返回只含白名单字段的新对象，否则返回 undefined。 */
export function parseHeartbeat(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== 1) return undefined;
  const { environment, connected, pending, overdueTasks, degraded, unhandledRejections, uptimeSec, commit } = raw;
  if (environment !== "production" && environment !== "staging") return undefined;
  if (typeof connected !== "boolean") return undefined;
  if (![pending, overdueTasks, unhandledRejections, uptimeSec].every(count)) return undefined;
  if (!Array.isArray(degraded) || degraded.length > 20 || !degraded.every((d) => typeof d === "string" && FEATURE.test(d))) return undefined;
  if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/.test(commit))) return undefined;
  return { v: 1, environment, connected, pending, overdueTasks, degraded: [...degraded], unhandledRejections, uptimeSec, ...(commit ? { commit } : {}) };
}
