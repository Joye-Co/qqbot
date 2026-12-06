// #1156: the pending rules have a cap; the maintainer's worksheet script reads D1 (or an exported file) and prints DELETEs. Synthetic text only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_PENDING_RULES } from "../../src/corrections-text.js";
import { SELECT_PENDING, WorksheetRefused, deleteStatements, inPersona, likelyDuplicates, outputDir, parseArgs, parseRows, readPendingRows, similarity, worksheet, type PendingRow } from "../../scripts/corrections-worksheet.js";

const id = (n: number) => n.toString(16).padStart(32, "0");
const rows: PendingRow[] = [
  { id: id(1), t: "2026-09-11T00:00:00.000Z", text: "回答 SOA 问题时先调用 soa_registration。", kind: "rule" },
  { id: id(2), t: "2026-09-12T00:00:00.000Z", text: "回答SOA问题时，先调用soa_registration！", kind: "rule" },
  { id: id(3), t: "2026-09-13T00:00:00.000Z", text: "群友问天气时直接说不知道。", kind: "rule" },
  { id: id(4), t: "2026-09-14T00:00:00.000Z", text: "决赛在 11 月 8 日。", kind: "fact" },
  { id: id(5), t: "2026-09-15T00:00:00.000Z", text: "绝对不用 Markdown 语法", kind: "rule" },
];

test("#1156 worksheet: pending rules, likely duplicates, rules already in the persona, and the persona sections", () => {
  assert.equal(similarity(rows[0]!.text, rows[1]!.text), 1, "punctuation and spacing do not hide a copy");
  assert.ok(similarity(rows[0]!.text, rows[2]!.text) < 0.6);
  assert.deepEqual(likelyDuplicates(rows).map(d => [d.a.id, d.b.id]), [[id(1), id(2)]]);
  assert.deepEqual(inPersona(rows[4]!.text), ["rules.5"]);
  const sheet = worksheet(rows, "rows.json", new Date("2026-10-24T00:00:00.000Z"));
  assert.match(sheet, new RegExp(`待整理的行为规则 4 条（上限 ${MAX_PENDING_RULES}`));
  assert.match(sheet, /另有 1 条 kind=fact 的行/);
  assert.match(sheet, /- 1 和 2：1\.00/);
  assert.match(sheet, /人设里已经有同样的话：`rules\.5`/);
  for (const section of ["`identity`", "`tools.see_image`（云上只在有 see_image 时）", "`tools.forward_to_agent`", "（云上不用）", "`rules.10`"]) assert.ok(sheet.includes(section), section);
  assert.match(sheet, /#1153/);
});

test("#1156 deletes: only the manifest's known ids, printed as one DELETE each; bad ids and typos are refused", () => {
  assert.deepEqual(deleteStatements({ promoted: [id(1), id(2), id(1)] }, rows), [
    `DELETE FROM group_corrections WHERE id = '${id(1)}';`,
    `DELETE FROM group_corrections WHERE id = '${id(2)}';`,
  ]);
  assert.throws(() => deleteStatements({ promoted: ["1'; DROP TABLE x; --"] }), WorksheetRefused);
  assert.throws(() => deleteStatements({ promoted: [id(99)] }, rows), /不在读到的行里/);
  assert.throws(() => deleteStatements({ promoted: [] }), WorksheetRefused);
});

test("#1156 worksheet script: args, input formats, local SQLite read, a new output directory outside the repository, a read-only query", () => {
  assert.equal(parseArgs(["worksheet", "--production"]).production, true);
  assert.equal(parseArgs(["worksheet", "--env", "production"]).production, true);
  assert.equal(parseArgs(["worksheet", "--env", "staging", "--db", "/tmp/sample.sqlite"]).db, path.resolve("/tmp/sample.sqlite"));
  assert.throws(() => parseArgs(["worksheet", "--env", "dev"]), WorksheetRefused);
  assert.throws(() => parseArgs(["deletes"]), /--manifest/);
  assert.throws(() => parseArgs(["apply"]), WorksheetRefused);
  assert.deepEqual(parseRows([{ results: [{ id: id(1), t: "t", text: "x" }] }]), [{ id: id(1), t: "t", text: "x", kind: "rule" }], "wrapped results output; no kind is a rule");
  assert.throws(() => outputDir(path.join(process.cwd(), "tmp-worksheet")), /仓库外面/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corrections-worksheet-"));
  try {
    assert.throws(() => outputDir(dir), /已经存在/);
    assert.ok(outputDir(path.join(dir, "new")).endsWith("new"));
    const dbPath = path.join(dir, "qqbot.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE group_corrections (id TEXT PRIMARY KEY, t TEXT NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'rule')");
    db.prepare("INSERT INTO group_corrections (id, t, text, kind) VALUES (?, ?, ?, ?)").run(id(1), "2026-09-11T00:00:00.000Z", "测试规则", "rule");
    db.prepare("INSERT INTO group_corrections (id, t, text, kind) VALUES (?, ?, ?, ?)").run(id(2), "2026-09-12T00:00:00.000Z", "测试事实", "fact");
    db.close();
    assert.deepEqual(readPendingRows(dbPath), [
      { id: id(1), t: "2026-09-11T00:00:00.000Z", text: "测试规则", kind: "rule" },
      { id: id(2), t: "2026-09-12T00:00:00.000Z", text: "测试事实", kind: "fact" },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.match(SELECT_PENDING, /^SELECT /);
  assert.doesNotMatch(SELECT_PENDING, /\b(?:insert|update|delete|drop)\b/i);
});
