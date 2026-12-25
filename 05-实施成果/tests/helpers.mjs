import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { openDb } from "../server/db.mjs";
import { hashPassword } from "../server/auth.mjs";

export const TEST_PASSWORD = "Demo-Passw0rd-2026";

export async function startTestServer({ config: configOverride = {}, fetchImpl, now } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kemai-test-"));
  const db = openDb(":memory:");
  const config = {
    server: { port: 0, host: "127.0.0.1" },
    teacher: { passwordHash: hashPassword(TEST_PASSWORD) },
    archive: { repo: "", branch: "main", token: "" },
    cloud: { provider: "local" },
    moderation: { words: ["代考", "代写", "加微信", "刷单", "答案出售"], rateLimitMs: 0, quickAnswerMs: 1500 },
    ...configOverride,
  };
  const app = createApp({
    db,
    config,
    rootDir: path.resolve(import.meta.dirname, ".."),
    dataDir,
    fetchImpl,
    now,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    db,
    dataDir,
    config,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** 带 Cookie Jar 的最小 HTTP 客户端，用于集成测试 */
export class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  async raw(method, pathname, body) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.cookies.size) {
      headers.Cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    const res = await fetch(this.base + pathname, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      const k = pair.slice(0, i);
      const v = pair.slice(i + 1);
      if (!v || /Max-Age=0/i.test(c)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    return res;
  }

  async req(method, pathname, body) {
    const res = await this.raw(method, pathname, body);
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("application/json") ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  }

  get(p) {
    return this.req("GET", p);
  }
  post(p, b = {}) {
    return this.req("POST", p, b);
  }
  patch(p, b = {}) {
    return this.req("PATCH", p, b);
  }
}

export async function loginTeacher(base) {
  const c = new Client(base);
  const r = await c.post("/api/auth/login", { password: TEST_PASSWORD });
  if (r.status !== 200) throw new Error("教师登录失败：" + JSON.stringify(r.data));
  return c;
}

export const SAMPLE_ROSTER = [
  "学号,姓名,专业",
  "20260001,模拟甲,信息管理与信息系统",
  "20260002,模拟乙,档案学",
  "20260003,模拟丙", // 专业缺省
].join("\n");

/** 建立「教师 + 课堂 + 两名学生」的标准测试场景 */
export async function setupScenario(base, { roster = SAMPLE_ROSTER } = {}) {
  const teacher = await loginTeacher(base);
  const created = await teacher.post("/api/classrooms", { title: "信息系统 第 3 章" });
  if (created.status !== 200) throw new Error("建课失败：" + JSON.stringify(created.data));
  const room = created.data.classroom;
  const imported = await teacher.post(`/api/classrooms/${room.id}/roster/import`, { text: roster });
  if (imported.status !== 200) throw new Error("导入名单失败：" + JSON.stringify(imported.data));

  const studentA = new Client(base);
  const studentB = new Client(base);
  const joinA = await studentA.post("/api/join", {
    code: room.code,
    studentNo: "20260001",
    name: "模拟甲",
    deviceFp: "dev-same-fp-001",
  });
  const joinB = await studentB.post("/api/join", {
    code: room.code,
    studentNo: "20260002",
    name: "模拟乙",
    deviceFp: "dev-same-fp-001",
  });
  if (joinA.status !== 200 || joinB.status !== 200) {
    throw new Error("学生加入失败：" + JSON.stringify([joinA.data, joinB.data]));
  }
  return { teacher, room, studentA, studentB, roster: imported.data };
}

export function todayDirName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
