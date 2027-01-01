import type { BackfillEntry, DiscussionCluster, FetchedDoc, FetchedLink } from './types.js';

const ASCII_WORD_RE = /[a-z0-9][a-z0-9_.-]{1,31}/g;
const CJK_RUN_RE = /[\p{Script=Han}]{2,}/gu;

/** Deterministic lexical tokenization (ASCII words + CJK bigrams) with zero external dependencies. */
export function tokenizeForSearch(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  for (const m of lower.matchAll(ASCII_WORD_RE)) tokens.push(m[0]);
  for (const m of lower.matchAll(CJK_RUN_RE)) {
    const chars = [...m[0]];
    for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i]! + chars[i + 1]!);
  }
  return tokens;
}

function entrySearchText(entry: BackfillEntry): string {
  return [entry.title, entry.conclusion, ...entry.points].join('\n');
}

/**
 * Retrieve the Top-K most relevant existing entries for a batch of clusters so incremental deduplication
 * scales to hundreds of entries without stuffing the full catalog into every prompt.
 */
export function retrieveRelevantEntries(
  entries: readonly BackfillEntry[],
  clusters: readonly DiscussionCluster[],
  docs: Record<string, FetchedDoc>,
  links: Record<string, FetchedLink>,
  topK = 12,
): BackfillEntry[] {
  if (!entries.length || topK <= 0) return [];
  if (entries.length <= topK) return [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

  const queryDocTokens = new Set(clusters.flatMap((c) => c.docTokens));
  const queryUrls = new Set(clusters.flatMap((c) => c.linkUrls));
  const queryTextParts: string[] = [];
  for (const c of clusters) {
    for (const m of c.messages) queryTextParts.push(m.text);
    for (const t of c.docTokens) {
      const doc = docs[t];
      if (doc?.status === 'ok') queryTextParts.push(doc.title ?? '', (doc.content ?? '').slice(0, 600));
    }
    for (const u of c.linkUrls) {
      const link = links[u];
      if (link?.status === 'ok') queryTextParts.push(link.title ?? '', (link.excerpt ?? '').slice(0, 400));
    }
  }
  const queryTerms = new Set(tokenizeForSearch(queryTextParts.join('\n')));

  // Build document frequency table over existing entries.
  const entryTerms = entries.map((e) => new Set(tokenizeForSearch(entrySearchText(e))));
  const df = new Map<string, number>();
  for (const terms of entryTerms) {
    for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const N = entries.length;

  const scored = entries.map((entry, idx) => {
    let score = 0;
    // Direct resource overlap strongly indicates the same topic/document being discussed again.
    for (const token of entry.sourceDocTokens) if (queryDocTokens.has(token)) score += 12;
    for (const url of entry.sourceUrls) if (queryUrls.has(url)) score += 10;

    const terms = entryTerms[idx]!;
    for (const term of queryTerms) {
      if (!terms.has(term)) continue;
      const freq = df.get(term) ?? 1;
      score += Math.log(1 + (N - freq + 0.5) / (freq + 0.5));
    }
    return { entry, score };
  });

  scored.sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt) || a.entry.id.localeCompare(b.entry.id));
  return scored.slice(0, topK).map((s) => s.entry);
}
