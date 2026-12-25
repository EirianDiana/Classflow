import test from "node:test";
import assert from "node:assert/strict";
import { hashPassword, passwordProblem, verifyPassword } from "../server/auth.mjs";
import { startTestServer, Client, TEST_PASSWORD } from "./helpers.mjs";

test("A3 口令哈希：scrypt 不可逆格式、正确/错误/畸形哈希校验", () => {
  const hash = hashPassword("Demo-Passw0rd-2026");
  assert.match(hash, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!hash.includes("Demo-Passw0rd-2026"), "哈希中不应包含明文口令");
  assert.equal(verifyPassword("Demo-Passw0rd-2026", hash), true);
  assert.equal(verifyPassword("wrong-password", hash), false);
  assert.equal(verifyPassword("anything", "not-a-hash"), false);
  assert.equal(verifyPassword("anything", ""), false);
  assert.equal(passwordProblem("1234567"), "口令至少 8 位");
  assert.equal(passwordProblem("aaaaaaaa"), "口令不能是单一重复字符");
  assert.equal(passwordProblem("Demo-Passw0rd-2026"), null);
});

test("A3 登录：错误口令 401，连续失败 5 次后 429，登录成功签发 HttpOnly 会话 Cookie", async () => {
  const srv = await startTestServer();
  try {
    const c = new Client(srv.base);
    const bad = await c.post("/api/auth/login", { password: "wrong-pass-1" });
    assert.equal(bad.status, 401);
    assert.equal(bad.data.error, "教师口令不正确");

    for (let i = 0; i < 4; i++) {
      const r = await c.post("/api/auth/login", { password: "wrong-pass-" + i });
      assert.equal(r.status, 401);
    }
    const limited = await c.post("/api/auth/login", { password: TEST_PASSWORD });
    assert.equal(limited.status, 429, "5 次失败后应触发限流");
    assert.match(limited.data.error, /尝试次数过多/);

    // 换一个来源无法直接模拟 IP，但限流上限已生效即满足 A3 要求；直接新建服务验证成功路径
    const srv2 = await startTestServer();
    try {
      const ok = new Client(srv2.base);
      const res = await ok.post("/api/auth/login", { password: TEST_PASSWORD });
      assert.equal(res.status, 200);
      assert.equal(res.data.role, "teacher");
      const setCookie = res.headers.get("set-cookie") || "";
      assert.match(setCookie, /cf_teacher=/);
      assert.match(setCookie, /HttpOnly/);
      assert.ok(!setCookie.includes(TEST_PASSWORD), "Cookie 不应包含明文口令");
      const me = await ok.get("/api/auth/me");
      assert.equal(me.data.role, "teacher");
      const out = await ok.post("/api/auth/logout");
      assert.equal(out.status, 200);
      const me2 = await ok.get("/api/auth/me");
      assert.equal(me2.data.role, null);
    } finally {
      await srv2.close();
    }
  } finally {
    await srv.close();
  }
});

test("A3 鉴权边界：未登录访问教师接口 401，学生 Cookie 不能访问教师接口", async () => {
  const srv = await startTestServer();
  try {
    const anon = new Client(srv.base);
    const r = await anon.get("/api/classrooms");
    assert.equal(r.status, 401);
    assert.match(r.data.error, /请先登录教师工作台/);

    // 学生 join 后带 cf_student Cookie 访问教师接口仍应 401
    const teacher = new Client(srv.base);
    await teacher.post("/api/auth/login", { password: TEST_PASSWORD });
    const room = (await teacher.post("/api/classrooms", { title: "测试课堂" })).data.classroom;
    await teacher.post(`/api/classrooms/${room.id}/roster/import`, { text: "20260001,甲,信管" });
    const stu = new Client(srv.base);
    const join = await stu.post("/api/join", { code: room.code, studentNo: "20260001", name: "甲" });
    assert.equal(join.status, 200);
    const blocked = await stu.get(`/api/classrooms/${room.id}/roster`);
    assert.equal(blocked.status, 401);
  } finally {
    await srv.close();
  }
});

test("A3 配置缺失：未设置教师口令哈希时登录返回 503 且不泄露细节", async () => {
  const srv = await startTestServer({ config: { teacher: { passwordHash: "" } } });
  try {
    const c = new Client(srv.base);
    const r = await c.post("/api/auth/login", { password: "whatever-123" });
    assert.equal(r.status, 503);
    assert.match(r.data.error, /教师口令尚未配置/);
  } finally {
    await srv.close();
  }
});
