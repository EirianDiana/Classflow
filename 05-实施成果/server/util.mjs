import crypto from "node:crypto";

/** 业务错误：带 HTTP 状态码与面向用户的中文提示 */
export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AppError";
    this.status = status;
  }
}

export function nowMs() {
  return Date.now();
}

export function uid(prefix = "") {
  return prefix + crypto.randomBytes(8).toString("hex");
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** CSV 字段转义：包含逗号、引号、换行时加双引号，内部引号翻倍 */
export function csvCell(value) {
  const s = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** 由二维数组生成 CSV 文本（CRLF 换行） */
export function toCsv(rows) {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** 脱敏文本中的长数字串（≥6 位），用于公开快照 */
export function maskDigits(text, minLen = 6) {
  const re = new RegExp("\\d{" + minLen + ",}", "g");
  return String(text ?? "").replace(re, "[数字]");
}

/** 将毫秒时间戳格式化为本地日期时间字符串（CSV 可读） */
export function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
