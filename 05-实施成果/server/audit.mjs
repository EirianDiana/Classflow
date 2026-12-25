import { maskDigits } from "./util.mjs";

/** 记录一条审计/同步事件；kind 供同步游标与审计页使用 */
export function recordEvent(db, classroomId, kind, actor, detail = {}, now = Date.now()) {
  const info = db
    .prepare("INSERT INTO audit_events (classroom_id, kind, actor, detail_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(classroomId, kind, actor, JSON.stringify(detail), now);
  return Number(info.lastInsertRowid);
}

/** 同步接口对客户端公开的事件种类（其余事件仅教师审计可见） */
export const PUBLIC_EVENT_KINDS = [
  "question_open",
  "question_close",
  "question_withdraw",
  "rollcall",
  "rollcall_confirm",
  "attendance_update",
];

/** 公平性审计：只给线索、不自动判罚；规则原文随结果返回，保证透明可查 */
export function buildAudit(db, classroomId, { quickAnswerMs = 1500 } = {}) {
  const quickAnswers = db
    .prepare(
      `SELECT r.question_id AS questionId, r.choice, r.answer_ms AS answerMs, r.created_at AS createdAt,
              s.name, s.student_no AS studentNo
       FROM responses r JOIN students s ON s.id = r.student_id
       WHERE s.classroom_id = ? AND r.answer_ms > 0 AND r.answer_ms < ?
       ORDER BY r.created_at DESC LIMIT 50`
    )
    .all(classroomId, quickAnswerMs);

  const multiDeviceRows = db
    .prepare(
      `SELECT s.device_fp AS deviceFp, s.student_no AS studentNo, s.name
       FROM students s
       WHERE s.classroom_id = ? AND s.device_fp <> ''
       ORDER BY s.device_fp, s.student_no`
    )
    .all(classroomId);
  const byFp = new Map();
  for (const row of multiDeviceRows) {
    if (!byFp.has(row.deviceFp)) byFp.set(row.deviceFp, []);
    byFp.get(row.deviceFp).push({ name: row.name, studentNo: row.studentNo });
  }
  const multiDevice = [...byFp.entries()]
    .filter(([, list]) => new Set(list.map((x) => x.studentNo)).size > 1)
    .map(([fp, students]) => ({ deviceKey: fp.slice(0, 8), students }));

  const warnedMessages = db
    .prepare(
      `SELECT m.id, m.content, m.warn_reason AS warnReason, m.created_at AS createdAt, s.name, s.student_no AS studentNo
       FROM messages m JOIN students s ON s.id = m.student_id
       WHERE m.classroom_id = ? AND m.warned = 1 AND m.hidden = 0
       ORDER BY m.id DESC LIMIT 50`
    )
    .all(classroomId);

  const questionRows = db
    .prepare("SELECT id, stem, status FROM questions WHERE classroom_id = ? AND status = 'closed'")
    .all(classroomId);
  const hardQuestions = [];
  for (const q of questionRows) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN r.choice = q.answer_key THEN 1 ELSE 0 END) AS correct
         FROM responses r JOIN questions q ON q.id = r.question_id
         WHERE r.question_id = ?`
      )
      .get(q.id);
    const total = Number(row.total || 0);
    const correct = Number(row.correct || 0);
    const correctRate = total > 0 ? Math.round((correct / total) * 1000) / 10 : null;
    if (total >= 2 && correctRate !== null && correctRate < 40) {
      hardQuestions.push({ id: q.id, stem: q.stem, total, correctRate });
    }
  }

  const rounds = db
    .prepare("SELECT id, verify FROM call_rounds WHERE classroom_id = ?")
    .all(classroomId);

  return {
    generatedAt: Date.now(),
    rules: [
      `秒答线索：作答用时小于 ${quickAnswerMs} 毫秒记为秒答，仅提示教师复核，不自动判罚。`,
      "同设备线索：多个学号使用同一浏览器设备指纹时列出，仅作课堂观察线索。",
      "预警弹幕：命中敏感词库的弹幕被标记并向教师提示，教师可隐藏。",
      "偏难题目：已收题且作答人数 ≥ 2、正确率低于 40% 的题目列出，供讲评参考。",
      "抽签可复核：每轮点名保存 seed、候选池与校验哈希，可逐轮复算。",
    ],
    quickAnswers: quickAnswers.map((x) => ({ ...x, content: maskDigits(x.choice) })),
    multiDevice,
    warnedMessages: warnedMessages.map((x) => ({ ...x, content: maskDigits(x.content) })),
    hardQuestions,
    rollcallCount: rounds.length,
  };
}
