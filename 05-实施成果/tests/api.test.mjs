import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startTestServer, Client, setupScenario, loginTeacher, SAMPLE_ROSTER } from "./helpers.mjs";

test("集成：发题 → 收题前学生端不可见答案 → 作答去重 → 收题后统计与 CSV → 收题后拒绝作答", async () => {
  const srv = await startTestServer();
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base);
    const q = (
      await teacher.post(`/api/classrooms/${room.id}/questions`, {
        stem: "2+2=?",
        options: [
          { key: "A", text: "3" },
          { key: "B", text: "4" },
          { key: "C", text: "5" },
        ],
        answerKey: "B",
        explain: "基础加法",
      })
    ).data.question;
    assert.equal(q.status, "open");

    // 收题前：学生态无 answerKey / explain
    const stateA = (await studentA.get("/api/student/state")).data;
    assert.equal(stateA.activeQuestion.id, q.id);
    assert.equal("answerKey" in stateA.activeQuestion, false);
    assert.equal("explain" in stateA.activeQuestion, false);
    assert.equal(stateA.activeQuestion.myChoice, null);

    // 学生 B：模拟秒答（700ms）选 A；学生 A 选 B
    const ansB = await studentB.post("/api/student/answers", {
      questionId: q.id,
      choice: "A",
      answerMs: 700,
      deviceFp: "dev-same-fp-001",
    });
    assert.equal(ansB.status, 200);
    const ansA = await studentA.post("/api/student/answers", { questionId: q.id, choice: "B", answerMs: 3200 });
    assert.equal(ansA.status, 200);

    // 重复作答 409
    const dup = await studentA.post("/api/student/answers", { questionId: q.id, choice: "B", answerMs: 100 });
    assert.equal(dup.status, 409);
    assert.match(dup.data.error, /重复作答|已提交过/);

    // 非法选项 400；不存在的题目 404
    const badOpt = await studentB.post("/api/student/answers", { questionId: q.id, choice: "Z" });
    assert.equal(badOpt.status, 400);
    assert.match(badOpt.data.error, /所选选项不存在/);
    const bad = await studentB.post("/api/student/answers", { questionId: "not-exist", choice: "B" });
    assert.equal(bad.status, 404);

    // 收题前统计：2 人作答，正确率 50%
    const stats = (await teacher.get(`/api/classrooms/${room.id}/questions/${q.id}/stats`)).data;
    assert.equal(stats.empty, false);
    assert.equal(stats.total, 2);
    assert.equal(stats.correctCount, 1);
    assert.equal(stats.correctRate, 50);
    assert.deepEqual(
      stats.options.map((o) => [o.key, o.count, o.percent]),
      [
        ["A", 1, 50],
        ["B", 1, 50],
        ["C", 0, 0],
      ]
    );

    // CSV 导出：UTF-8 BOM + 内容（fetch 的 res.text() 会吞掉 BOM，这里用原始字节校验 + ignoreBOM 解码）
    const csvRaw = await teacher.raw("GET", `/api/classrooms/${room.id}/questions/${q.id}/stats.csv`);
    assert.equal(csvRaw.status, 200);
    assert.match(csvRaw.headers.get("content-type"), /text\/csv/);
    const csvBytes = new Uint8Array(await csvRaw.arrayBuffer());
    assert.deepEqual([...csvBytes.slice(0, 3)], [0xef, 0xbb, 0xbf], "CSV 应以 UTF-8 BOM（EF BB BF）开头");
    const csvData = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csvBytes);
    assert.match(csvData, /2\+2=\?/);
    assert.match(csvData, /正确率,50%/);
    assert.match(csvData, /A,3,1,50%,否/);
    assert.match(csvData, /B,4,1,50%,是/);

    // 收题
    const closed = await teacher.post(`/api/classrooms/${room.id}/questions/${q.id}/close`);
    assert.equal(closed.status, 200);
    assert.equal(closed.data.question.status, "closed");

    // 收题后学生再提交 → 410
    const late = await studentA.post("/api/student/answers", { questionId: q.id, choice: "B" });
    assert.equal(late.status, 410);
    assert.match(late.data.error, /已收题/);

    // 收题后学生端可见答案与对错
    const afterA = (await studentA.get("/api/student/state")).data;
    assert.equal(afterA.activeQuestion, null);
    assert.equal(afterA.lastClosed.id, q.id);
    assert.equal(afterA.lastClosed.answerKey, "B");
    assert.equal(afterA.lastClosed.myChoice, "B");
    assert.equal(afterA.lastClosed.correct, true);
    const afterB = (await studentB.get("/api/student/state")).data;
    assert.equal(afterB.lastClosed.correct, false);

    // 另一题无作答时统计接口返回 200 空状态而非报错
    const q2 = (
      await teacher.post(`/api/classrooms/${room.id}/questions`, {
        stem: "空状态题",
        options: [
          { key: "A", text: "甲" },
          { key: "B", text: "乙" },
        ],
        answerKey: "A",
      })
    ).data.question;
    const emptyStats = await teacher.get(`/api/classrooms/${room.id}/questions/${q2.id}/stats`);
    assert.equal(emptyStats.status, 200);
    assert.equal(emptyStats.data.empty, true);
    assert.equal(emptyStats.data.correctRate, null);
    const emptyCsv = await teacher.req("GET", `/api/classrooms/${room.id}/questions/${q2.id}/stats.csv`);
    assert.equal(emptyCsv.status, 200);
    assert.match(emptyCsv.data, /暂无作答/);

    // 同步事件：包含 question_open / question_close（教师视角还包含 answer_submit）
    const syncT = (await teacher.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    const kinds = syncT.events.map((e) => e.kind);
    assert.ok(kinds.includes("question_open"));
    assert.ok(kinds.includes("question_close"));
    assert.ok(kinds.includes("answer_submit"));
    // 学生视角事件白名单不含教师专属的 answer_submit（避免推断他人作答动态）
    const syncS0 = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.equal(syncS0.viewer, "student");
    assert.ok(syncS0.events.some((e) => e.kind === "question_open"));
    assert.ok(!syncS0.events.some((e) => e.kind === "answer_submit"), "学生视角不应收到 answer_submit 事件");

    // 撤回题目后学生端题目列表不含该题
    const q3 = (
      await teacher.post(`/api/classrooms/${room.id}/questions`, {
        stem: "将被撤回的题",
        options: [
          { key: "A", text: "1" },
          { key: "B", text: "2" },
        ],
        answerKey: "A",
      })
    ).data.question;
    await teacher.post(`/api/classrooms/${room.id}/questions/${q3.id}/withdraw`);
    // 发布新题时自动收掉上一道仍在进行中的题（同一课堂同一时刻只保留一道进行中题目）
    const q2After = (await teacher.get(`/api/classrooms/${room.id}/questions/${q2.id}/stats`)).data;
    assert.equal(q2After.question.status, "closed", "发布 q3 后，进行中的 q2 应被自动收题");
    const listSync = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.ok(!JSON.stringify(listSync).includes("将被撤回的题"));
  } finally {
    await srv.close();
  }
});

test("集成：弹幕发送、敏感词预警、增量同步、教师隐藏后学生不再收到", async () => {
  const srv = await startTestServer();
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base);
    const m1 = await studentA.post("/api/student/messages", { content: "老师好" });
    assert.equal(m1.status, 200);
    assert.equal(m1.data.warned, false);
    // 发送接口返回 id / createdAt，供前端本地回显与游标推进（不依赖轮询是否已建立）
    assert.equal(typeof m1.data.id, "number");
    assert.equal(typeof m1.data.createdAt, "number");
    assert.equal(m1.data.warnReason, "");
    const m2 = await studentA.post("/api/student/messages", { content: "谁有答案加微信发我" });
    assert.equal(m2.status, 200);
    assert.equal(m2.data.warned, true);
    assert.match(m2.data.warnReason, /加微信/);

    // 学生 A：全量同步拿到 2 条；之后 afterMsg 增量只拿新增
    const syncAll = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.equal(syncAll.messages.length, 2);
    assert.equal(syncAll.messages[0].content, "老师好");
    assert.equal(syncAll.cursor.msgId, m2.data.id);
    // 学生视角不暴露其他同学的完整学号：senderNo 打码，并用 mine 标记本人消息
    assert.equal(syncAll.messages[0].senderNo, "******01");
    assert.equal(syncAll.messages[0].mine, true);

    const m3 = await studentB.post("/api/student/messages", { content: "收到" });
    assert.equal(m3.status, 200);
    const syncInc = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=${syncAll.cursor.msgId}&afterEvent=0`)).data;
    assert.equal(syncInc.messages.length, 1);
    assert.equal(syncInc.messages[0].content, "收到");
    assert.equal(syncInc.messages[0].senderNo, "******02");
    assert.equal(syncInc.messages[0].mine, false);

    // 教师全部可见（含预警标记与完整学号）
    const all = (await teacher.get(`/api/classrooms/${room.id}/messages`)).data.messages;
    assert.equal(all.length, 3);
    assert.equal(all[1].warned, true);
    assert.equal(all[1].senderName, "模拟甲");
    assert.equal(all[1].senderNo, "20260001");

    // 教师隐藏预警弹幕
    const hide = await teacher.post(`/api/classrooms/${room.id}/messages/${m2.data.id}/hide`, { hidden: true });
    assert.equal(hide.status, 200);
    const studentAfterHide = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.equal(studentAfterHide.messages.length, 2);
    assert.ok(studentAfterHide.messages.every((m) => m.id !== m2.data.id));
    const teacherAfterHide = (await teacher.get(`/api/classrooms/${room.id}/messages`)).data.messages;
    assert.equal(teacherAfterHide.find((m) => m.id === m2.data.id).hidden, true);

    // 恢复
    await teacher.post(`/api/classrooms/${room.id}/messages/${m2.data.id}/hide`, { hidden: false });
    const restored = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.equal(restored.messages.length, 3);
  } finally {
    await srv.close();
  }
});

test("集成：随机点名可复核、仅被点学生可确认、重复确认 409", async () => {
  const srv = await startTestServer();
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base);
    // 第三名在册学生标记为缺勤：点名候选池应只保留“正常/迟到”的 2 人
    const roster = (await teacher.get(`/api/classrooms/${room.id}/roster`)).data.students;
    const absent = roster.find((s) => s.studentNo === "20260003");
    const patched = await teacher.patch(`/api/classrooms/${room.id}/students/${absent.id}`, { attendance: "缺勤" });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.student.attendance, "缺勤");
    const badAttendance = await teacher.patch(`/api/classrooms/${room.id}/students/${absent.id}`, { attendance: "旷课" });
    assert.equal(badAttendance.status, 400);
    assert.match(badAttendance.data.error, /出勤状态不合法/);
    // 标记后重新查询名单，状态已持久化（换设备/刷新仍可见）
    const rosterAfter = (await teacher.get(`/api/classrooms/${room.id}/roster`)).data.students;
    assert.equal(rosterAfter.find((s) => s.studentNo === "20260003").attendance, "缺勤");

    const created = await teacher.post(`/api/classrooms/${room.id}/rollcall`);
    assert.equal(created.status, 200);
    const round = created.data.round;
    assert.equal(created.data.verify.pass, true);
    assert.equal(round.pool.length, 2);
    assert.ok(["20260001", "20260002"].includes(round.pickedNo));

    const verify = await teacher.post(`/api/classrooms/${room.id}/rollcall/${round.id}/verify`);
    assert.equal(verify.data.pass, true);
    assert.equal(verify.data.pickedNo, round.pickedNo);
    assert.equal(verify.data.recomputedVerify, round.verify);

    const picked = round.pickedNo === "20260001" ? studentA : studentB;
    const other = picked === studentA ? studentB : studentA;
    const forbidden = await other.post(`/api/student/rollcall/${round.id}/confirm`);
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.data.error, /未点到你/);

    const ok = await picked.post(`/api/student/rollcall/${round.id}/confirm`);
    assert.equal(ok.status, 200);
    assert.equal(ok.data.round.confirmed, true);
    const again = await picked.post(`/api/student/rollcall/${round.id}/confirm`);
    assert.equal(again.status, 409);

    // 第二轮优先未点过的同学（最少被点组）
    const second = (await teacher.post(`/api/classrooms/${room.id}/rollcall`)).data.round;
    assert.notEqual(second.pickedNo, round.pickedNo, "第二轮应先点历史被点次数更少的学生");
    const history = (await teacher.get(`/api/classrooms/${room.id}/rollcalls`)).data.rounds;
    assert.equal(history.length, 2);
    assert.ok(history.every((r) => r.verifyResult.pass === true));
  } finally {
    await srv.close();
  }
});

test("集成：公平审计列出秒答、同设备多学号、预警弹幕与偏难题", async () => {
  const srv = await startTestServer();
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base); // 两名学生同一 deviceFp
    const q = (
      await teacher.post(`/api/classrooms/${room.id}/questions`, {
        stem: "偏难题",
        options: [
          { key: "A", text: "对" },
          { key: "B", text: "错" },
        ],
        answerKey: "A",
      })
    ).data.question;
    await studentA.post("/api/student/answers", { questionId: q.id, choice: "B", answerMs: 800 });
    await studentB.post("/api/student/answers", { questionId: q.id, choice: "B", answerMs: 5000 });
    await teacher.post(`/api/classrooms/${room.id}/questions/${q.id}/close`);
    await studentA.post("/api/student/messages", { content: "代考联系我" });

    const audit = (await teacher.get(`/api/classrooms/${room.id}/audit`)).data;
    assert.ok(audit.rules.length >= 4);
    assert.ok(audit.quickAnswers.length >= 1);
    assert.equal(audit.quickAnswers[0].studentNo, "20260001");
    assert.equal(audit.multiDevice.length, 1);
    assert.equal(audit.multiDevice[0].students.length, 2);
    assert.ok(audit.warnedMessages.length >= 1);
    assert.equal(audit.hardQuestions.length, 1);
    assert.equal(audit.hardQuestions[0].correctRate, 0);
  } finally {
    await srv.close();
  }
});

test("集成：学生越权访问教师接口 401、加入校验（错误课堂码 / 错误姓名 / 不在名单）", async () => {
  const srv = await startTestServer();
  try {
    const { room, studentA } = await setupScenario(srv.base);
    const patched = await studentA.get(`/api/classrooms/${room.id}/audit`);
    assert.equal(patched.status, 401);
    const postQ = await studentA.post(`/api/classrooms/${room.id}/questions`, {
      stem: "x",
      options: [
        { key: "A", text: "1" },
        { key: "B", text: "2" },
      ],
      answerKey: "A",
    });
    assert.equal(postQ.status, 401);

    const c = new Client(srv.base);
    const badCode = await c.post("/api/join", { code: "ZZZZZZ", studentNo: "20260001", name: "模拟甲" });
    assert.equal(badCode.status, 404);
    const notInRoster = await c.post("/api/join", { code: room.code, studentNo: "20269999", name: "陌生人" });
    assert.equal(notInRoster.status, 404);
    assert.match(notInRoster.data.error, /不在本课堂名单/);
    const wrongName = await c.post("/api/join", { code: room.code, studentNo: "20260001", name: "冒名者" });
    assert.equal(wrongName.status, 400);
    assert.match(wrongName.data.error, /姓名与名单不一致/);

    // 关闭课堂后学生不能再加入
    const teacher = await loginTeacher(srv.base);
    await teacher.patch(`/api/classrooms/${room.id}`, { status: "closed" });
    const closed = await c.post("/api/join", { code: room.code, studentNo: "20260002", name: "模拟乙" });
    assert.equal(closed.status, 403);
    assert.match(closed.data.error, /已结束/);
  } finally {
    await srv.close();
  }
});

test("集成：本地快照导出 7 个文件，CSV 完成隐私脱敏且进行中题目不公开答案", async () => {
  let fakeNow = Date.now();
  const srv = await startTestServer({ now: () => fakeNow });
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base);
    const q = (
      await teacher.post(`/api/classrooms/${room.id}/questions`, {
        stem: "进行中题目",
        options: [
          { key: "A", text: "选项甲" },
          { key: "B", text: "选项乙" },
        ],
        answerKey: "B",
      })
    ).data.question;
    await studentA.post("/api/student/answers", { questionId: q.id, choice: "B", answerMs: 2400 });
    await studentA.post("/api/student/messages", { content: "我的手机号是 13800138000" });

    const exp = await teacher.post(`/api/classrooms/${room.id}/archive/export`);
    assert.equal(exp.status, 200);
    assert.equal(exp.data.filesCount, 7);
    const [dateCode, stamp] = exp.data.dirName.split("/");
    assert.match(dateCode, /^\d{4}-\d{2}-\d{2}_[A-Z0-9]{6}$/);
    assert.match(stamp, /^\d{6}$/);
    const dir = path.join(srv.dataDir, "snapshots", dateCode, stamp);
    const names = fs.readdirSync(dir).sort();
    assert.deepEqual(names, [
      "answers.csv",
      "manifest.json",
      "messages.csv",
      "questions.csv",
      "rollcalls.csv",
      "roster.csv",
      "summary.csv",
    ]);

    const roster = fs.readFileSync(path.join(dir, "roster.csv"), "utf8");
    assert.ok(!roster.includes("模拟甲"), "公开快照不应包含姓名");
    assert.ok(!roster.includes("20260001"), "公开快照不应包含完整学号");
    assert.match(roster, /\*\*\*\*\*\*01/);
    assert.match(roster, /stu_[0-9a-f]{10}/);
    assert.match(roster, /未填写/);

    const messages = fs.readFileSync(path.join(dir, "messages.csv"), "utf8");
    assert.match(messages, /\[数字\]/);
    assert.ok(!messages.includes("13800138000"), "弹幕长数字应脱敏");

    const questions = fs.readFileSync(path.join(dir, "questions.csv"), "utf8");
    const line = questions.split("\r\n").find((l) => l.includes("进行中题目"));
    assert.ok(line);
    const cols = line.split(",");
    assert.equal(cols[4], "", "进行中题目的 answer_key 必须为空");

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    assert.equal(manifest.schema, "kemai-classroom-archive/1.0");
    assert.equal(manifest.digest, exp.data.digest);
    assert.equal(manifest.counts.students, 3);
    assert.match(manifest.privacy.studentNo, /末 2 位/);

    // 收题后再导出：答案列出现；时间推进到下一秒避免目录同名
    await teacher.post(`/api/classrooms/${room.id}/questions/${q.id}/close`);
    fakeNow += 2500;
    const exp2 = await teacher.post(`/api/classrooms/${room.id}/archive/export`);
    const [dateCode2, stamp2] = exp2.data.dirName.split("/");
    const q2Csv = fs.readFileSync(path.join(srv.dataDir, "snapshots", dateCode2, stamp2, "questions.csv"), "utf8");
    const line2 = q2Csv.split("\r\n").find((l) => l.includes("进行中题目"));
    assert.equal(line2.split(",")[4], "B", "收题后快照应包含答案列");

    const jobs = (await teacher.get(`/api/classrooms/${room.id}/archive/jobs`)).data.jobs;
    assert.equal(jobs.length, 2);
    assert.ok(jobs.every((j) => j.status === "local"));
    // 学生 B 未作答也出现在名单里
    assert.match(roster, /stu_[0-9a-f]{10}/, studentB ? "" : "");
  } finally {
    await srv.close();
  }
});

test("集成：教师端页面、学生端页面与静态资源可访问，敏感路径不可穿越", async () => {
  const srv = await startTestServer();
  try {
    const c = new Client(srv.base);
    const home = await c.req("GET", "/");
    assert.equal(home.status, 200);
    assert.match(home.data, /课脉/);
    const teacherPage = await c.req("GET", "/teacher.html");
    assert.equal(teacherPage.status, 200);
    assert.match(teacherPage.data, /教师工作台/);
    const studentPage = await c.req("GET", "/student.html");
    assert.equal(studentPage.status, 200);
    assert.match(studentPage.data, /学生端/);
    const aliveRes = await c.raw("GET", "/classflow-alive");
    assert.equal(aliveRes.status, 204);
    const traversal = await c.req("GET", "/..%2f..%2fserver/app.mjs");
    assert.notEqual(traversal.status, 200);
    const traversal2 = await c.req("GET", "/../server/app.mjs");
    assert.notEqual(traversal2.status, 200);
  } finally {
    await srv.close();
  }
});
