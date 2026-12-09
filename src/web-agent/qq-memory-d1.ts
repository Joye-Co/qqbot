import { CONTEXT_BUDGET, recentWindow, storedTurnText } from '../conversation/memory-window.js';
import type { SqlDb } from '../db/sql.js';
import type { QqMemory } from './edge-chat.js';

/**
 * QQ private memory read and written straight from D1 by the Worker (#735 item 10).
 * The rows are `conversation_turns` under scope key `private:<qq>`.
 *
 * The edge keeps only rows that record a model answer with a confirmed delivery.
 * A failed read is an empty memory.
 */
const RETAINED = "outcome = 'answer' AND delivery IS NULL";
const scope = (qqId: number) => {
  if (!Number.isSafeInteger(qqId) || qqId <= 0) throw new Error('invalid qq id');
  return `private:${qqId}`;
};

async function epochOf(sql: SqlDb, key: string): Promise<number> {
  const row = await sql
    .prepare("SELECT CAST(value AS INTEGER) AS epoch FROM kv_state WHERE namespace = 'conversation_epochs' AND key = ?")
    .bind(key)
    .first<{ epoch: number }>();
  return Number(row?.epoch ?? 0);
}

export function d1QqMemory(sql: SqlDb, budget = CONTEXT_BUDGET): QqMemory {
  const readWindow = async (qqId: number): Promise<{ text: string; answers: string }> => {
    try {
      const key = scope(qqId), epoch = await epochOf(sql, key);
      const all = await sql.prepare(`SELECT count(*) AS n FROM conversation_turns WHERE scope = ? AND epoch = ? AND ${RETAINED}`).bind(key, epoch).first<{ n: number }>();
      const rows = await sql.prepare(`SELECT time, question, answer FROM conversation_turns WHERE scope = ? AND epoch = ? AND ${RETAINED} ORDER BY time DESC, id DESC LIMIT 200`)
        .bind(key, epoch).all<{ time: string; question: string; answer: string }>();
      const { text, selected, pieces } = recentWindow(rows, Number(all?.n ?? 0), budget);
      if (!selected.length) return { text, answers: '' };
      const answers = pieces.flatMap(p => p.parts.filter(part => part.role === 'assistant').map(part => part.text)).join('\n');
      return { text, answers };
    } catch { return { text: '', answers: '' }; }
  };
  return {
    async recent(qqId) {
      return (await readWindow(qqId)).text;
    },
    recentWithAnswers: readWindow,
    async latest(qqId) {
      try {
        const rows = await sql.prepare(`SELECT id, time, question, answer FROM conversation_turns WHERE scope = ? AND ${RETAINED} ORDER BY time DESC, id DESC LIMIT 200`)
          .bind(scope(qqId)).all<{ id: string; time: string; question: string; answer: string }>();
        return rows.map(r => ({ id: r.id, t: r.time, question: r.question, answer: r.answer }));
      } catch { return []; }
    },
    async add(qqId, turn) {
      try {
        if (!turn.id || !Number.isFinite(Date.parse(turn.time)) || !turn.question.trim() || !turn.answer.trim()) return;
        const key = scope(qqId), epoch = await epochOf(sql, key);
        await sql.prepare(`INSERT INTO conversation_turns (scope, id, time, question, answer, epoch, outcome) VALUES (?,?,?,?,?,?,'answer') ON CONFLICT(scope, id) DO NOTHING`)
          .bind(key, turn.id, new Date(turn.time).toISOString(), storedTurnText(turn.question), storedTurnText(turn.answer), epoch).run();
      } catch { /* the answer is already written for the asker; a failed save is not mentioned */ }
    },
  };
}
