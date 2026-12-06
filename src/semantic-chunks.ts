export class SemanticChunkError extends Error {
  constructor(readonly code: 'indivisible_link' | 'node_boundary') {
    super(code === 'indivisible_link' ? 'indivisible link exceeds node limit' : 'no safe node boundary');
  }
}

/** Hard safety cap for a single indivisible link placed in its own forward node (#40). */
const MAX_OVERSIZED_LINK = 1800;

/** Lossless UTF-16 bounded semantic nodes. No network or normalization. */
export function semanticChunks(text: string, limit = 450, maxLinkLimit = Math.max(limit, MAX_OVERSIZED_LINK)): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new Error('invalid node limit');
  if (!text) return [];
  const protectedRanges: Array<[number, number]> = [];
  // Balanced inline Markdown destinations, including escaped parentheses and titles.
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '[' || (start > 0 && text[start - 1] === '\\')) continue;
    let end = start + 1, brackets = 1;
    for (; end < text.length && brackets; end++) {
      if (text[end] === '\\') { end++; continue; }
      if (text[end] === '[') brackets++;
      if (text[end] === ']') brackets--;
    }
    if (brackets || text[end] !== '(') continue;
    let depth = 1; end++;
    for (; end < text.length && depth; end++) {
      if (text[end] === '\\') { end++; continue; }
      if (text[end] === '(') depth++;
      if (text[end] === ')') depth--;
    }
    if (!depth) {
      protectedRanges.push([start > 0 && text[start - 1] === '!' ? start - 1 : start, end]);
      start = end - 1;
    }
  }
  // Conservatively retain punctuation in bare URLs: query strings and parentheses
  // are legal URL characters. Whitespace / angle brackets delimit autolinks.
  for (const match of text.matchAll(/(?:https?:\/\/|www\.)[^\s<>]+/gi)) {
    if (!protectedRanges.some(([a, b]) => match.index! >= a && match.index! < b))
      protectedRanges.push([match.index!, match.index! + match[0].length]);
  }
  protectedRanges.sort((a, b) => a[0] - b[0]);
  if (protectedRanges.some(([a, b]) => b - a > maxLinkLimit)) throw new SemanticChunkError('indivisible_link');
  const safe = (p: number) => !(p > 0 && /[\uD800-\uDBFF]/.test(text[p - 1]!) && /[\uDC00-\uDFFF]/.test(text[p] ?? '')) &&
    !(text[p - 1] === '\r' && text[p] === '\n') && !protectedRanges.some(([a, b]) => a < p && p < b);
  const boundaries = new Map<number, number>();
  const add = (p: number, score: number) => { if (safe(p)) boundaries.set(p, Math.max(score, boundaries.get(p) ?? 0)); };
  for (const [a, b] of protectedRanges) if (b - a > limit) { add(a, 1); add(b, 1); }
  const lines = [...text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)].filter(m => m[0]);
  const heading = (s: string) => /^(?:#{1,6}\s+|[一二三四五六七八九十百]+[、．.]|第[一二三四五六七八九十百\d]+[章节部分]|(?:总结|小结|结语|前言)[：:]|[【\[]?\d{1,2}:\d{2}(?::\d{2})?(?:[】\]]|\s))/.test(s.trim());
  const item = (s: string) => /^\s*(?:[-+*•]\s+|\d+[.)、]\s*)/.test(s);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, start = line.index!, end = start + line[0].length;
    add(end, 2);
    if (!line[0].trim()) add(end, 4);
    if (heading(line[0])) add(start, 5);
    if (item(line[0])) add(start, 3);
  }
  const lineBoundaries = new Map(boundaries);
  // Keep a list together when it fits, otherwise retain complete items (including
  // indented continuation lines) wherever possible.
  for (let i = 0; i < lines.length; i++) {
    if (!item(lines[i]![0])) continue;
    const start = lines[i]!.index!; let j = i + 1;
    while (j < lines.length && (item(lines[j]![0]) || /^\s+\S/.test(lines[j]![0]))) j++;
    const end = lines[j - 1]!.index! + lines[j - 1]![0].length;
    add(start, 4); add(end, 4);
    for (let k = i; k < j; k++) if (item(lines[k]![0])) {
      let next = k + 1;
      while (next < j && !item(lines[next]![0])) next++;
      const a = lines[k]!.index!, b = next < j ? lines[next]!.index! : end;
      if (b - a <= limit) for (const p of boundaries.keys()) if (a < p && p < b) boundaries.delete(p);
    }
    if (end - start <= limit) for (const p of boundaries.keys()) if (start < p && p < end) boundaries.delete(p);
    i = j - 1;
  }
  // Bind headings (and intervening blank lines) to their first body line. When
  // that body is huge, prefer sentence/word fallback inside it. These bindings
  // are layout preferences, never a reason to reject otherwise splittable text.
  const titleRanges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) if (heading(lines[i]![0])) {
    let j = i + 1;
    while (j < lines.length && (!lines[j]![0].trim() || heading(lines[j]![0]))) j++;
    if (j < lines.length) {
      const a = lines[i]!.index!, body = lines[j]!.index!;
      titleRanges.push([a, body]);
      for (const p of boundaries.keys()) if (a < p && p <= body) boundaries.delete(p);
    }
  }
  const sentence: number[] = [], whitespace: number[] = [];
  for (const m of text.matchAll(/[。！？!?；;](?:[”’」』"']*)|\.(?=\s|$)/g)) if (safe(m.index! + m[0].length)) sentence.push(m.index! + m[0].length);
  for (const m of text.matchAll(/\s+/g)) if (safe(m.index! + m[0].length)) whitespace.push(m.index! + m[0].length);
  const allowed = (p: number) => !titleRanges.some(([a, b]) => a < p && p <= b);
  const out: string[] = []; let start = 0;
  while (start < text.length) {
    const oversized = protectedRanges.find(([a, b]) => a === start && b - a > limit);
    if (oversized) {
      out.push(text.slice(start, oversized[1]));
      start = oversized[1];
      continue;
    }
    const max = Math.min(start + limit, text.length);
    let end = 0, best = 0;
    if (max === text.length) end = max;
    else {
      for (const [p, score] of boundaries) if (p > start && p <= max && allowed(p) && (score > best || score === best && p > end)) { end = p; best = score; }
      if (!end) for (const candidates of [sentence, whitespace]) {
        for (const p of candidates) if (p > start && p <= max && allowed(p)) end = p;
        if (end) break;
      }
      if (!end) { end = max; while (end > start && (!safe(end) || !allowed(end))) end--; }
    }
    if (end <= start) {
      // A consecutive heading group can itself exceed the node budget. Relax
      // only layout preferences: line/sentence boundaries first, then whitespace
      // and finally a safe code-point boundary. Links and CRLF remain atomic.
      best = 0; end = 0;
      for (const [p, score] of lineBoundaries) if (p > start && p <= max && (score > best || score === best && p > end)) { end = p; best = score; }
      if (!end) for (const candidates of [sentence, whitespace]) {
        for (const p of candidates) if (p > start && p <= max) end = p;
        if (end) break;
      }
      if (!end) { end = max; while (end > start && !safe(end)) end--; }
    }
    if (end <= start) throw new SemanticChunkError('node_boundary');
    out.push(text.slice(start, end)); start = end;
  }
  return out;
}
