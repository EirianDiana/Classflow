import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, Client, loginTeacher } from "./helpers.mjs";
import { bonusSettings, normalizeDanmakuText, bonusToCsv } from "../server/bonus.mjs";

function rosterText(count) {
  const lines = ["学号,姓名,专业"];
  for (let i = 1; i <= count; i++) {
    const no = String(20260000 + i);
    const name = "学生" + String(i).padStart(2, "0");
    lines.push(`${no},${name},信息管理与信息系统`);
  }
  return lines.join("\n");
}

/** 建立「教师 + 课堂 + count 名已加入学生」的场景，并返回可控时钟 */
async function setupBonus({ count = 12, config = {} } = {}) {
  let clock = 1_700_000_000_000;
  const srv = await startTestServer({ config, now: () => clock });
  const teacher = await loginTeacher(srv.base);
  const created = await teacher.post("/api/classrooms", { title: "加分课堂" });
  const room = created.data.classroom;
  const imported = await teacher.post(`/api/classrooms/${room.id}/roster/import`, { text: rosterText(count) });
  assert.equal(imported.status, 200);
  const students = [];
  for (let i = 1; i <= count; i++) {
    const no = String(20260000 + i);
    const name = "学生" + String(i).padStart(2, "0");
    const c = new Client(srv.base);
    const j = await c.post("/api/join", { code: room.code, studentNo: no, name, deviceFp: "fp-" + no });
    assert.equal(j.status, 200);
    students.push({ no, name, client: c });
  }
  return { ...srv, teacher, room, students, setClock: (v) => (clock = v), advance: (ms) => (clock += ms), getClock: () => clock };
}

test("同文弹幕加分：归一化与配置夹取（单元）", () => {
  assert.equal(normalizeDanmakuText("  答案   选 B  "), "答案 选 B");
  assert.equal(normalizeDanmakuText("\t答案 选 B\n"), "答案 选 B");
  assert.deepEqual(bonusSettings({}), { enabled: true, threshold: 10, windowMs: 60000, points: 1 });
  assert.deepEqual(bonusSettings({ danmakuBonus: { threshold: 0, windowMs: 1, points: 999 } }), {
    enabled: true,
    threshold: 1,
    windowMs: 1000,
    points: 100,
  });
  assert.equal(bonusSettings({ danmakuBonus: { enabled: false } }).enabled, false);
});

test("同文弹幕加分：恰好 10 名不同学生不触发，第 11 名触发并按首次发送顺序取前 10 名", async () => {
  const s = await setupBonus();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await s.students[i].client.post("/api/student/messages", { content: "答案选 B" });
      assert.equal(r.status, 200);
      assert.equal(r.data.bonus.triggered, false);
      s.advance(1000);
    }
    let bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.status, 200);
    assert.equal(bonus.data.batches.length, 0);
    assert.equal(bonus.data.totalAwards, 0);

    // 第 11 名学生发送相同文字：达到 > 10 人，触发结算
    const trigger = await s.students[10].client.post("/api/student/messages", { content: "答案选 B" });
    assert.equal(trigger.status, 200);
    assert.equal(trigger.data.bonus.triggered, true);
    assert.equal(trigger.data.bonus.triggerCount, 11);
    assert.equal(trigger.data.bonus.awardedCount, 10);
    assert.equal(trigger.data.bonus.points, 1);

    bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 1);
    assert.equal(bonus.data.totalAwards, 10);
    assert.equal(bonus.data.totalPoints, 10);
    const batch = bonus.data.batches[0];
    assert.equal(batch.content, "答案选 B");
    assert.equal(batch.triggerCount, 11);
    assert.equal(batch.awards.length, 10);
    assert.deepEqual(
      batch.awards.map((a) => a.rank),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    );
    assert.deepEqual(
      batch.awards.map((a) => a.studentNo),
      s.students.slice(0, 10).map((x) => x.no)
    );
    assert.ok(batch.awards.every((a) => a.points === 1));
    // 第 11 名学生只触发了加分，本人不在前 10 名名单中
    assert.ok(!batch.awards.some((a) => a.studentNo === s.students[10].no));

    // 学生端状态：前 10 名各 +1 分；第 11 名 0 分
    const winState = await s.students[0].client.get("/api/student/state");
    assert.equal(winState.data.bonus.total, 1);
    assert.equal(winState.data.bonus.items[0].rank, 1);
    assert.equal(winState.data.bonus.items[0].content, "答案选 B");
    const loseState = await s.students[10].client.get("/api/student/state");
    assert.equal(loseState.data.bonus.total, 0);
    assert.equal(loseState.data.bonus.items.length, 0);

    // 教师 CSV 导出：UTF-8 BOM + 表头 + 10 行名单（fetch 的 res.text() 会吞 BOM，用原始字节校验）
    const csvRaw = await s.teacher.raw("GET", `/api/classrooms/${s.room.id}/bonus.csv`);
    assert.equal(csvRaw.status, 200);
    const csvBytes = new Uint8Array(await csvRaw.arrayBuffer());
    assert.deepEqual([...csvBytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "CSV 应以 UTF-8 BOM 开头");
    const csvText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csvBytes);
    assert.match(csvText, /弹幕文字,名次,学号,姓名,加分/);
    const dataLines = csvText.replace(/^\uFEFF/, "").trim().split("\r\n");
    assert.equal(dataLines.length, 11);
    assert.match(dataLines[1], /^答案选 B,1,20260001,学生01,1,/);
    assert.match(dataLines[10], /^答案选 B,10,20260010,学生10,1,/);
  } finally {
    await s.close();
  }
});

test("同文弹幕加分：同一学生重复发送只计 1 人，触发后同文字不再重复结算", async () => {
  const s = await setupBonus();
  try {
    // 学生 1 连发 3 条，再加学生 2–10 各 1 条：不同学生只有 10 人，不触发
    for (let k = 0; k < 3; k++) {
      const r = await s.students[0].client.post("/api/student/messages", { content: "这题选 C" });
      assert.equal(r.data.bonus.triggered, false);
      s.advance(500);
    }
    for (let i = 1; i < 10; i++) {
      const r = await s.students[i].client.post("/api/student/messages", { content: "这题选 C" });
      assert.equal(r.data.bonus.triggered, false);
      s.advance(500);
    }
    let bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 0);

    // 第 11 名不同学生发送 → 触发，学生 1 因最早发送排第 1 位
    s.advance(500);
    const trig = await s.students[10].client.post("/api/student/messages", { content: "这题选 C" });
    assert.equal(trig.data.bonus.triggered, true);
    bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 1);
    const batch = bonus.data.batches[0];
    assert.equal(batch.awards[0].studentNo, s.students[0].no);
    assert.equal(batch.awards[0].rank, 1);
    assert.equal(batch.awards[9].studentNo, s.students[9].no);

    // 触发后其他学生继续发同一文字：不新增批次、不重复加分
    s.advance(1000);
    const again = await s.students[11].client.post("/api/student/messages", { content: "这题选 C" });
    assert.equal(again.status, 200);
    assert.equal(again.data.bonus.triggered, false);
    bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 1);
    assert.equal(bonus.data.totalAwards, 10);
    const state1 = await s.students[0].client.get("/api/student/state");
    assert.equal(state1.data.bonus.total, 1, "同一学生不应因重复发送被重复加分");

    // 另一种文字可以单独触发一次
    s.advance(1000);
    for (let i = 0; i < 11; i++) {
      await s.students[i].client.post("/api/student/messages", { content: "下一题选 A" });
      s.advance(200);
    }
    bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 2);
    assert.equal(bonus.data.totalAwards, 20);
    const state1b = await s.students[0].client.get("/api/student/state");
    assert.equal(state1b.data.bonus.total, 2);
    assert.equal(state1b.data.bonus.items.length, 2);
  } finally {
    await s.close();
  }
});

test("同文弹幕加分：时间窗外的旧弹幕不参与计数，空白差异视为同一文字", async () => {
  const s = await setupBonus();
  try {
    // 学生 1 在 t0 发“ 答案 选 B ”（首尾空白）
    await s.students[0].client.post("/api/student/messages", { content: " 答案 选 B " });
    // 超过默认 60 秒窗口后，学生 2–11 发“答案  选 B”（连续空白折叠后相同）
    s.advance(61_000);
    for (let i = 1; i < 11; i++) {
      const r = await s.students[i].client.post("/api/student/messages", { content: "答案  选 B" });
      assert.equal(r.data.bonus.triggered, false);
      s.advance(500);
    }
    let bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 0, "窗口内只有 10 名不同学生，不应触发");

    // 学生 12 再发同文（仍在 60 秒窗口内）→ 窗口内 11 名不同学生（学生 2–12）
    const trig = await s.students[11].client.post("/api/student/messages", { content: "答案 选 B" });
    assert.equal(trig.data.bonus.triggered, true);
    assert.equal(trig.data.bonus.triggerCount, 11);
    bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 1);
    const batch = bonus.data.batches[0];
    assert.equal(batch.content, "答案 选 B");
    // 学生 1 的旧弹幕在窗口外，不在加分名单；学生 2–11 依次为第 1–10 位
    assert.ok(!batch.awards.some((a) => a.studentNo === s.students[0].no));
    assert.deepEqual(
      batch.awards.map((a) => a.studentNo),
      s.students.slice(1, 11).map((x) => x.no)
    );
  } finally {
    await s.close();
  }
});

test("同文弹幕加分：阈值、分值与窗口可通过 config.danmakuBonus 配置", async () => {
  const s = await setupBonus({
    count: 4,
    config: { danmakuBonus: { enabled: true, threshold: 2, windowMs: 10000, points: 3 } },
  });
  try {
    const r1 = await s.students[0].client.post("/api/student/messages", { content: "选 D" });
    assert.equal(r1.data.bonus.triggered, false);
    s.advance(1000);
    const r2 = await s.students[1].client.post("/api/student/messages", { content: "选 D" });
    assert.equal(r2.data.bonus.triggered, false, "恰好等于阈值 2 人不触发（需大于阈值）");
    s.advance(1000);
    const r3 = await s.students[2].client.post("/api/student/messages", { content: "选 D" });
    assert.equal(r3.data.bonus.triggered, true);
    assert.equal(r3.data.bonus.awardedCount, 2);
    assert.equal(r3.data.bonus.points, 3);

    const bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.settings.threshold, 2);
    assert.equal(bonus.data.settings.windowMs, 10000);
    assert.equal(bonus.data.settings.points, 3);
    assert.equal(bonus.data.batches[0].awards.length, 2);
    assert.ok(bonus.data.batches[0].awards.every((a) => a.points === 3));
    assert.equal(bonus.data.totalPoints, 6);

    const state = await s.students[1].client.get("/api/student/state");
    assert.equal(state.data.bonus.total, 3);
  } finally {
    await s.close();
  }
});

test("同文弹幕加分：关闭开关后不触发；加分接口有鉴权边界", async () => {
  const s = await setupBonus({ count: 12, config: { danmakuBonus: { enabled: false } } });
  try {
    for (let i = 0; i < 11; i++) {
      const r = await s.students[i].client.post("/api/student/messages", { content: "选 A" });
      assert.equal(r.status, 200);
      assert.equal(r.data.bonus.triggered, false);
    }
    const bonus = await s.teacher.get(`/api/classrooms/${s.room.id}/bonus`);
    assert.equal(bonus.data.batches.length, 0);

    // 未登录访问加分接口 → 401；学生 Cookie 不能访问教师接口 → 401；不存在的课堂 → 404
    const anon = new Client(s.base);
    assert.equal((await anon.get(`/api/classrooms/${s.room.id}/bonus`)).status, 401);
    assert.equal((await s.students[0].client.get(`/api/classrooms/${s.room.id}/bonus`)).status, 401);
    assert.equal((await s.students[0].client.get(`/api/classrooms/${s.room.id}/bonus.csv`)).status, 401);
    assert.equal((await s.teacher.get("/api/classrooms/not-exist/bonus")).status, 404);
  } finally {
    await s.close();
  }
});

test("同文弹幕加分：空名单 CSV 只有表头（单元）", async () => {
  const csv = bonusToCsv([]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.equal(csv.replace(/^\uFEFF/, "").trim(), "弹幕文字,名次,学号,姓名,加分,首次发送时间,触发人数");
});
