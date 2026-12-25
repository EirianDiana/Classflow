import crypto from "node:crypto";
import { AppError, sha256Hex } from "./util.mjs";
import { recordEvent } from "./audit.mjs";

/**
 * 可复核随机点名（公平机制 F1/F2）：
 * 1) 候选池 = 出勤状态为「正常」或「迟到」的学生，按学号升序排列；
 * 2) 优先抽取「历史被点次数最少」的一组，避免反复点同一人；
 * 3) seed 由服务端随机生成，随机数流为 Mulberry32(sha256(seed) 前 4 字节)；
 * 4) 存档 seed / pool / picked / verify，任何人在点名页点「复核抽签」即可逐项复算。
 */
export function mulberry32(seedInt) {
  let a = seedInt | 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function indexFromSeed(seed, poolLength) {
  const digest = crypto.createHash("sha256").update(String(seed)).digest();
  const rnd = mulberry32(digest.readUInt32BE(0));
  return Math.floor(rnd() * poolLength);
}

export function roundVerifyHash(roomId, seed, poolNos, pickedNo) {
  return sha256Hex(`${roomId}|${seed}|${poolNos.join(",")}|${pickedNo}`);
}

export function createRollCall(db, roomId, now = Date.now()) {
  const classroom = db.prepare("SELECT id FROM classrooms WHERE id = ?").get(roomId);
  if (!classroom) throw new AppError(404, "课堂不存在");
  const candidates = db
    .prepare(
      `SELECT id, student_no, name FROM students
       WHERE classroom_id = ? AND attendance IN ('正常', '迟到')
       ORDER BY student_no ASC`
    )
    .all(roomId);
  if (candidates.length === 0) throw new AppError(400, "当前没有出勤状态为「正常 / 迟到」的学生，无法点名");

  const counts = new Map();
  for (const row of db
    .prepare(
      `SELECT s.student_no AS no, COUNT(*) AS n
       FROM call_rounds c JOIN students s ON s.id = c.picked_student_id
       WHERE c.classroom_id = ? GROUP BY s.student_no`
    )
    .all(roomId)) {
    counts.set(row.no, Number(row.n));
  }
  const minCount = Math.min(...candidates.map((c) => counts.get(c.student_no) || 0));
  const pool = candidates.filter((c) => (counts.get(c.student_no) || 0) === minCount);
  const seed = crypto.randomBytes(6).toString("hex");
  const idx = indexFromSeed(seed, pool.length);
  const picked = pool[idx];
  const poolNos = pool.map((p) => p.student_no);
  const verify = roundVerifyHash(roomId, seed, poolNos, picked.student_no);

  const info = db
    .prepare(
      `INSERT INTO call_rounds (classroom_id, seed, pool_json, picked_student_id, picked_no, picked_name, verify, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(roomId, seed, JSON.stringify(poolNos), picked.id, picked.student_no, picked.name, verify, now);
  const roundId = Number(info.lastInsertRowid);
  recordEvent(db, roomId, "rollcall", "teacher", { roundId, pickedNo: picked.student_no }, now);
  return getRound(db, roundId);
}

export function getRound(db, roundId) {
  const row = db.prepare("SELECT * FROM call_rounds WHERE id = ?").get(roundId);
  if (!row) return null;
  return {
    id: row.id,
    classroomId: row.classroom_id,
    seed: row.seed,
    pool: JSON.parse(row.pool_json),
    pickedStudentId: row.picked_student_id,
    pickedNo: row.picked_no,
    pickedName: row.picked_name,
    verify: row.verify,
    confirmed: !!row.confirmed,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
  };
}

/** 逐项复算：重新按 seed 在存档候选池中抽取并比对校验哈希 */
export function verifyRollCall(db, roundId) {
  const round = getRound(db, roundId);
  if (!round) throw new AppError(404, "点名记录不存在");
  const idx = indexFromSeed(round.seed, round.pool.length);
  const expectedNo = round.pool[idx];
  const expectedHash = roundVerifyHash(round.classroomId, round.seed, round.pool, round.pickedNo);
  const pass = expectedNo === round.pickedNo && expectedHash === round.verify;
  return {
    roundId: round.id,
    pass,
    algorithm: "Mulberry32(sha256(seed) 前 4 字节) → floor(r × 候选池长度)",
    seed: round.seed,
    poolSize: round.pool.length,
    expectedNo,
    pickedNo: round.pickedNo,
    verify: round.verify,
    recomputedVerify: expectedHash,
    confirmed: round.confirmed,
  };
}

/** 仅被点到的学生可以确认在场；重复确认返回 409，其他人返回 403 */
export function confirmRollCall(db, roomId, roundId, studentId, now = Date.now()) {
  const row = db.prepare("SELECT * FROM call_rounds WHERE id = ? AND classroom_id = ?").get(roundId, roomId);
  if (!row) throw new AppError(404, "点名记录不存在");
  if (row.picked_student_id !== studentId) throw new AppError(403, "本轮未点到你，无法确认");
  if (row.confirmed) throw new AppError(409, "已确认过在场，无需重复确认");
  db.prepare("UPDATE call_rounds SET confirmed = 1, confirmed_at = ? WHERE id = ?").run(now, roundId);
  recordEvent(db, roomId, "rollcall_confirm", "student", { roundId, studentNo: row.picked_no }, now);
  return getRound(db, roundId);
}
