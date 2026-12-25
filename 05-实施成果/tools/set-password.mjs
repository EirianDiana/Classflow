import fs from "node:fs";
import path from "node:path";
import { hashPassword, passwordProblem } from "../server/auth.mjs";

/**
 * 设置教师口令：node tools/set-password.mjs -- <口令>
 * 只把 scrypt 哈希写入 classflow.config.json，明文不落盘、不回显。
 */
const ROOT = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const idx = args.indexOf("--");
const password = idx >= 0 ? args[idx + 1] : args[0];
if (!password) {
  console.error("用法：node tools/set-password.mjs -- <新口令>（至少 8 位）");
  process.exit(1);
}
const problem = passwordProblem(password);
if (problem) {
  console.error("口令不符合要求：" + problem);
  process.exit(1);
}
const file = path.join(ROOT, "classflow.config.json");
if (!fs.existsSync(file)) {
  fs.copyFileSync(path.join(ROOT, "classflow.config.example.json"), file);
}
const config = JSON.parse(fs.readFileSync(file, "utf8"));
config.teacher = { ...(config.teacher || {}), passwordHash: hashPassword(password) };
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
console.log("教师口令哈希已写入 classflow.config.json；重启课堂服务后生效。");
