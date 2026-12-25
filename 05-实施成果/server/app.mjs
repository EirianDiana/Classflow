import path from "node:path";
import { Router } from "./router.mjs";
import { AppError, uid } from "./util.mjs";
import {
  BASE_HEADERS,
  appendSetCookie,
  clientIp,
  makeClearCookie,
  makeSessionCookie,
  parseCookies,
  readJson,
  sendFile,
  sendJson,
  sendText,
} from "./http-util.mjs";
import {
  LoginGuard,
  createSession,
  destroySession,
  getSession,
  verifyPassword,
} from "./auth.mjs";
import { previewRoster, importRoster } from "./roster.mjs";
import { computeStats, statsToCsv } from "./stats.mjs";
import { createGateway, teacherQuestion } from "./cloud-gateway.mjs";
import { buildAudit, recordEvent } from "./audit.mjs";
import { confirmRollCall, createRollCall, getRound, verifyRollCall } from "./rollcall.mjs";
import { exportLocalSnapshot, pushArchiveToGithub } from "./archive.mjs";
import { aiSettings, askAi, countRoomAi, listRoomAi, listStudentAi } from "./ai.mjs";
import { createTextbook } from "./textbook.mjs";
import { bonusSettings, bonusToCsv, listBonusBatches } from "./bonus.mjs";

const TEACHER_COOKIE = "cf_teacher";
const STUDENT_COOKIE = "cf_student";
const ATTENDANCE_STATES = ["正常", "请假", "缺勤", "迟到", "早退", "其他"];
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function createApp({
  db,
  config = {},
  rootDir,
  dataDir,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sessionTtlMs = 12 * 3600 * 1000,
}) {
  const publicDir = path.join(rootDir, "public");
  const gateway = createGateway({ db, config, now });
  const textbook = createTextbook({ rootDir });
  const router = new Router();
  const loginGuard = new LoginGuard();

  /* ───────────── 鉴权辅助 ───────────── */

  const cookies = (req) => parseCookies(req);

  function teacherSession(req) {
    const token = cookies(req)[TEACHER_COOKIE];
    const s = getSession(db, token, "teacher", now());
    if (!s) throw new AppError(401, "请先登录教师工作台");
    return s;
  }

  function studentSession(req) {
    const token = cookies(req)[STUDENT_COOKIE];
    const s = getSession(db, token, "student", now());
    if (!s) throw new AppError(401, "请先通过课堂码进入课堂");
    return s;
  }

  function getRoom(id) {
    const room = db.prepare("SELECT * FROM classrooms WHERE id = ?").get(id);
    if (!room) throw new AppError(404, "课堂不存在");
    return room;
  }

  function mapStudent(s) {
    return {
      id: s.id,
      studentNo: s.student_no,
      name: s.name,
      major: s.major,
      attendance: s.attendance,
      note: s.note,
      createdAt: s.created_at,
    };
  }

  function overview(roomId) {
    const room = getRoom(roomId);
    const count = (sql, ...args) => Number(db.prepare(sql).get(...args).n || 0);
    const present = count(
      "SELECT COUNT(*) AS n FROM students WHERE classroom_id = ? AND attendance IN ('正常','迟到')",
      roomId
    );
    const latestQ = db
      .prepare("SELECT * FROM questions WHERE classroom_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(roomId);
    const latestRound = db
      .prepare("SELECT id FROM call_rounds WHERE classroom_id = ? ORDER BY id DESC LIMIT 1")
      .get(roomId);
    const latestJob = db
      .prepare("SELECT * FROM archive_jobs WHERE classroom_id = ? ORDER BY id DESC LIMIT 1")
      .get(roomId);
    return {
      classroom: { id: room.id, code: room.code, title: room.title, status: room.status, createdAt: room.created_at },
      counts: {
        students: count("SELECT COUNT(*) AS n FROM students WHERE classroom_id = ?", roomId),
        present,
        messages: count("SELECT COUNT(*) AS n FROM messages WHERE classroom_id = ? AND hidden = 0", roomId),
        warned: count("SELECT COUNT(*) AS n FROM messages WHERE classroom_id = ? AND warned = 1", roomId),
        questions: count("SELECT COUNT(*) AS n FROM questions WHERE classroom_id = ?", roomId),
        rollcalls: count("SELECT COUNT(*) AS n FROM call_rounds WHERE classroom_id = ?", roomId),
        aiQuestions: countRoomAi(db, roomId),
      },
      latestQuestion: latestQ ? teacherQuestion(latestQ) : null,
      latestStats: latestQ ? computeStats(db, latestQ) : null,
      latestRollcall: latestRound ? verifyRollCall(db, latestRound.id) : null,
      latestArchive: latestJob
        ? {
            id: latestJob.id,
            dirName: latestJob.dir_name,
            digest: latestJob.digest,
            status: latestJob.status,
            commitSha: latestJob.commit_sha,
            message: latestJob.message,
            createdAt: latestJob.created_at,
          }
        : null,
    };
  }

  /* ───────────── 认证 ───────────── */

  router.post("/api/auth/login", async ({ req, res }) => {
    const body = await readJson(req);
    const teacherCfg = config.teacher || {};
    if (!teacherCfg.passwordHash) {
      throw new AppError(503, "教师口令尚未配置：请在服务器运行 npm run set-password 后重启");
    }
    const ip = clientIp(req);
    if (!loginGuard.check(ip, now())) throw new AppError(429, "尝试次数过多，请稍后再试");
    if (!verifyPassword(String(body.password ?? ""), teacherCfg.passwordHash)) {
      loginGuard.fail(ip, now());
      throw new AppError(401, "教师口令不正确");
    }
    loginGuard.reset(ip);
    const token = createSession(db, { role: "teacher", ttlMs: sessionTtlMs, now: now() });
    appendSetCookie(res, makeSessionCookie(TEACHER_COOKIE, token, Math.floor(sessionTtlMs / 1000)));
    sendJson(res, 200, { role: "teacher" });
  });

  router.post("/api/auth/logout", async ({ req, res }) => {
    const c = cookies(req);
    destroySession(db, c[TEACHER_COOKIE]);
    destroySession(db, c[STUDENT_COOKIE]);
    appendSetCookie(res, makeClearCookie(TEACHER_COOKIE));
    appendSetCookie(res, makeClearCookie(STUDENT_COOKIE));
    sendJson(res, 200, { ok: true });
  });

  router.get("/api/auth/me", async ({ req, res }) => {
    const c = cookies(req);
    const t = getSession(db, c[TEACHER_COOKIE], "teacher", now());
    if (t) return sendJson(res, 200, { role: "teacher" });
    const s = getSession(db, c[STUDENT_COOKIE], "student", now());
    if (s) {
      const room = db.prepare("SELECT id, code, title FROM classrooms WHERE id = ?").get(s.classroom_id);
      const stu = db.prepare("SELECT id, name, student_no FROM students WHERE id = ?").get(s.student_id);
      return sendJson(res, 200, {
        role: "student",
        classroom: room ? { id: room.id, code: room.code, title: room.title } : null,
        me: stu ? { id: stu.id, name: stu.name, studentNo: stu.student_no } : null,
      });
    }
    sendJson(res, 200, { role: null });
  });

  /* ───────────── 课堂管理（教师） ───────────── */

  router.post("/api/classrooms", async ({ req, res }) => {
    teacherSession(req);
    const body = await readJson(req);
    const title = String(body.title ?? "").trim();
    if (title.length < 1 || title.length > 60) throw new AppError(400, "课堂名称长度需为 1–60 字");
    let code;
    for (let i = 0; i < 10; i++) {
      code = Array.from({ length: 6 }, () => ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)]).join("");
      const exists = db.prepare("SELECT id FROM classrooms WHERE code = ?").get(code);
      if (!exists) break;
      code = null;
    }
    if (!code) throw new AppError(500, "课堂码生成失败，请重试");
    const id = uid("room_");
    const ts = now();
    db.prepare("INSERT INTO classrooms (id, title, code, status, created_at) VALUES (?, ?, ?, 'open', ?)").run(
      id,
      title,
      code,
      ts
    );
    sendJson(res, 200, { classroom: { id, title, code, status: "open", createdAt: ts } });
  });

  router.get("/api/classrooms", async ({ req, res }) => {
    teacherSession(req);
    const rows = db
      .prepare(
        `SELECT c.*,
          (SELECT COUNT(*) FROM students s WHERE s.classroom_id = c.id) AS students,
          (SELECT COUNT(*) FROM messages m WHERE m.classroom_id = c.id) AS messages,
          (SELECT COUNT(*) FROM questions q WHERE q.classroom_id = c.id) AS questions
         FROM classrooms c ORDER BY c.created_at DESC`
      )
      .all();
    sendJson(res, 200, {
      classrooms: rows.map((c) => ({
        id: c.id,
        title: c.title,
        code: c.code,
        status: c.status,
        createdAt: c.created_at,
        counts: { students: Number(c.students), messages: Number(c.messages), questions: Number(c.questions) },
      })),
    });
  });

  router.get("/api/classrooms/:id/overview", async ({ req, res, params }) => {
    teacherSession(req);
    sendJson(res, 200, overview(params.id));
  });

  router.patch("/api/classrooms/:id", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const body = await readJson(req);
    if (body.title !== undefined) {
      const title = String(body.title).trim();
      if (title.length < 1 || title.length > 60) throw new AppError(400, "课堂名称长度需为 1–60 字");
      db.prepare("UPDATE classrooms SET title = ? WHERE id = ?").run(title, params.id);
    }
    if (body.status !== undefined) {
      if (!["open", "closed"].includes(body.status)) throw new AppError(400, "状态只能为 open 或 closed");
      db.prepare("UPDATE classrooms SET status = ? WHERE id = ?").run(body.status, params.id);
    }
    recordEvent(db, params.id, "classroom_update", "teacher", {}, now());
    sendJson(res, 200, overview(params.id));
  });

  /* ───────────── 名单与出勤 ───────────── */

  router.post("/api/classrooms/:id/roster/preview", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const body = await readJson(req, 512 * 1024);
    const text = String(body.text ?? "");
    if (text.length > 300000) throw new AppError(400, "名单文本过大（上限 300KB）");
    sendJson(res, 200, previewRoster(db, params.id, text));
  });

  router.post("/api/classrooms/:id/roster/import", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const body = await readJson(req, 512 * 1024);
    const text = String(body.text ?? "");
    const result = importRoster(db, params.id, text, now());
    if (result.accepted.length > 0) {
      recordEvent(db, params.id, "roster_import", "teacher", {
        ok: result.accepted.length,
        skipped: result.skipped.length,
      });
    }
    sendJson(res, 200, result);
  });

  router.get("/api/classrooms/:id/roster", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const rows = db.prepare("SELECT * FROM students WHERE classroom_id = ? ORDER BY student_no ASC").all(params.id);
    sendJson(res, 200, { students: rows.map(mapStudent) });
  });

  router.patch("/api/classrooms/:id/students/:sid", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const stu = db.prepare("SELECT * FROM students WHERE id = ? AND classroom_id = ?").get(params.sid, params.id);
    if (!stu) throw new AppError(404, "学生不存在");
    const body = await readJson(req);
    let attendance = stu.attendance;
    let note = stu.note;
    if (body.attendance !== undefined) {
      if (!ATTENDANCE_STATES.includes(body.attendance)) throw new AppError(400, "出勤状态不合法");
      attendance = body.attendance;
    }
    if (body.note !== undefined) {
      note = String(body.note).trim().slice(0, 100);
    }
    db.prepare("UPDATE students SET attendance = ?, note = ? WHERE id = ?").run(attendance, note, params.sid);
    recordEvent(db, params.id, "attendance_update", "teacher", { studentNo: stu.student_no, attendance }, now());
    const fresh = db.prepare("SELECT * FROM students WHERE id = ?").get(params.sid);
    sendJson(res, 200, { student: mapStudent(fresh) });
  });

  /* ───────────── 随堂题与统计 ───────────── */

  router.post("/api/classrooms/:id/questions", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const body = await readJson(req);
    const question = await gateway.publishQuestion({
      roomId: params.id,
      stem: body.stem,
      options: body.options,
      answerKey: body.answerKey,
      explain: body.explain,
    });
    sendJson(res, 200, { question });
  });

  router.post("/api/classrooms/:id/questions/:qid/close", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const question = await gateway.closeQuestion({ roomId: params.id, questionId: params.qid });
    sendJson(res, 200, { question });
  });

  router.post("/api/classrooms/:id/questions/:qid/withdraw", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND classroom_id = ?").get(params.qid, params.id);
    if (!q) throw new AppError(404, "题目不存在");
    const result = await gateway.withdrawQuestion({ roomId: params.id, questionId: params.qid });
    sendJson(res, 200, result);
  });

  router.get("/api/classrooms/:id/questions/:qid/stats", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND classroom_id = ?").get(params.qid, params.id);
    if (!q) throw new AppError(404, "题目不存在");
    sendJson(res, 200, computeStats(db, q));
  });

  router.get("/api/classrooms/:id/questions/:qid/stats.csv", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const q = db.prepare("SELECT * FROM questions WHERE id = ? AND classroom_id = ?").get(params.qid, params.id);
    if (!q) throw new AppError(404, "题目不存在");
    const csv = statsToCsv(computeStats(db, q));
    sendText(res, 200, csv, "text/csv; charset=utf-8", {
      "Content-Disposition": `attachment; filename="question-${params.qid}-stats.csv"`,
    });
  });

  /* ───────────── 弹幕 ───────────── */

  router.get("/api/classrooms/:id/messages", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const messages = await gateway.fetchDanmaku({ roomId: params.id, afterId: 0, viewer: "teacher", limit: 500 });
    sendJson(res, 200, { messages });
  });

  router.post("/api/classrooms/:id/messages/:mid/hide", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const body = await readJson(req);
    const result = await gateway.hideDanmaku({
      roomId: params.id,
      messageId: Number(params.mid),
      hidden: body.hidden === undefined ? true : !!body.hidden,
    });
    sendJson(res, 200, result);
  });

  /* ───────────── 弹幕加分（同文弹幕超过阈值取前 N 名加分） ───────────── */

  router.get("/api/classrooms/:id/bonus", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const batches = listBonusBatches(db, params.id);
    sendJson(res, 200, {
      settings: bonusSettings(config),
      batches,
      totalAwards: batches.reduce((n, b) => n + b.awards.length, 0),
      totalPoints: batches.reduce((n, b) => n + b.awards.reduce((m, a) => m + a.points, 0), 0),
    });
  });

  router.get("/api/classrooms/:id/bonus.csv", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const csv = bonusToCsv(listBonusBatches(db, params.id));
    sendText(res, 200, csv, "text/csv; charset=utf-8", {
      "Content-Disposition": `attachment; filename="bonus-${params.id}.csv"`,
    });
  });

  /* ───────────── AI 答疑（教师查看） ───────────── */

  router.get("/api/classrooms/:id/ai", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    sendJson(res, 200, {
      enabled: aiSettings(config).enabled,
      total: countRoomAi(db, params.id),
      items: listRoomAi(db, params.id, 50),
    });
  });

  /* ───────────── 随机点名 ───────────── */

  router.post("/api/classrooms/:id/rollcall", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const round = createRollCall(db, params.id, now());
    sendJson(res, 200, { round, verify: verifyRollCall(db, round.id) });
  });

  router.post("/api/classrooms/:id/rollcall/:rid/verify", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const round = getRound(db, Number(params.rid));
    if (!round || round.classroomId !== params.id) throw new AppError(404, "点名记录不存在");
    sendJson(res, 200, verifyRollCall(db, round.id));
  });

  router.get("/api/classrooms/:id/rollcalls", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const rows = db.prepare("SELECT id FROM call_rounds WHERE classroom_id = ? ORDER BY id DESC LIMIT 20").all(params.id);
    const rounds = rows.map((r) => {
      const round = getRound(db, r.id);
      return { ...round, verifyResult: verifyRollCall(db, round.id) };
    });
    sendJson(res, 200, { rounds });
  });

  /* ───────────── 审计、归档 ───────────── */

  router.get("/api/classrooms/:id/audit", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    sendJson(res, 200, buildAudit(db, params.id, { quickAnswerMs: gateway.quickAnswerMs }));
  });

  router.post("/api/classrooms/:id/archive/export", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const result = exportLocalSnapshot(db, { roomId: params.id, dataDir, now: now() });
    recordEvent(db, params.id, "archive_export", "teacher", { digest: result.digest }, now());
    sendJson(res, 200, result);
  });

  router.post("/api/classrooms/:id/archive/push", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const result = await pushArchiveToGithub(db, {
      roomId: params.id,
      config,
      dataDir,
      fetchImpl,
      now: now(),
    });
    recordEvent(db, params.id, "archive_push", "teacher", { status: result.status, digest: result.digest }, now());
    sendJson(res, 200, result);
  });

  router.get("/api/classrooms/:id/archive/jobs", async ({ req, res, params }) => {
    teacherSession(req);
    getRoom(params.id);
    const rows = db
      .prepare("SELECT * FROM archive_jobs WHERE classroom_id = ? ORDER BY id DESC LIMIT 20")
      .all(params.id);
    sendJson(res, 200, {
      jobs: rows.map((j) => ({
        id: j.id,
        dirName: j.dir_name,
        digest: j.digest,
        status: j.status,
        commitSha: j.commit_sha,
        message: j.message,
        createdAt: j.created_at,
      })),
    });
  });

  /* ───────────── 轮询同步（增量、按角色裁剪） ───────────── */

  router.get("/api/classrooms/:id/sync", async ({ req, res, params, url }) => {
    getRoom(params.id);
    const c = cookies(req);
    const t = getSession(db, c[TEACHER_COOKIE], "teacher", now());
    let viewer;
    let viewerStudentId = null;
    if (t) {
      viewer = "teacher";
    } else {
      const s = getSession(db, c[STUDENT_COOKIE], "student", now());
      if (!s) throw new AppError(401, "请先进入课堂");
      if (s.classroom_id !== params.id) throw new AppError(403, "无权访问该课堂");
      viewer = "student";
      viewerStudentId = s.student_id;
    }
    const afterMsg = Math.max(0, Number(url.searchParams.get("afterMsg")) || 0);
    const afterEvent = Math.max(0, Number(url.searchParams.get("afterEvent")) || 0);

    const messages = await gateway.fetchDanmaku({
      roomId: params.id,
      afterId: afterMsg,
      viewer,
      limit: 200,
      studentId: viewerStudentId,
    });
    const kinds = ["question_open", "question_close", "question_withdraw", "rollcall", "rollcall_confirm", "attendance_update"];
    // 教师端额外同步“学生提交答案 / AI 提问”事件，用于实时刷新统计与答疑记录；学生端不接收这些事件
    if (viewer === "teacher") kinds.push("answer_submit", "ai_ask", "bonus_award");
    const placeholders = kinds.map(() => "?").join(",");
    const eventRows = db
      .prepare(
        `SELECT id, kind, detail_json, created_at FROM audit_events
         WHERE classroom_id = ? AND id > ? AND kind IN (${placeholders}) ORDER BY id ASC LIMIT 100`
      )
      .all(params.id, afterEvent, ...kinds);
    const maxMsg = Number(
      db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE classroom_id = ?").get(params.id).m || 0
    );
    const maxEvent = Number(
      db.prepare("SELECT COALESCE(MAX(id), 0) AS e FROM audit_events WHERE classroom_id = ?").get(params.id).e || 0
    );
    sendJson(res, 200, {
      serverTime: now(),
      viewer,
      messages,
      events: eventRows.map((e) => ({ id: e.id, kind: e.kind, detail: JSON.parse(e.detail_json), at: e.created_at })),
      cursor: { msgId: maxMsg, eventId: maxEvent },
    });
  });

  /* ───────────── 学生进入课堂 ───────────── */

  router.post("/api/join", async ({ req, res }) => {
    const body = await readJson(req);
    const code = String(body.code ?? "").trim().toUpperCase();
    const studentNo = String(body.studentNo ?? "").trim();
    const name = String(body.name ?? "").trim();
    if (!code) throw new AppError(400, "请输入课堂码");
    if (!/^\d{8,12}$/.test(studentNo)) throw new AppError(400, "学号需为 8–12 位数字");
    if (!name) throw new AppError(400, "请输入姓名");
    const room = db.prepare("SELECT * FROM classrooms WHERE code = ?").get(code);
    if (!room) throw new AppError(404, "课堂码不存在，请核对投屏上的 6 位课堂码");
    if (room.status !== "open") throw new AppError(403, "该课堂已结束，无法进入");
    const stu = db.prepare("SELECT * FROM students WHERE classroom_id = ? AND student_no = ?").get(room.id, studentNo);
    if (!stu) throw new AppError(404, "学号不在本课堂名单内，请先让教师导入名单");
    if (stu.name !== name) throw new AppError(400, "姓名与名单不一致，请核对后重试");
    const fp = String(body.deviceFp ?? "").slice(0, 64);
    if (fp) db.prepare("UPDATE students SET device_fp = ? WHERE id = ?").run(fp, stu.id);
    const token = createSession(db, {
      role: "student",
      classroomId: room.id,
      studentId: stu.id,
      ttlMs: sessionTtlMs,
      now: now(),
    });
    appendSetCookie(res, makeSessionCookie(STUDENT_COOKIE, token, Math.floor(sessionTtlMs / 1000)));
    recordEvent(db, room.id, "student_join", "student", { studentNo }, now());
    sendJson(res, 200, {
      classroom: { id: room.id, code: room.code, title: room.title },
      me: { id: stu.id, studentNo: stu.student_no, name: stu.name, major: stu.major },
    });
  });

  /* ───────────── 学生端接口 ───────────── */

  router.get("/api/student/state", async ({ req, res }) => {
    const s = studentSession(req);
    const state = await gateway.getStudentState({ roomId: s.classroom_id, studentId: s.student_id });
    sendJson(res, 200, state);
  });

  router.post("/api/student/messages", async ({ req, res }) => {
    const s = studentSession(req);
    const body = await readJson(req);
    const result = await gateway.sendDanmaku({
      roomId: s.classroom_id,
      studentId: s.student_id,
      content: body.content,
    });
    sendJson(res, 200, result);
  });

  router.post("/api/student/answers", async ({ req, res }) => {
    const s = studentSession(req);
    const body = await readJson(req);
    const result = await gateway.submitAnswer({
      questionId: String(body.questionId ?? ""),
      studentId: s.student_id,
      choice: body.choice,
      answerMs: body.answerMs,
      deviceFp: body.deviceFp,
    });
    sendJson(res, 200, result);
  });

  router.post("/api/student/rollcall/:rid/confirm", async ({ req, res, params }) => {
    const s = studentSession(req);
    const round = confirmRollCall(db, s.classroom_id, Number(params.rid), s.student_id, now());
    sendJson(res, 200, { round });
  });

  router.get("/api/student/ai", async ({ req, res }) => {
    const s = studentSession(req);
    sendJson(res, 200, {
      enabled: aiSettings(config).enabled,
      items: listStudentAi(db, s.classroom_id, s.student_id, 20),
    });
  });

  router.post("/api/student/ai", async ({ req, res }) => {
    const s = studentSession(req);
    const body = await readJson(req);
    const qa = await askAi({
      db,
      config,
      fetchImpl,
      roomId: s.classroom_id,
      studentId: s.student_id,
      question: body.question,
      now,
    });
    sendJson(res, 200, { qa });
  });

  /* ───────────── 统一请求处理 ───────────── */

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, "http://localhost");
      const pathname = url.pathname;

      if (pathname === "/classflow-alive") {
        res.writeHead(204, BASE_HEADERS);
        return res.end();
      }

      if (pathname.startsWith("/api/")) {
        const matched = router.match(req.method, pathname);
        if (!matched) {
          if (req.method === "GET") return sendJson(res, 404, { error: "接口不存在" });
          return sendJson(res, 404, { error: "接口不存在" });
        }
        await matched.handler({ req, res, params: matched.params, url });
        return;
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendText(res, 405, "Method Not Allowed");
      }

      // 在线数字教材与教材 PPT 静态资源（只读、无需登录）：仅允许 textbook 目录内的文件
      if (pathname === "/textbook" || pathname.startsWith("/textbook/")) {
        if (!textbook.exists()) {
          return sendText(res, 404, "教材资源未准备：请在 05-实施成果 目录运行 npm run prep-textbook");
        }
        const rel = pathname.replace(/^\/textbook\/?/, "");
        if (!rel) {
          res.writeHead(302, { ...BASE_HEADERS, Location: `/textbook/${encodeURIComponent("html教材")}/index.html` });
          return res.end();
        }
        if (rel === "index.json") return sendJson(res, 200, textbook.index());
        const bookFile = textbook.resolve(rel);
        if (!bookFile) return sendText(res, 404, "教材资源不存在");
        if (!sendFile(res, bookFile, { cacheControl: "public, max-age=3600" })) {
          return sendText(res, 404, "教材资源不存在");
        }
        return;
      }

      // 静态资源：仅允许 public 目录内的文件
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const filePath = path.resolve(publicDir, rel);
      if (!filePath.startsWith(path.resolve(publicDir) + path.sep) && filePath !== path.resolve(publicDir)) {
        return sendText(res, 403, "Forbidden");
      }
      if (!sendFile(res, filePath)) {
        return sendText(res, 404, "页面不存在");
      }
    } catch (e) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      if (e instanceof AppError) {
        return sendJson(res, e.status, { error: e.message });
      }
      console.error("请求处理异常：", e && e.stack ? e.stack : e);
      return sendJson(res, 500, { error: "服务器内部错误，请稍后重试" });
    }
  };
}

export { TEACHER_COOKIE, STUDENT_COOKIE };
