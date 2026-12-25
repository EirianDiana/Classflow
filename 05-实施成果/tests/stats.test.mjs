import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../server/db.mjs";
import { computeStats, statsToCsv } from "../server/stats.mjs";

function seed() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO classrooms (id, title, code, status, created_at) VALUES ('c1','课堂','ABC234','open',1)").run();
  const ins = db.prepare(
    "INSERT INTO students (id, classroom_id, student_no, name, major, created_at) VALUES (?, 'c1', ?, ?, '信管', 1)"
  );
  ins.run("s1", "20260001", "甲");
  ins.run("s2", "20260002", "乙");
  ins.run("s3", "20260003", "丙");
  db.prepare(
    `INSERT INTO questions (id, classroom_id, stem, options_json, answer_key, explain, status, created_at)
     VALUES ('q1', 'c1', '2+2=?', ?, 'B', '', 'open', 1)`
  ).run(JSON.stringify([
    { key: "A", text: "3" },
    { key: "B", text: "4" },
    { key: "C", text: "5" },
  ]));
  return db;
}

test("A4 统计空状态：无作答返回 empty=true、正确率 null 而非报错", () => {
  const db = seed();
  const q = db.prepare("SELECT * FROM questions WHERE id = 'q1'").get();
  const st = computeStats(db, q);
  assert.equal(st.empty, true);
  assert.equal(st.total, 0);
  assert.equal(st.correctCount, 0);
  assert.equal(st.correctRate, null);
  assert.equal(st.unanswered, 3);
  assert.equal(st.options.length, 3);
  for (const o of st.options) {
    assert.equal(o.count, 0);
    assert.equal(o.percent, 0);
    assert.equal(o.isCorrect, o.key === "B");
  }
  const csv = statsToCsv(st);
  assert.ok(csv.startsWith("\uFEFF"), "CSV 应带 UTF-8 BOM");
  assert.match(csv, /暂无作答，以上为初始空状态统计/);
});

test("A4 统计增强：各选项人数占比、正确率与未作答人数", () => {
  const db = seed();
  const ins = db.prepare(
    "INSERT INTO responses (question_id, student_id, choice, answer_ms, created_at) VALUES ('q1', ?, ?, 0, 1)"
  );
  ins.run("s1", "B");
  ins.run("s2", "A");
  ins.run("s3", "B");
  const q = db.prepare("SELECT * FROM questions WHERE id = 'q1'").get();
  const st = computeStats(db, q);
  assert.equal(st.empty, false);
  assert.equal(st.total, 3);
  assert.equal(st.correctCount, 2);
  assert.equal(st.correctRate, 66.7);
  assert.equal(st.unanswered, 0);
  const byKey = Object.fromEntries(st.options.map((o) => [o.key, o]));
  assert.equal(byKey.A.count, 1);
  assert.equal(byKey.A.percent, 33.3);
  assert.equal(byKey.B.count, 2);
  assert.equal(byKey.B.percent, 66.7);
  assert.equal(byKey.C.count, 0);
  assert.equal(byKey.C.percent, 0);
  assert.equal(byKey.B.isCorrect, true);

  const csv = statsToCsv(st);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.match(csv, /题目,2\+2=\?/);
  assert.match(csv, /总作答,3/);
  assert.match(csv, /正确率,66\.7%/);
  assert.match(csv, /选项,内容,人数,占比,是否正确/);
  assert.match(csv, /A,3,1,33\.3%,否/);
  assert.match(csv, /B,4,2,66\.7%,是/);
  assert.match(csv, /C,5,0,0%,否/);
});

test("A4 未作答人数：部分作答时 unanswered = 在册人数 - 作答人数", () => {
  const db = seed();
  db.prepare("INSERT INTO responses (question_id, student_id, choice, answer_ms, created_at) VALUES ('q1','s1','B',0,1)").run();
  const q = db.prepare("SELECT * FROM questions WHERE id = 'q1'").get();
  const st = computeStats(db, q);
  assert.equal(st.total, 1);
  assert.equal(st.unanswered, 2);
  assert.equal(st.correctRate, 100);
});
