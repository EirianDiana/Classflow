import { AppError, uid } from "./util.mjs";
import { recordEvent } from "./audit.mjs";
import { computeStats } from "./stats.mjs";
import { aiSettings } from "./ai.mjs";
import { settleDanmakuBonus, listStudentBonus } from "./bonus.mjs";

/**
 * CloudGateway：保留 v1.0 的 8 个云端互动方法签名，默认由本地适配器落到 SQLite。
 * 这样浏览器端调用契约不变，但数据不再依赖线上生产表；如需接入外部云端，
 * 只需替换同名适配器（见 03-总体设计.md §4）。
 */
export function createGateway({ db, config = {}, now = () => Date.now() }) {
  const mod = config.moderation || {};
  const words = Array.isArray(mod.words) ? mod.words : ["代考", "代写", "加微信", "刷单", "答案出售"];
  const rateLimitMs = Number(mod.rateLimitMs ?? 1500);
  const quickAnswerMs = Number(mod.quickAnswerMs ?? 1500);

  function requireRoom(roomId) {
    const room = db.prepare("SELECT * FROM classrooms WHERE id = ?").get(roomId);
    if (!room) throw new AppError(404, "课堂不存在");
    return room;
  }

  function requireStudentInRoom(studentId, roomId) {
    const stu = db
      .prepare("SELECT * FROM students WHERE id = ? AND classroom_id = ?")
      .get(studentId, roomId);
    if (!stu) throw new AppError(403, "学生不在该课堂中");
    return stu;
  }

  return {
    /* ───────────── v1.0 兼容的 8 个云端互动方法 ───────────── */

    /** 1. 学生发送弹幕：限频 + 敏感词预警 + 落库 */
    async sendDanmaku({ roomId, studentId, content }) {
      requireRoom(roomId);
      requireStudentInRoom(studentId, roomId);
      const text = String(content ?? "").trim();
      if (text.length < 1) throw new AppError(400, "弹幕内容不能为空");
      if (text.length > 200) throw new AppError(400, "弹幕内容不超过 200 字");
      const ts = now();
      const last = db
        .prepare("SELECT created_at FROM messages WHERE student_id = ? ORDER BY id DESC LIMIT 1")
        .get(studentId);
      if (last && ts - Number(last.created_at) < rateLimitMs) {
        throw new AppError(429, "发言太快，请稍后再试");
      }
      const hit = words.find((w) => text.includes(w));
      const info = db
        .prepare(
          `INSERT INTO messages (classroom_id, student_id, content, warned, warn_reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(roomId, studentId, text, hit ? 1 : 0, hit ? `命中敏感词「${hit}」` : "", ts);
      const messageId = Number(info.lastInsertRowid);
      // 同文弹幕加分：本次发言作为窗口终点结算，超过阈值时取前 N 名写入加分名单
      const bonus = settleDanmakuBonus({
        db,
        roomId,
        triggerStudentId: studentId,
        triggerMessageId: messageId,
        text,
        ts,
        config,
      });
      return {
        id: messageId,
        warned: !!hit,
        warnReason: hit ? `命中敏感词「${hit}」` : "",
        createdAt: ts,
        bonus: bonus.triggered
          ? { triggered: true, content: bonus.content, triggerCount: bonus.triggerCount, points: bonus.points, awardedCount: bonus.awards.length }
          : { triggered: false },
      };
    },

    /** 2. 拉取弹幕（游标 afterId 增量；学生视角过滤已隐藏弹幕，且不暴露其他同学的完整学号） */
    async fetchDanmaku({ roomId, afterId = 0, viewer = "student", limit = 200, studentId = null }) {
      requireRoom(roomId);
      const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
      const rows = db
        .prepare(
          `SELECT m.id, m.content, m.hidden, m.warned, m.warn_reason, m.created_at, m.student_id, s.name, s.student_no
           FROM messages m JOIN students s ON s.id = m.student_id
           WHERE m.classroom_id = ? AND m.id > ? ${viewer === "student" ? "AND m.hidden = 0" : ""}
           ORDER BY m.id ASC LIMIT ?`
        )
        .all(roomId, Number(afterId) || 0, safeLimit);
      const maskNo = (no) => {
        const s = String(no ?? "");
        return s.length <= 2 ? "*".repeat(s.length) : "*".repeat(s.length - 2) + s.slice(-2);
      };
      return rows.map((r) => ({
        id: r.id,
        content: r.content,
        hidden: !!r.hidden,
        warned: !!r.warned,
        warnReason: r.warn_reason,
        createdAt: r.created_at,
        senderName: r.name,
        senderNo: viewer === "student" ? maskNo(r.student_no) : r.student_no,
        mine: viewer === "student" ? r.student_id === studentId : undefined,
      }));
    },

    /** 3. 教师隐藏 / 恢复弹幕 */
    async hideDanmaku({ roomId, messageId, hidden = true }) {
      const msg = db.prepare("SELECT id FROM messages WHERE id = ? AND classroom_id = ?").get(messageId, roomId);
      if (!msg) throw new AppError(404, "弹幕不存在");
      db.prepare("UPDATE messages SET hidden = ? WHERE id = ?").run(hidden ? 1 : 0, messageId);
      recordEvent(db, roomId, "message_hide", "teacher", { messageId, hidden: !!hidden });
      return { id: Number(messageId), hidden: !!hidden };
    },

    /** 4. 教师发布随堂题 */
    async publishQuestion({ roomId, stem, options, answerKey, explain = "" }) {
      requireRoom(roomId);
      const title = String(stem ?? "").trim();
      if (title.length < 1 || title.length > 300) throw new AppError(400, "题干长度需为 1–300 字");
      if (!Array.isArray(options) || options.length < 2 || options.length > 6) {
        throw new AppError(400, "选项数量需为 2–6 个");
      }
      const keys = new Set();
      const cleanOptions = options.map((o) => {
        const key = String(o?.key ?? "").trim().toUpperCase();
        const text = String(o?.text ?? "").trim();
        if (!/^[A-F]$/.test(key)) throw new AppError(400, "选项标号需为 A–F");
        if (keys.has(key)) throw new AppError(400, `选项标号 ${key} 重复`);
        if (!text || text.length > 120) throw new AppError(400, `选项 ${key} 内容长度需为 1–120 字`);
        keys.add(key);
        return { key, text };
      });
      const ans = String(answerKey ?? "").trim().toUpperCase();
      if (!keys.has(ans)) throw new AppError(400, "正确答案必须是已有选项之一");
      const id = uid("q_");
      const ts = now();
      // 同一课堂同一时刻只保留一道“进行中”的题：发布新题时把此前未收的题自动收题
      const stale = db
        .prepare("SELECT id FROM questions WHERE classroom_id = ? AND status = 'open'")
        .all(roomId);
      for (const old of stale) {
        db.prepare("UPDATE questions SET status = 'closed', closed_at = ? WHERE id = ?").run(ts, old.id);
        recordEvent(db, roomId, "question_close", "teacher", { questionId: old.id, reason: "superseded" }, ts);
      }
      db.prepare(
        `INSERT INTO questions (id, classroom_id, stem, options_json, answer_key, explain, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`
      ).run(id, roomId, title, JSON.stringify(cleanOptions), ans, String(explain ?? "").slice(0, 300), ts);
      recordEvent(db, roomId, "question_open", "teacher", { questionId: id }, ts);
      return teacherQuestion(db.prepare("SELECT * FROM questions WHERE id = ?").get(id));
    },

    /** 5. 获取题目列表（按角色裁剪：进行中的题目对学生不含答案与解析） */
    async fetchQuestions({ roomId, viewer = "student" }) {
      requireRoom(roomId);
      const rows = db
        .prepare("SELECT * FROM questions WHERE classroom_id = ? ORDER BY created_at DESC, id DESC")
        .all(roomId);
      if (viewer === "teacher") return rows.map(teacherQuestion);
      return rows.filter((q) => q.status !== "withdrawn").map(studentQuestion);
    },

    /** 6. 教师撤回题目 */
    async withdrawQuestion({ roomId, questionId }) {
      const q = db.prepare("SELECT * FROM questions WHERE id = ? AND classroom_id = ?").get(questionId, roomId);
      if (!q) throw new AppError(404, "题目不存在");
      if (q.status === "withdrawn") return { id: q.id, status: "withdrawn" };
      db.prepare("UPDATE questions SET status = 'withdrawn', closed_at = ? WHERE id = ?").run(now(), questionId);
      recordEvent(db, roomId, "question_withdraw", "teacher", { questionId }, now());
      return { id: q.id, status: "withdrawn" };
    },

    /** 7. 学生提交答案：收题/撤回后 410，重复提交 409，非法选项 400 */
    async submitAnswer({ questionId, studentId, choice, answerMs = 0, deviceFp = "" }) {
      const q = db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId);
      if (!q) throw new AppError(404, "题目不存在");
      const stu = requireStudentInRoom(studentId, q.classroom_id);
      if (q.status === "closed") throw new AppError(410, "该题已收题，无法继续作答");
      if (q.status !== "open") throw new AppError(410, "该题已撤回，无法作答");
      const options = JSON.parse(q.options_json);
      const pick = String(choice ?? "").trim().toUpperCase();
      if (!options.some((o) => o.key === pick)) throw new AppError(400, "所选选项不存在");
      const dup = db
        .prepare("SELECT id FROM responses WHERE question_id = ? AND student_id = ?")
        .get(questionId, studentId);
      if (dup) throw new AppError(409, "你已提交过本题，不能重复作答");
      const ms = Math.max(0, Math.min(Number(answerMs) || 0, 3600000));
      const ts = now();
      db.prepare(
        `INSERT INTO responses (question_id, student_id, choice, answer_ms, device_fp, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(questionId, studentId, pick, ms, String(deviceFp || stu.device_fp || "").slice(0, 64), ts);
      recordEvent(db, q.classroom_id, "answer_submit", "student", { questionId, studentNo: stu.student_no }, ts);
      return { ok: true, questionId, choice: pick };
    },

    /** 8. 获取答卷聚合（学生 403；教师仅返回计数，不直接下发明细） */
    async fetchAnswers({ questionId, viewer = "teacher" }) {
      if (viewer !== "teacher") throw new AppError(403, "学生无权查看答卷明细");
      const q = db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId);
      if (!q) throw new AppError(404, "题目不存在");
      const rows = db
        .prepare("SELECT choice, COUNT(*) AS n FROM responses WHERE question_id = ? GROUP BY choice")
        .all(questionId);
      const counts = {};
      let total = 0;
      for (const r of rows) {
        counts[r.choice] = Number(r.n);
        total += Number(r.n);
      }
      return { questionId, total, counts };
    },

    /* ───────────── 新增扩展方法（不对应 8 个 v1.0 方法） ───────────── */

    /** 教师收题：状态 open → closed，并记录事件供同步 */
    async closeQuestion({ roomId, questionId }) {
      const q = db.prepare("SELECT * FROM questions WHERE id = ? AND classroom_id = ?").get(questionId, roomId);
      if (!q) throw new AppError(404, "题目不存在");
      if (q.status === "closed") return teacherQuestion(q);
      if (q.status === "withdrawn") throw new AppError(409, "已撤回的题目不能收题");
      const ts = now();
      db.prepare("UPDATE questions SET status = 'closed', closed_at = ? WHERE id = ?").run(ts, questionId);
      recordEvent(db, roomId, "question_close", "teacher", { questionId }, ts);
      return teacherQuestion(db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId));
    },

    /** 学生端状态：课堂信息 + 我的信息 + 当前题（无答案）/ 最近收题结果 + 点名 */
    async getStudentState({ roomId, studentId }) {
      const room = requireRoom(roomId);
      const stu = requireStudentInRoom(studentId, roomId);
      const openRow = db
        .prepare("SELECT * FROM questions WHERE classroom_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1")
        .get(roomId);
      let activeQuestion = null;
      if (openRow) {
        activeQuestion = studentQuestion(openRow);
        const mine = db
          .prepare("SELECT choice, created_at FROM responses WHERE question_id = ? AND student_id = ?")
          .get(openRow.id, studentId);
        activeQuestion.myChoice = mine ? mine.choice : null;
        activeQuestion.answeredAt = mine ? mine.created_at : null;
      }
      const closedRow = db
        .prepare(
          "SELECT * FROM questions WHERE classroom_id = ? AND status = 'closed' ORDER BY closed_at DESC, created_at DESC LIMIT 1"
        )
        .get(roomId);
      let lastClosed = null;
      if (closedRow) {
        const mine = db
          .prepare("SELECT choice FROM responses WHERE question_id = ? AND student_id = ?")
          .get(closedRow.id, studentId);
        lastClosed = {
          id: closedRow.id,
          stem: closedRow.stem,
          options: JSON.parse(closedRow.options_json),
          answerKey: closedRow.answer_key,
          explain: closedRow.explain,
          myChoice: mine ? mine.choice : null,
          correct: mine ? mine.choice === closedRow.answer_key : null,
        };
      }
      const roundRow = db
        .prepare("SELECT * FROM call_rounds WHERE classroom_id = ? ORDER BY id DESC LIMIT 1")
        .get(roomId);
      const call = roundRow
        ? {
            roundId: roundRow.id,
            pickedMe: roundRow.picked_student_id === studentId,
            confirmed: !!roundRow.confirmed,
            at: roundRow.created_at,
          }
        : null;
      return {
        classroom: { id: room.id, code: room.code, title: room.title, status: room.status },
        me: {
          id: stu.id,
          studentNo: stu.student_no,
          name: stu.name,
          major: stu.major,
          attendance: stu.attendance,
          note: stu.note,
        },
        activeQuestion,
        lastClosed,
        rollcall: call,
        ai: { enabled: aiSettings(config).enabled },
        bonus: listStudentBonus(db, roomId, studentId),
        serverTime: now(),
      };
    },

    /** 供路由层做二次校验与统计使用 */
    getStats(questionId) {
      const q = db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId);
      if (!q) throw new AppError(404, "题目不存在");
      return computeStats(db, q);
    },
    quickAnswerMs,
  };
}

export function teacherQuestion(row) {
  return {
    id: row.id,
    classroomId: row.classroom_id,
    stem: row.stem,
    options: JSON.parse(row.options_json),
    answerKey: row.answer_key,
    explain: row.explain,
    status: row.status,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

/** 学生视角：进行中的题目去掉答案与解析；收题后允许展示答案用于讲评 */
export function studentQuestion(row) {
  const base = {
    id: row.id,
    stem: row.stem,
    options: JSON.parse(row.options_json),
    status: row.status,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
  if (row.status === "closed") {
    base.answerKey = row.answer_key;
    base.explain = row.explain;
  }
  return base;
}
