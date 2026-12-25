import { toCsv, fmtTime } from "./util.mjs";
import { recordEvent } from "./audit.mjs";

/**
 * 同文弹幕加分（副本新增功能）。
 *
 * 规则：以一次弹幕的发送时间为终点，向前的 `windowMs` 时间窗内，
 * 若「相同文字（归一化后完全一致）」的弹幕被**超过 threshold 名不同学生**发送
 * （默认 > 10 人，即至少 11 名不同学生），则按每名学生首次发送该文字的时间先后，
 * 取前 threshold 名学生各加 `points` 分（默认 1 分），名单写入 bonus_awards。
 * 同一课堂内同一文字只结算一次；同一学生重复发送只计 1 人，不重复加分。
 */
export const BONUS_DEFAULTS = {
  enabled: true,
  threshold: 10,
  windowMs: 60000,
  points: 1,
};

/** 读取加分规则配置（config.danmakuBonus），超出范围时夹取到合理区间 */
export function bonusSettings(config = {}) {
  const raw = (config && config.danmakuBonus) || {};
  const int = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return {
    enabled: raw.enabled !== false,
    threshold: int(raw.threshold, BONUS_DEFAULTS.threshold, 1, 500),
    windowMs: int(raw.windowMs, BONUS_DEFAULTS.windowMs, 1000, 3600000),
    points: int(raw.points, BONUS_DEFAULTS.points, 1, 100),
  };
}

/** 弹幕“相同文字”归一化：去首尾空白、连续空白折叠为一个空格 */
export function normalizeDanmakuText(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 在一次弹幕落库后结算加分。返回：
 * - `{ triggered: false }`：未达到条件（或该文字此前已结算）
 * - `{ triggered: true, batchId, content, triggerCount, points, awards }`：本次触发结算
 */
export function settleDanmakuBonus({ db, roomId, triggerStudentId, triggerMessageId, text, ts, config = {} }) {
  const settings = bonusSettings(config);
  if (!settings.enabled) return { triggered: false };
  const key = normalizeDanmakuText(text);
  if (!key) return { triggered: false };

  const settled = db
    .prepare("SELECT id FROM bonus_batches WHERE classroom_id = ? AND content_key = ?")
    .get(roomId, key);
  if (settled) return { triggered: false, settled: true };

  const from = ts - settings.windowMs;
  const rows = db
    .prepare(
      `SELECT id, student_id, content, created_at
       FROM messages
       WHERE classroom_id = ? AND created_at >= ? AND created_at <= ?
       ORDER BY id ASC`
    )
    .all(roomId, from, ts)
    .filter((r) => normalizeDanmakuText(r.content) === key);

  // 同一学生多次发送只计 1 人，保留其最早一条作为首次发送记录
  const firstByStudent = new Map();
  for (const row of rows) {
    if (!firstByStudent.has(row.student_id)) firstByStudent.set(row.student_id, row);
  }
  const distinct = [...firstByStudent.values()];
  if (distinct.length <= settings.threshold) {
    return { triggered: false, distinctCount: distinct.length };
  }

  const winners = distinct.slice(0, settings.threshold);
  let batchId;
  db.exec("BEGIN");
  try {
    const info = db
      .prepare(
        `INSERT INTO bonus_batches
           (classroom_id, content_key, content, trigger_count, threshold, window_ms, triggered_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(roomId, key, key, distinct.length, settings.threshold, settings.windowMs, triggerStudentId, ts);
    batchId = Number(info.lastInsertRowid);
    const insertAward = db.prepare(
      `INSERT INTO bonus_awards (batch_id, classroom_id, student_id, rank, points, message_id, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < winners.length; i++) {
      insertAward.run(batchId, roomId, winners[i].student_id, i + 1, settings.points, winners[i].id, key, ts);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  recordEvent(
    db,
    roomId,
    "bonus_award",
    "system",
    { batchId, content: key, triggerCount: distinct.length, points: settings.points, triggerMessageId },
    ts
  );

  return {
    triggered: true,
    batchId,
    content: key,
    triggerCount: distinct.length,
    points: settings.points,
    awards: winners.map((w, i) => ({
      rank: i + 1,
      studentId: w.student_id,
      messageId: w.id,
      points: settings.points,
    })),
  };
}

/** 教师视角：本课堂已结算的加分批次与获奖名单（按触发时间倒序） */
export function listBonusBatches(db, roomId) {
  const batches = db
    .prepare("SELECT * FROM bonus_batches WHERE classroom_id = ? ORDER BY id DESC")
    .all(roomId);
  const stmt = db.prepare(
    `SELECT a.rank, a.points, a.message_id, a.created_at, s.name, s.student_no
     FROM bonus_awards a JOIN students s ON s.id = a.student_id
     WHERE a.batch_id = ? ORDER BY a.rank ASC`
  );
  return batches.map((b) => {
    const awards = stmt.all(b.id).map((a) => ({
      rank: a.rank,
      studentNo: a.student_no,
      name: a.name,
      points: a.points,
      messageId: a.message_id,
      createdAt: a.created_at,
    }));
    return {
      id: b.id,
      content: b.content,
      triggerCount: b.trigger_count,
      threshold: b.threshold,
      windowMs: b.window_ms,
      points: awards.length ? awards[0].points : null,
      createdAt: b.created_at,
      awards,
    };
  });
}

/** 学生视角：我的加分汇总与明细 */
export function listStudentBonus(db, roomId, studentId) {
  const rows = db
    .prepare(
      `SELECT id, batch_id, rank, points, content, created_at
       FROM bonus_awards WHERE classroom_id = ? AND student_id = ? ORDER BY id DESC`
    )
    .all(roomId, studentId);
  return {
    total: rows.reduce((sum, r) => sum + Number(r.points), 0),
    items: rows.map((r) => ({
      id: r.id,
      batchId: r.batch_id,
      content: r.content,
      rank: r.rank,
      points: r.points,
      createdAt: r.created_at,
    })),
  };
}

/** 加分名单 CSV（UTF-8 BOM，Excel 可直接打开） */
export function bonusToCsv(batches) {
  const rows = [["弹幕文字", "名次", "学号", "姓名", "加分", "首次发送时间", "触发人数"]];
  for (const b of batches) {
    for (const a of b.awards) {
      rows.push([b.content, String(a.rank), a.studentNo, a.name, String(a.points), fmtTime(a.createdAt), String(b.triggerCount)]);
    }
  }
  return "\uFEFF" + toCsv(rows);
}
