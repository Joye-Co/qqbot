import { sitePathOf } from './site-links.js';
import type { SqlDb } from '../db/sql.js';
import { lowInfoField } from '../../gateway/lib/qa-info.js';
import { QA_CANONICAL_PATH, parseQaPermalink } from '../../gateway/lib/qa-permalink.js';
import { validMessage } from '../../gateway/lib/public-message.js';
import { RECENT_ROW_LIMIT, type RecentQa } from './recent-qa.js';
import { MAX_SEARCH_SOURCES, TECH_SYMBOL_SRC, careerSearchTerms, citeIdFor, groundedSources, groundingPrompt, includesAsciiToken, isCareerQuestion, isSocialTurn, mergeSources, searchContextSources, type GroundedSource, type SearchSourceRef } from './grounding.js';

/**
 * Public search for the web / MCP agent (#326, #22). Primary lookups use batched SQLite FTS5
 * trigram DF+N stats, strict AND → DF-pruned rarest-first OR ranked by relative bm25, and
 * run-normalized linear Robertson IDF gating; 2-char / split-4-char terms use bounded indexed
 * fallbacks filtered in JS. LIKE is never used.
 */
const CJK = /[\u3400-\u9fff]{3,8}/g, ID = /^[\w-]{1,64}$/, CJK_ONLY = /^[\u3400-\u9fff]+$/, ASCII_WORD = /^[a-z0-9&+#]+$/, DIGITS_ONLY = /^\d+$/, TECH_TAIL = /[+#]$/;
const DF_SLOTS = 24, DF_CAP = 64, OOV_IDF_SCALE = 1.25, OR_TERM_LIMIT = 8, FTS_CANDIDATES = 12, SHORT_ENTRY_CANDIDATES = 80, SHORT_QA_CANDIDATES = 120, HIT_LIMIT = 3, HALVES_MAX_GAP = 18;
const ARITH_SRC = String.raw`(?<![a-z0-9])(?:\d+(?:\.\d+)?(?:(?:\s*[+*×÷^]\s*|\s+[-/%]\s+|%)\d+(?:\.\d+)?)+(?:\s*=\s*\d+(?:\.\d+)?)?|\d+(?:\.\d+)?[-/]\d+(?:\.\d+)?\s*=\s*\d*(?:\.\d+)?|(?<![.-])\d{1,3}(?:\.\d+)?-\d{1,3}(?:\.\d+)?(?=\s*[？?]))(?![a-z0-9])`;
const AMP_SRC = String.raw`(?<![a-z0-9])[a-z0-9]{1,3}&[a-z0-9]{1,3}(?![a-z0-9])`;
const RUN_RE = new RegExp(`(?<arith>${ARITH_SRC})|${AMP_SRC}|(?<tech>${TECH_SYMBOL_SRC})|[\\u3400-\\u9fff]+|[^\\s\\p{P}\\p{S}\\p{C}\\u3400-\\u9fff]+`, 'gu');
const MODE_GATE = { tool: { minCov: 0.46, minRel: 0.40 }, fast: { minCov: 0.55, minRel: 0.50 } } as const;

export interface EdgeHitEntry { id: string; title: string; conclusion: string; points: string[]; asOf: string; mayExpire: boolean; url?: string }
export interface EdgeHitQa { id: string; question: string; answer: string; date: string; url?: string }
export interface EdgeHits { entries: EdgeHitEntry[]; qa: EdgeHitQa[] }
export type EdgeScope = 'all' | 'featured';
export type SearchMode = 'tool' | 'fast';
export interface QueryRun { raw: string; kind: 'fts' | 'short' | 'oov'; numeric?: boolean; ascii?: boolean; weight?: number; trigrams?: string[]; halves?: [string, string] }

/** Longest indexed token. Retained for callers/tests inspecting a single 3+ char trigram term. */
export function ftsTerm(query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return;
  const runs = q.match(CJK) ?? [];
  const words = q.split(/[^\p{L}\p{N}]+/u).filter(w => [...w].length >= 3 && [...w].length <= 16);
  return [...runs, ...words].sort((a, b) => [...b].length - [...a].length || a.localeCompare(b))[0];
}

/** Minimal zero-wordlist query tokenizer preserving tech symbols (`c#12` → `c#`, `c++20` → `c++`) and keeping arithmetic in the OOV denominator. */
export function tokenizeQuery(query: string): QueryRun[] {
  const q = query.trim().toLowerCase().normalize('NFKC');
  if (!q) return [];
  const runs: QueryRun[] = [], seen = new Set<string>();
  const add = (run: QueryRun) => { if (!seen.has(run.raw)) { seen.add(run.raw); runs.push(run); } };
  for (const m of q.matchAll(RUN_RE)) {
    const tok = m[0];
    if (m.groups?.arith) { add({ raw: tok, kind: 'oov', weight: Math.max(2, tok.match(/\d+(?:\.\d+)?/g)?.length ?? 2) }); continue; }
    if (m.groups?.tech) { const norm = tok.replace(/\d+$/, ''); add({ raw: norm, kind: norm.length >= 3 ? 'fts' : 'short', ascii: true }); continue; }
    const chars = [...tok].slice(0, 120);
    if (chars.length < 2) continue;
    const whole = chars.join('');
    if (DIGITS_ONLY.test(tok)) { if (chars.length >= 3) add({ raw: whole.slice(0, 32), kind: 'fts', numeric: true }); continue; }
    const isCjk = CJK_ONLY.test(tok);
    if (chars.length === 2) { add({ raw: whole, kind: 'short', ascii: ASCII_WORD.test(whole) }); continue; }
    const run: QueryRun = { raw: whole, kind: 'fts', ascii: !isCjk && ASCII_WORD.test(whole) };
    if (isCjk && chars.length >= 5) run.trigrams = Array.from({ length: chars.length - 2 }, (_, i) => chars.slice(i, i + 3).join(''));
    else if (isCjk && chars.length === 4) run.halves = [chars.slice(0, 2).join(''), chars.slice(2, 4).join('')];
    add(run);
  }
  return runs;
}

/** A quoted FTS5 phrase. Operators in the question stay inside the quotes. */
export const ftsMatch = (term: string) => `"${term.replaceAll('"', '')}"`;
/** Quoted FTS5 phrases combined with AND (strict multi-term match) or OR (broad bm25 recall). */
export const ftsQuery = (phrases: readonly string[], op: 'AND' | 'OR' = 'OR') => phrases.map(ftsMatch).join(` ${op} `);

const entryUrl = (id: string) => ID.test(id) ? `/entries?id=${id}` : undefined;
const safePath = (url: string | null) => url && url.startsWith('/') && !url.includes('//') && !url.includes('@') ? url : undefined;

/** #1289: the link is the page's current `/qa/<code>-<slug>`, so the cited link does not cost a 301. The stored `public_qa.url` is only the fallback. */
function qaHit(q: { id: string; question: string; answer: string; asked_on: string; url: string | null }, open: ReadonlyMap<string, string>): EdgeHitQa {
  const url = open.get(q.id) ?? safePath(q.url);
  return { id: q.id, question: q.question, answer: q.answer, date: q.asked_on, ...(url ? { url } : {}) };
}

function pointsOf(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string').slice(0, 4) : [];
  } catch { return []; }
}

const buildDfSql = (fts: 'entries_fts' | 'public_qa_fts', base: 'entries' | 'public_qa', join: string, filter: string) =>
  `SELECT (SELECT COALESCE(MAX(rowid), 0) FROM ${base}) AS n, ${Array.from({ length: DF_SLOTS }, (_, i) => `CASE WHEN ?${i + 2} != '' THEN (SELECT COUNT(*) FROM (SELECT 1 FROM ${fts} JOIN ${base} t ON t.id = ${fts}.${join} WHERE ${fts} MATCH ?${i + 2} AND ${filter} LIMIT ${DF_CAP})) ELSE 0 END AS d${i}`).join(', ')}`;
const DF_ENTRY_SQL = buildDfSql('entries_fts', 'entries', 'entry_id', "t.status = 'published' AND (?1 = 0 OR t.featured = 1)");
const DF_QA_SQL = buildDfSql('public_qa_fts', 'public_qa', 'qa_id', '(?1 = 0 OR t.visitor = 1)');
const ENTRY_SQL = `SELECT e.id, e.title, e.conclusion, e.points, e.as_of, e.may_expire, bm25(entries_fts) AS rank
  FROM entries_fts JOIN entries e ON e.id = entries_fts.entry_id
  WHERE entries_fts MATCH ? AND e.status = 'published' AND (? = 0 OR e.featured = 1)
  ORDER BY rank LIMIT ${FTS_CANDIDATES}`;
const QA_SQL = `SELECT q.id, q.question, q.answer, q.asked_on, q.url, bm25(public_qa_fts) AS rank
  FROM public_qa_fts JOIN public_qa q ON q.id = public_qa_fts.qa_id
  WHERE public_qa_fts MATCH ? AND (? = 0 OR q.visitor = 1)
  ORDER BY rank LIMIT ${FTS_CANDIDATES}`;
// Bounded indexed fallbacks for 2-char / split-4-char terms (no LIKE, no full scan; rides entries_status_updated & public_qa_asked).
// Coverage boundary: scans only the newest 80 published entries (updated_at DESC) and 120 Q&As (asked_on DESC, id DESC).
const SHORT_ENTRY_SQL = `SELECT id, title, conclusion, points, as_of, may_expire FROM entries
  WHERE status = 'published' AND (? = 0 OR featured = 1) ORDER BY updated_at DESC LIMIT ${SHORT_ENTRY_CANDIDATES}`;
const SHORT_QA_SQL = `SELECT id, question, answer, asked_on, url FROM public_qa
  WHERE asked_on >= '' AND (? = 0 OR visitor = 1) ORDER BY asked_on DESC, id DESC LIMIT ${SHORT_QA_CANDIDATES}`;

type EntryRow = { id: string; title: string; conclusion: string; points: string; as_of: string; may_expire: number; rank?: number };
type QaRow = { id: string; question: string; answer: string; asked_on: string; url: string | null; rank?: number };
type DfRow = { n: number; [k: `d${number}`]: number };
type RankCtx = { runs: readonly QueryRun[]; ftsRuns: readonly QueryRun[]; shortRuns: readonly QueryRun[]; halvesRuns: readonly QueryRun[]; n: number; dfMap: ReadonlyMap<string, number>; selectedOr: readonly string[]; mode: SearchMode };

const robertsonIdf = (df: number, n: number) => Math.log(1 + (Math.max(n, df) - df + 0.5) / (df + 0.5));
const matchRunExact = (text: string, run: QueryRun) => run.ascii && (run.kind === 'short' || TECH_TAIL.test(run.raw)) ? includesAsciiToken(text, run.raw) : text.includes(run.raw);

function sampleTrigrams(trigrams: readonly string[], budget: number): string[] {
  if (trigrams.length <= budget) return [...trigrams];
  if (budget <= 1) return [trigrams[trigrams.length - 1]!];
  const out: string[] = [];
  for (let k = 0; k < budget; k++) {
    const t = trigrams[Math.round((k * (trigrams.length - 1)) / (budget - 1))]!;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

function halvesMatchNear(text: string, [a, b]: readonly [string, string]): boolean {
  for (const seg of text.split(/[。！？!?\n]+/)) {
    for (let pa = seg.indexOf(a); pa !== -1; pa = seg.indexOf(a, pa + 1)) {
      for (let pb = seg.indexOf(b); pb !== -1; pb = seg.indexOf(b, pb + 1)) if (Math.abs(pa - pb) <= HALVES_MAX_GAP) return true;
    }
  }
  return false;
}

function matchCompactCompound(text: string, raw: string): number {
  const chars = [...raw], maxSpan = chars.length + HALVES_MAX_GAP;
  let best = 0;
  for (const seg of text.split(/[。！？!?\n]+/)) {
    for (let i = 0; seg.length >= 3 && i + 3 <= chars.length; i++) {
      for (let at = seg.indexOf(chars.slice(i, i + 3).join('')); at !== -1; at = seg.indexOf(chars.slice(i, i + 3).join(''), at + 1)) {
        const win = seg.slice(Math.max(0, at - maxSpan), at + maxSpan), covered = new Uint8Array(chars.length);
        for (let j = 0; j + 3 <= chars.length; j++) if (win.includes(chars.slice(j, j + 3).join(''))) covered.fill(1, j, j + 3);
        for (let j = 0; j + 2 <= chars.length; j++) if ((!covered[j] || !covered[j + 1]) && win.includes(chars.slice(j, j + 2).join(''))) covered.fill(1, j, j + 2);
        const frac = covered.reduce((a, b) => a + b, 0) / chars.length;
        if (frac >= 0.7 && frac > best) best = frac;
        if (best === 1) return 1;
      }
    }
  }
  return best;
}

type LongCjkProfile = { tris: readonly string[]; charW: Float64Array; inVocab: number; inVocabCount: number; total: number };

function analyzeLongCjk(run: QueryRun, dfMap: ReadonlyMap<string, number>, n: number): LongCjkProfile {
  const chars = [...run.raw], tris = run.trigrams ?? [];
  const minPos = new Float64Array(chars.length).fill(Infinity), probed = new Uint8Array(chars.length);
  for (let i = 0; i < tris.length; i++) {
    const d = dfMap.get(tris[i]!);
    if (d === undefined) continue;
    probed.fill(1, i, i + 3);
    if (d > 0) for (let j = i; j < i + 3; j++) if (d < minPos[j]!) minPos[j] = d;
  }
  const oovW = OOV_IDF_SCALE * robertsonIdf(0, n), charW = new Float64Array(chars.length);
  let inVocab = 0, inVocabCount = 0, total = 0;
  for (let i = 0; i < chars.length; i++) {
    if (!probed[i]) continue;
    const known = Number.isFinite(minPos[i]!);
    const w = known ? robertsonIdf(minPos[i]!, n) : oovW;
    if (known) { inVocab += w; inVocabCount++; }
    charW[i] = w;
    total += w;
  }
  return { tris, charW, inVocab, inVocabCount, total };
}

function scoreLongCjkRun(txt: string, profile: LongCjkProfile, dfMap: ReadonlyMap<string, number>): number {
  if (profile.total <= 0) return 0;
  const hit = new Uint8Array(profile.charW.length);
  for (let i = 0; i < profile.tris.length; i++) {
    const t = profile.tris[i]!;
    if ((dfMap.get(t) ?? 0) > 0 && txt.includes(t)) hit.fill(1, i, i + 3);
  }
  let matched = 0;
  for (let i = 0; i < hit.length; i++) if (hit[i]) matched += profile.charW[i]!;
  return matched / profile.total;
}

const satDf = (d: number, tableN: number) => d >= DF_CAP && tableN > DF_CAP ? Math.round(Math.sqrt(DF_CAP * tableN)) : d;

async function queryCorpusDf(sql: SqlDb, probe: readonly string[], narrow: 0 | 1): Promise<{ n: number; nEntries: number; nQa: number; df: Map<string, number> }> {
  if (!probe.length) return { n: 0, nEntries: 0, nQa: 0, df: new Map() };
  const binds = [narrow, ...Array.from({ length: DF_SLOTS }, (_, i) => i < probe.length ? ftsMatch(probe[i]!) : '')];
  const [eRow, qRow] = await Promise.all([sql.prepare(DF_ENTRY_SQL).bind(...binds).first<DfRow>(), sql.prepare(DF_QA_SQL).bind(...binds).first<DfRow>()]);
  const nEntries = Number(eRow?.n ?? 0), nQa = Number(qRow?.n ?? 0);
  const df = new Map(probe.map((t, i) => [t, satDf(Number(eRow?.[`d${i}`] ?? 0), nEntries) + satDf(Number(qRow?.[`d${i}`] ?? 0), nQa)]));
  return { n: Math.max(1, nEntries + nQa), nEntries, nQa, df };
}

async function rankTable<T extends { id: string; rank?: number }>(
  ctx: RankCtx, tableN: number, shortLimit: number,
  runFts: (match: string) => Promise<T[]>, loadShort: () => Promise<T[]>, fields: (row: T) => [string, string],
): Promise<T[]> {
  const { runs, ftsRuns, shortRuns, halvesRuns, n, dfMap, selectedOr, mode } = ctx;
  const strictOk = ftsRuns.length > 0 && ftsRuns.every(r => [...r.raw].length <= 32 && (dfMap.get(r.raw) ?? 0) > 0);
  let ftsRows: T[] = strictOk ? await runFts(ftsQuery(ftsRuns.map(r => r.raw), 'AND')) : [];
  if (!ftsRows.length && selectedOr.length) ftsRows = await runFts(ftsQuery(selectedOr, 'OR'));
  const normOf = (row: T): [string, string] => { const [h, b] = fields(row); const head = h.toLowerCase().normalize('NFKC'); return [head, `${head}\n${b.toLowerCase().normalize('NFKC')}`]; };
  const ftsNorm = ftsRows.map(row => ({ row, norm: normOf(row) }));
  const ftsCoversShorts = shortRuns.length > 0 && ftsNorm.some(({ norm: [, txt] }) => shortRuns.every(sr => matchRunExact(txt, sr)));
  const needShort = (shortRuns.length > 0 && (!ftsRows.length || !ftsCoversShorts)) || (halvesRuns.length > 0 && !ftsRows.length);
  const shortPool = needShort ? (await loadShort()).map(row => ({ row, norm: normOf(row) })) : [];

  const sample = shortPool.length ? shortPool : ftsNorm;
  const estDf = (k: number) => k <= 1 || shortPool.length < shortLimit || tableN <= shortPool.length ? k : Math.min(tableN, Math.round(k * (tableN / shortPool.length)));
  const shortDf = new Map(shortRuns.map(sr => [sr.raw, estDf(sample.filter(({ norm: [, txt] }) => matchRunExact(txt, sr)).length)]));
  const halvesDf = new Map(halvesRuns.map(hr => [hr.raw, estDf(sample.filter(({ norm: [, txt] }) => halvesMatchNear(txt, hr.halves!)).length)]));

  const byId = new Map(ftsNorm.map(item => [item.row.id, { ...item, fromFts: true }]));
  for (const item of shortPool) {
    if (!byId.has(item.row.id) && (shortRuns.some(sr => matchRunExact(item.norm[1], sr)) || halvesRuns.some(hr => halvesMatchNear(item.norm[1], hr.halves!)))) {
      byId.set(item.row.id, { ...item, fromFts: false });
    }
  }
  const candidates = [...byId.values()];
  if (!candidates.length) return [];

  const selectedSet = new Set(selectedOr), hasLexical = runs.some(r => r.kind !== 'oov' && !r.numeric);
  const hasLexFts = ftsRuns.some(r => !r.numeric), hasAsciiShort = shortRuns.some(r => r.ascii);
  const effN = Math.max(1, n, sample.length), idf0 = OOV_IDF_SCALE * robertsonIdf(0, effN);
  const runWeights = runs.map(r => {
    if (r.kind === 'oov') return { run: r, w: (r.weight ?? 2) * idf0 };
    if (r.kind === 'short') {
      const sDf = shortDf.get(r.raw) ?? 0;
      const sec = hasLexFts || (!r.ascii && hasAsciiShort);
      return { run: r, w: sec ? 0.52 * robertsonIdf(sDf, effN) : (sDf > 0 ? robertsonIdf(sDf, effN) : idf0) };
    }
    const wDf = dfMap.get(r.raw) ?? 0;
    const longProfile = r.trigrams && r.trigrams.length > 4 ? analyzeLongCjk(r, dfMap, effN) : undefined;
    const activeTris = r.trigrams && !longProfile ? r.trigrams.filter(t => (dfMap.get(t) ?? 0) > 0) : [];
    const sel = activeTris.filter(t => selectedSet.has(t)), use = sel.length ? sel : activeTris;
    const hDf = r.halves ? halvesDf.get(r.raw) ?? 0 : 0;
    const base = wDf > 0 ? robertsonIdf(wDf, effN)
      : longProfile ? (longProfile.inVocabCount > 0 ? Math.min(longProfile.inVocab / longProfile.inVocabCount + idf0, longProfile.total / longProfile.inVocabCount) : idf0)
      : use.length ? use.reduce((s, t) => s + robertsonIdf(dfMap.get(t)!, effN), 0) / use.length
      : hDf > 0 ? robertsonIdf(hDf, effN)
      : idf0;
    return { run: r, w: base * (r.numeric && hasLexical ? 0.25 : 1.0), longProfile };
  });
  const totalW = runWeights.reduce((s, x) => s + x.w, 0);

  const scored = candidates.map(({ row, norm: [head, txt], fromFts }) => {
    let matchedW = 0, titleBonus = 0;
    for (const { run: r, w, longProfile } of runWeights) {
      let cov = 0;
      if (r.kind === 'short' || (r.kind === 'fts' && matchRunExact(txt, r))) {
        if (matchRunExact(txt, r)) { cov = 1; if (matchRunExact(head, r)) titleBonus += 0.08 * w; }
      } else if (r.trigrams?.length) {
        cov = longProfile ? scoreLongCjkRun(txt, longProfile, dfMap) : matchCompactCompound(txt, r.raw);
        if (cov > 0 && r.trigrams.some(t => head.includes(t))) titleBonus += 0.05 * w;
      } else if (r.halves && halvesMatchNear(txt, r.halves)) {
        cov = 1;
        if (halvesMatchNear(head, r.halves)) titleBonus += 0.08 * w;
      }
      matchedW += cov * w;
    }
    return { row, fromFts, runCov: totalW > 0 ? matchedW / totalW : 0, titleBonus: totalW > 0 ? titleBonus / totalW : 0, bm25: fromFts ? Math.max(0, -Number(row.rank ?? 0)) : 0 };
  });

  const { minCov, minRel } = MODE_GATE[mode];
  const passing = scored.filter(s => s.runCov >= minCov);
  if (!passing.length) return [];
  const bestCov = Math.max(...passing.map(s => s.runCov));
  // Compute bestBm25 only over top-coverage qualifying FTS rows so rejected or low-coverage TF-spam never evicts comprehensive matches.
  const bestBm25 = Math.max(0, ...passing.filter(s => s.fromFts && s.runCov >= bestCov * 0.75).map(s => s.bm25));
  const ranked = passing.map(s => {
    const relBm25 = s.fromFts ? (bestBm25 > 0 ? Math.min(1, s.bm25 / bestBm25) : 1) : 1;
    return { ...s, relBm25, score: s.runCov + s.titleBonus + (s.fromFts ? 0.02 * relBm25 : 0) };
  });
  const bestScore = Math.max(...ranked.map(s => s.score));
  return ranked
    .filter(s => s.score >= bestScore * minRel && (!s.fromFts || s.relBm25 >= minRel))
    .sort((a, b) => b.score - a.score)
    .slice(0, HIT_LIMIT)
    .map(s => s.row);
}

/** `featured` is the visitor scope: published featured entries and visitor-visible Q&A. Accounts pass `all`. */
export async function searchCorpus(sql: SqlDb, query: string, scope: EdgeScope, opts?: { mode?: SearchMode }): Promise<EdgeHits> {
  if (!query.trim() || isSocialTurn(query)) return { entries: [], qa: [] };
  const runs = tokenizeQuery(query), ftsRuns = runs.filter(r => r.kind === 'fts'), shortRuns = runs.filter(r => r.kind === 'short');
  if (!ftsRuns.length && !shortRuns.length) return { entries: [], qa: [] };
  const probe: string[] = [];
  const addProbe = (t: string) => { if (probe.length < DF_SLOTS && !probe.includes(t)) probe.push(t); };
  for (const r of ftsRuns) if ([...r.raw].length <= 32) addProbe(r.raw);
  const longRuns = ftsRuns.filter(r => r.trigrams?.length);
  for (let i = 0; i < longRuns.length && probe.length < DF_SLOTS; i++) {
    for (const t of sampleTrigrams(longRuns[i]!.trigrams!, Math.max(1, Math.floor((DF_SLOTS - probe.length) / (longRuns.length - i))))) addProbe(t);
  }
  if (!probe.length && !shortRuns.length) return { entries: [], qa: [] };
  const narrow: 0 | 1 = scope === 'featured' ? 1 : 0;
  const [dfRes, preShort] = probe.length
    ? [await queryCorpusDf(sql, probe, narrow), undefined]
    : [{ n: 0, nEntries: 0, nQa: 0, df: new Map<string, number>() }, await Promise.all([sql.prepare(SHORT_ENTRY_SQL).bind(narrow).all<EntryRow>(), sql.prepare(SHORT_QA_SQL).bind(narrow).all<QaRow>()])];
  const { nEntries, nQa, df } = dfRes;
  const n = probe.length ? dfRes.n : Math.max(1, preShort![0].length + preShort![1].length);
  const selectedOr = [...df.entries()].filter(([, d]) => d > 0).sort((a, b) => a[1] - b[1]).slice(0, OR_TERM_LIMIT).map(([t]) => t);
  const ctx: RankCtx = { runs, ftsRuns, shortRuns, halvesRuns: ftsRuns.filter(r => r.halves), n, dfMap: df, selectedOr, mode: opts?.mode ?? 'tool' };
  const [entries, qa] = await Promise.all([
    rankTable<EntryRow>(ctx, nEntries, SHORT_ENTRY_CANDIDATES, m => sql.prepare(ENTRY_SQL).bind(m, narrow).all<EntryRow>(), () => preShort ? Promise.resolve(preShort[0]) : sql.prepare(SHORT_ENTRY_SQL).bind(narrow).all<EntryRow>(), e => [e.title, `${e.conclusion}\n${e.points}`]),
    rankTable<QaRow>(ctx, nQa, SHORT_QA_CANDIDATES, m => sql.prepare(QA_SQL).bind(m, narrow).all<QaRow>(), () => preShort ? Promise.resolve(preShort[1]) : sql.prepare(SHORT_QA_SQL).bind(narrow).all<QaRow>(), q => [q.question, q.answer]),
  ]);
  const open = await openQaPathsOrNone(sql, qa.map(q => q.id));
  return {
    entries: entries.map(e => ({ id: e.id, title: e.title, conclusion: e.conclusion, points: pointsOf(e.points), asOf: e.as_of, mayExpire: e.may_expire === 1, url: entryUrl(e.id) })),
    qa: qa.map(q => qaHit(q, open)),
  };
}

// #1194: newest public Q&A in a date window. Same rows and visitor scope as the search above; ORDER BY rides public_qa_asked.
const RECENT_SQL = `SELECT id, question, answer, asked_on FROM public_qa
  WHERE asked_on >= ? AND (? = 0 OR visitor = 1)
  ORDER BY asked_on DESC, id LIMIT ${RECENT_ROW_LIMIT}`;

// #1235 / #1775 4A: the /qa page is served from the projection (public_turns, public_messages, dashboard_messages.qa_code),
// not from public_qa. Privacy invariant: read ONLY d.id and d.qa_code from dashboard_messages; text/t/speaker always come
// from public_messages.
// The two are synced separately, so a public_qa row can name a Q&A the page no longer finds (404). A link is only
// given for a row the page itself would open, with the page's own short code.
// #1574: the slug is the pseudonymized question, which needs the nickname tables; reading them here would scan them on
// every search (test/web-agent-query-plans.ts). The corpus writers already store that path in public_qa.url
// (qaSitePath / qaPublicUrl), so it is used when it names this code; otherwise the bare /qa/<code>, which 301s.
// Never qaCanonicalPath on q.text: that is the raw question.
const OPEN_SLOTS = 50;
const OPEN_SQL = `SELECT d.id AS id, d.qa_code AS code, q.text AS title, q.t AS q_t, q.speaker AS q_speaker,
    a.id AS a_id, a.t AS a_t, a.speaker AS a_speaker, a.text AS a_text, p.url AS stored
  FROM dashboard_messages d
  JOIN public_turns t ON t.question_id = d.id
  JOIN public_messages q ON q.id = t.question_id AND q.role = 'user'
  JOIN public_messages a ON a.id = t.answer_id AND a.role = 'bot'
  LEFT JOIN public_qa p ON p.id = d.id
  WHERE d.id IN (${Array.from({ length: OPEN_SLOTS }, () => '?').join(',')}) AND d.qa_code IS NOT NULL`;
const PUBLIC_ENABLED_SQL = "SELECT value FROM kv_state WHERE namespace = 'projection' AND key = 'public_enabled'";

/**
 * The `/qa/<code>-<slug>` path (or bare `/qa/<code>`, see openPath) of each id the Q&A page can open. Ids it cannot open are absent. Both
 * messages must pass the page's own `validMessage` (speaker, time, publicRisk), the same function, not a copy.
 */
export async function openQaPaths(sql: SqlDb, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  if ((await sql.prepare(PUBLIC_ENABLED_SQL).first<{ value: string }>())?.value === '0') return out;
  for (let i = 0; i < ids.length; i += OPEN_SLOTS) {
    const chunk = ids.slice(i, i + OPEN_SLOTS);
    const slots = [...chunk, ...Array(OPEN_SLOTS - chunk.length).fill('')];
    const rows = await sql.prepare(OPEN_SQL).bind(...slots).all<{ id: string; code: string; title: string; q_t: string; q_speaker: string; a_id: string; a_t: string; a_speaker: string; a_text: string; stored: string | null }>();
    for (const r of rows) {
      const question = validMessage({ id: r.id, t: r.q_t, role: 'user', speaker: r.q_speaker, text: r.title });
      const answer = validMessage({ id: r.a_id, t: r.a_t, role: 'bot', speaker: r.a_speaker, text: r.a_text });
      if (!question || !answer) continue;
      const path = openPath(r.code, r.stored);
      if (path) out.set(r.id, path);
    }
  }
  return out;
}

/** public_qa.url when it is the canonical path of this code, else the bare code path. Undefined for a code the page cannot parse. */
function openPath(code: string, stored: string | null): string | undefined {
  if (!/^[a-f0-9]{8,23}$/.test(code)) return undefined;
  if (stored && QA_CANONICAL_PATH.test(stored) && parseQaPermalink(stored)?.code === code && stored.startsWith(`/qa/${code}-`)) return stored;
  return `/qa/${code}`;
}

/** The hit already exists without the new short link, so a failed lookup must not drop it: it keeps the stored url. */
async function openQaPathsOrNone(sql: SqlDb, ids: readonly string[]): Promise<Map<string, string>> {
  try { return await openQaPaths(sql, ids); } catch { return new Map(); }
}

/** Public Q&A asked on or after `since` (`YYYY-MM-DD`), newest first, that the Q&A page opens. Only those carry a link. */
export async function recentCorpus(sql: SqlDb, since: string, scope: EdgeScope): Promise<RecentQa[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return [];
  const rows = await sql.prepare(RECENT_SQL).bind(since, scope === 'featured' ? 1 : 0).all<{ id: string; question: string; answer: string; asked_on: string }>();
  const open = await openQaPaths(sql, rows.map(q => q.id));
  // #1642 / #1655: context-free follow-ups stay in public_qa; the recent list does not recommend them.
  return rows.flatMap(q => open.has(q.id) && !lowInfoField(q.question, q.answer).lowInfo ? [{ id: q.id, question: q.question, answer: q.answer, date: q.asked_on, url: open.get(q.id)! }] : []);
}

// #731: the reader's search results by primary key. Always five placeholders, so the statement text is fixed.
const SLOTS = Array.from({ length: MAX_SEARCH_SOURCES }, () => '?').join(',');
const ENTRY_BY_ID_SQL = `SELECT id, title, conclusion, points, as_of, may_expire FROM entries
  WHERE id IN (${SLOTS}) AND status = 'published' AND (? = 0 OR featured = 1)`;
const QA_BY_ID_SQL = `SELECT id, question, answer, asked_on, url FROM public_qa
  WHERE id IN (${SLOTS}) AND (? = 0 OR visitor = 1)`;
const slots = (ids: string[]) => [...ids, ...Array(MAX_SEARCH_SOURCES - ids.length).fill('')].slice(0, MAX_SEARCH_SOURCES);

/** Search results the reader saw, in the order given, limited to this scope. Unknown or hidden ids are dropped. */
export async function contextCorpus(sql: SqlDb, refs: readonly SearchSourceRef[], scope: EdgeScope): Promise<EdgeHits> {
  const narrow = scope === 'featured' ? 1 : 0;
  const entryIds = refs.flatMap(r => r.kind === 'entry' && ID.test(r.id) ? [r.id] : []).slice(0, MAX_SEARCH_SOURCES);
  const qaIds = refs.flatMap(r => r.kind === 'qa' && ID.test(r.id) ? [r.id] : []).slice(0, MAX_SEARCH_SOURCES);
  const entries = entryIds.length ? await sql.prepare(ENTRY_BY_ID_SQL).bind(...slots(entryIds), narrow).all<{ id: string; title: string; conclusion: string; points: string; as_of: string; may_expire: number }>() : [];
  const qa = qaIds.length ? await sql.prepare(QA_BY_ID_SQL).bind(...slots(qaIds), narrow).all<{ id: string; question: string; answer: string; asked_on: string; url: string | null }>() : [];
  const open = await openQaPathsOrNone(sql, qa.map(q => q.id));
  const order = <T extends { id: string }>(ids: string[], rows: T[]) => ids.flatMap(id => rows.filter(r => r.id === id));
  return {
    entries: order(entryIds, entries).map(e => ({ id: e.id, title: e.title, conclusion: e.conclusion, points: pointsOf(e.points), asOf: e.as_of, mayExpire: e.may_expire === 1, url: entryUrl(e.id) })),
    qa: order(qaIds, qa).map(q => qaHit(q, open)),
  };
}

export function visibleHits(query: string, hits: EdgeHits): EdgeHits {
  const ids = new Set(groundedSources(query, hits).map(s => s.citeId));
  return {
    entries: hits.entries.filter(e => ids.has(citeIdFor('entry', e.id))),
    qa: hits.qa.filter(c => ids.has(citeIdFor('qa', c.id))),
  };
}

const LABEL_MAX = 80;
export function sourceMarkdown(title: string, url: string): string {
  const flat = title.replace(/[\r\n\t]+/g, ' ').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim();
  const chars = [...(flat || '来源')];
  const label = chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX).join('')}…` : chars.join('');
  return `[${label}](${url})`;
}

/** Keep in step with tools.ts `sourceLine`. The Worker bundle does not import that module. */
export function sourceAppendix(text: string, sources: readonly { title: string; url: string; subtitle?: string }[]): string {
  if (!text) return text;
  const missing = sources.filter(s => s.url && !text.includes(sourceMarkdown(s.title, s.url)));
  if (!missing.length) return text;
  const line = (source: { title: string; url: string; subtitle?: string }) => {
    const link = sourceMarkdown(source.title, source.url);
    const note = source.subtitle?.replace(/[\r\n]+/g, ' ').trim();
    return note ? `${link}\n${note}` : link;
  };
  return `${text}\n\n来源：\n${missing.map(line).join('\n')}`;
}

export interface PreparedRetrieval { block: string; sources: GroundedSource[]; career?: boolean }

/** Career questions (#1195) also look up their topic words, so a long question that matches nothing as a whole still finds the interview posts. */
async function careerSources(sql: SqlDb, query: string, scope: EdgeScope): Promise<GroundedSource[]> {
  const out: GroundedSource[] = [];
  for (const term of careerSearchTerms(query, 3).slice(0, CAREER_TERM_LIMIT)) {
    try {
      for (const s of searchContextSources(await searchCorpus(sql, term, scope))) if (!out.some(o => o.citeId === s.citeId)) out.push(s);
    } catch { /* one failed lookup must not drop the others */ }
    if (out.length >= CAREER_SOURCE_LIMIT) break;
  }
  return out.slice(0, CAREER_SOURCE_LIMIT);
}
const CAREER_TERM_LIMIT = 4;
const CAREER_SOURCE_LIMIT = 5;

/** One Turn-0 pre-search using the strict `fast` gate. Greetings produce no block. The tool calls {@link searchCorpus} in `tool` mode.
 * `fromSearch` (#731) are the reader's search results: first, and not cut by relevance. */
export async function prepareRetrieval(sql: SqlDb, query: string, scope: EdgeScope, fromSearch?: readonly SearchSourceRef[]): Promise<PreparedRetrieval> {
  let given: GroundedSource[] = [];
  if (fromSearch?.length) {
    try { given = searchContextSources(await contextCorpus(sql, fromSearch, scope)); } catch { given = []; }
  }
  let own: GroundedSource[] = [];
  if (!isSocialTurn(query)) {
    try { own = searchContextSources(await searchCorpus(sql, query, scope, { mode: 'fast' })); } catch { own = []; }
  }
  const career = isCareerQuestion(query);
  const sources = mergeSources(given, career ? mergeSources(own, await careerSources(sql, query, scope)) : own);
  return { block: groundingPrompt(sources, career), sources, ...(career ? { career } : {}) };
}

/** Tool text. The same shape as the origin's public-search tool, without importing that module (it reads the local snapshot). */
export function formatHits(hits: EdgeHits): string {
  return [
    ...hits.entries.map(e => `【条目 DATA】${e.title}\n结论：${e.conclusion}\n${e.points.map(p => `- ${p}`).join('\n')}\n信息截至 ${e.asOf}${e.mayExpire ? '（可能过期）' : ''}${e.url ? `\n链接：${sitePathOf(e.url)}` : ''}`),
    ...hits.qa.map(c => `【公开问答 DATA ${c.date}】\n问：${c.question}\n答：${c.answer}${c.url ? `\n链接：${sitePathOf(c.url)}` : ''}`),
  ].join('\n\n---\n\n');
}

export const SEARCH_SQL = { recent: RECENT_SQL, open: OPEN_SQL, entries: ENTRY_SQL, qa: QA_SQL, dfEntries: DF_ENTRY_SQL, dfQa: DF_QA_SQL, shortEntries: SHORT_ENTRY_SQL, shortQa: SHORT_QA_SQL, entriesById: ENTRY_BY_ID_SQL, qaById: QA_BY_ID_SQL };
