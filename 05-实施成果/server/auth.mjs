import crypto from "node:crypto";

/**
 * 教师身份方案（A3）：
 * - 口令只以 scrypt 不可逆哈希形式保存在服务端配置 classflow.config.json；
 * - 源码、页面、日志、控制台均不出现明文口令；
 * - 登录成功后签发随机 session token，写入 HttpOnly Cookie，服务端表 sessions 校验。
 * 残余风险见 04-详细设计.md §6。
 */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${key.toString("hex")}`;
}

/** 校验口令；哈希格式非法或口令不符一律返回 false，不抛异常（防时序差泄露） */
export function verifyPassword(password, stored) {
  try {
    if (typeof stored !== "string") return false;
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], "hex");
    const expected = Buffer.from(parts[5], "hex");
    if (!salt.length || !expected.length) return false;
    const derived = crypto.scryptSync(String(password), salt, expected.length, {
      N,
      r,
      p,
      maxmem: 64 * 1024 * 1024,
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** 口令强度要求：至少 8 位且不只是重复字符 */
export function passwordProblem(password) {
  const pw = String(password ?? "");
  if (pw.length < 8) return "口令至少 8 位";
  if (pw.length > 64) return "口令不超过 64 位";
  if (/^(.)\1+$/.test(pw)) return "口令不能是单一重复字符";
  return null;
}

export function newSessionToken() {
  return crypto.randomBytes(24).toString("hex");
}

export function createSession(db, { role, classroomId = null, studentId = null, ttlMs, now = Date.now() }) {
  const token = newSessionToken();
  db.prepare(
    "INSERT INTO sessions (token, role, classroom_id, student_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(token, role, classroomId, studentId, now, now + ttlMs);
  return token;
}

export function getSession(db, token, role, now = Date.now()) {
  if (!token) return null;
  const row = db
    .prepare("SELECT token, role, classroom_id, student_id, expires_at FROM sessions WHERE token = ? AND role = ?")
    .get(token, role);
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    return null;
  }
  return row;
}

export function destroySession(db, token) {
  if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

/** 登录失败限流：同一 IP 60 秒内失败 5 次后暂时拒绝（内存实现即可） */
export class LoginGuard {
  constructor({ max = 5, windowMs = 60000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.map = new Map();
  }

  #entry(ip, now) {
    let e = this.map.get(ip);
    if (!e || now - e.first > this.windowMs) {
      e = { first: now, count: 0 };
      this.map.set(ip, e);
    }
    return e;
  }

  check(ip, now = Date.now()) {
    const e = this.#entry(ip, now);
    return e.count < this.max;
  }

  fail(ip, now = Date.now()) {
    const e = this.#entry(ip, now);
    e.count += 1;
  }

  reset(ip) {
    this.map.delete(ip);
  }
}
