import test from "node:test";
import assert from "node:assert/strict";
import { parseRosterText } from "../server/roster.mjs";
import { openDb } from "../server/db.mjs";
import { previewRoster, importRoster } from "../server/roster.mjs";

test("A1 名单解析：多分隔符、表头跳过与专业缺省", () => {
  const text = [
    "学号,姓名,专业",
    "20260001,张三,信息管理",
    "20260002\t李四\t档案学",
    "20260003，王五",
    '"20260004","赵六,带逗号","图书馆学"',
    "",
  ].join("\n");
  const res = parseRosterText(text);
  assert.equal(res.summary.ok, 4);
  assert.equal(res.summary.skipped, 0);
  assert.equal(res.accepted[1].studentNo, "20260002");
  assert.equal(res.accepted[1].name, "李四");
  assert.equal(res.accepted[2].major, "未填写");
  assert.equal(res.accepted[2].defaulted, true);
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].line, 4);
  assert.match(res.warnings[0].message, /第 4 行.*未填写/);
  assert.equal(res.accepted[3].name, "赵六,带逗号");
  assert.equal(res.summary.text, "成功 4 行 / 跳过 0 行");
});

test("A1 名单校验：非法学号 / 重复学号 / 姓名为空给出原始行号并跳过", () => {
  const text = [
    "20260001,甲,信管",
    "20260001,甲重复,信管", // 第 2 行：文件内重复
    "1234567,学号太短,信管", // 第 3 行：7 位
    "2026000X,含字母,信管", // 第 4 行：非数字
    ",缺学号,信管", // 第 5 行：学号为空
    "20260006,,信管", // 第 6 行：姓名为空
    "只有一列", // 第 7 行：字段不足
    "20260008,正常行,信管",
  ].join("\n");
  const res = parseRosterText(text);
  assert.equal(res.summary.ok, 2);
  assert.equal(res.summary.skipped, 6);
  const byLine = Object.fromEntries(res.skipped.map((s) => [s.line, s]));
  assert.equal(byLine[2].code, "DUPLICATE_IN_FILE");
  assert.match(byLine[2].message, /第 2 行.*与第 1 行重复/);
  assert.equal(byLine[3].code, "BAD_ID");
  assert.match(byLine[3].message, /第 3 行.*8–12 位数字/);
  assert.equal(byLine[4].code, "BAD_ID");
  assert.equal(byLine[5].code, "BAD_ID");
  assert.equal(byLine[6].code, "BAD_NAME");
  assert.equal(byLine[7].code, "BAD_COLUMNS");
  assert.equal(res.accepted[0].studentNo, "20260001");
  assert.equal(res.accepted[1].studentNo, "20260008");
});

test("A1 入库去重：与已导入名单重复的学号再次导入会被跳过", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO classrooms (id, title, code, status, created_at) VALUES ('r1','课堂','ABC234','open',1)").run();
  const first = importRoster(db, "r1", "20260001,甲,信管\n20260002,乙", 1000);
  assert.equal(first.summary.ok, 2);
  assert.ok(first.batchId);
  assert.equal(first.accepted[1].major, "未填写");

  const preview = previewRoster(db, "r1", "20260001,甲,信管\n20260003,丙,信管");
  assert.equal(preview.summary.ok, 1);
  assert.equal(preview.summary.skipped, 1);
  assert.equal(preview.skipped[0].code, "DUPLICATE_EXISTING");
  assert.match(preview.skipped[0].message, /第 1 行.*已在名单中/);

  const second = importRoster(db, "r1", "20260001,甲,信管\n20260003,丙,信管", 2000);
  assert.equal(second.summary.ok, 1);
  assert.equal(second.summary.skipped, 1);
  const count = db.prepare("SELECT COUNT(*) AS n FROM students WHERE classroom_id = 'r1'").get().n;
  assert.equal(Number(count), 3);
  const batchCount = db.prepare("SELECT COUNT(*) AS n FROM import_batches WHERE classroom_id = 'r1'").get().n;
  assert.equal(Number(batchCount), 2);
});

test("NFR-01 性能：500 行名单解析耗时 ≤ 1 秒", () => {
  const lines = [];
  for (let i = 0; i < 500; i++) {
    const no = String(20260000 + i);
    lines.push(`${no},学生${i},${i % 3 === 0 ? "" : "信息管理与信息系统"}`);
  }
  const text = lines.join("\n");
  const start = performance.now();
  const res = parseRosterText(text);
  const cost = performance.now() - start;
  assert.equal(res.summary.ok, 500);
  assert.ok(cost <= 1000, `500 行解析耗时 ${cost.toFixed(1)}ms，超过 1000ms`);
});
