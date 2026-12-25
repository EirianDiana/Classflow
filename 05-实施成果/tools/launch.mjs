import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { hashPassword, passwordProblem } from "../server/auth.mjs";

/**
 * 一键启动引导：
 * 1. 没有 classflow.config.json 时由模板生成；
 * 2. 没有教师口令哈希时在终端提示设置（只保存 scrypt 哈希）；
 * 3. 默认打开浏览器并启动服务。
 */
const ROOT = path.resolve(import.meta.dirname, "..");
const file = path.join(ROOT, "classflow.config.json");
if (!fs.existsSync(file)) {
  fs.copyFileSync(path.join(ROOT, "classflow.config.example.json"), file);
  console.log("首次运行：已由模板生成 classflow.config.json。");
}
const config = JSON.parse(fs.readFileSync(file, "utf8"));

if (!config.teacher?.passwordHash) {
  console.log("尚未设置教师口令。");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let done = false;
  for (let i = 0; i < 5 && !done; i += 1) {
    const pwd = (await rl.question("请设置教师口令（至少 8 位，建议字母与数字组合，不能是同一字符重复）：")).trim();
    const problem = passwordProblem(pwd);
    if (problem) {
      console.log("不符合要求：" + problem);
      continue;
    }
    config.teacher = { ...(config.teacher || {}), passwordHash: hashPassword(pwd) };
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", "utf8");
    done = true;
  }
  rl.close();
  if (!done) {
    console.error("未设置有效口令，已退出。可稍后运行：node tools/set-password.mjs -- <口令>");
    process.exit(1);
  }
  console.log("教师口令已写入 classflow.config.json（仅保存哈希，不保存明文）。");
}

if (process.env.OPEN_BROWSER === undefined) process.env.OPEN_BROWSER = "1";
await import("../server/main.mjs");
