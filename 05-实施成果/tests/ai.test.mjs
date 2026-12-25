import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, setupScenario } from "./helpers.mjs";

const AI_KEY = "test-key-not-a-real-secret";
const BASE = "https://ai.example.test/v1";

function aiConfig(extra = {}) {
  return {
    ai: {
      apiKey: AI_KEY,
      baseUrl: BASE,
      model: "deepseek-chat",
      timeoutMs: 500,
      rateLimitMs: 3000,
      ...extra,
    },
  };
}

function makeMock(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({
      url: String(url),
      method: init.method || "GET",
      headers: init.headers || {},
      body,
      signal: init.signal,
    });
    return handler({ call: calls[calls.length - 1], calls });
  };
  return { fetchImpl, calls };
}

function okResponse(reply = "AI 回答", model = "deepseek-chat") {
  return new Response(
    JSON.stringify({ model, choices: [{ message: { role: "assistant", content: reply } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

test("AI 提问：未配置 ai.apiKey 时状态显示不可用、提问 503 且不发起外部请求", async () => {
  const { fetchImpl, calls } = makeMock(() => {
    throw new Error("未配置时不应调用外部 AI");
  });
  const srv = await startTestServer({ fetchImpl });
  try {
    const { teacher, room, studentA } = await setupScenario(srv.base);
    const state = await studentA.get("/api/student/state");
    assert.equal(state.status, 200);
    assert.equal(state.data.ai.enabled, false);

    const ask = await studentA.post("/api/student/ai", { question: "什么是事务？" });
    assert.equal(ask.status, 503);
    assert.match(ask.data.error, /AI 提问尚未配置/);

    const hist = await studentA.get("/api/student/ai");
    assert.equal(hist.status, 200);
    assert.equal(hist.data.enabled, false);
    assert.deepEqual(hist.data.items, []);

    const t = await teacher.get(`/api/classrooms/${room.id}/ai`);
    assert.equal(t.status, 200);
    assert.equal(t.data.enabled, false);
    assert.deepEqual(t.data.items, []);
    assert.equal(calls.length, 0);
  } finally {
    await srv.close();
  }
});

test("AI 提问：调用兼容 Chat Completions 接口、落库、教师可见、学生互相隔离并同步教师端事件", async () => {
  const { fetchImpl, calls } = makeMock(() => okResponse("事务的 ACID 是原子性、一致性、隔离性、持久性。"));
  const srv = await startTestServer({ config: aiConfig(), fetchImpl });
  try {
    const { teacher, room, studentA, studentB } = await setupScenario(srv.base);
    const q = "数据库事务的 ACID 是什么？";
    const ask = await studentA.post("/api/student/ai", { question: q });
    assert.equal(ask.status, 200);
    assert.equal(ask.data.qa.answer, "事务的 ACID 是原子性、一致性、隔离性、持久性。");
    assert.equal(ask.data.qa.model, "deepseek-chat");
    assert.equal(ask.data.qa.question, q);
    assert.ok(ask.data.qa.id > 0);
    assert.ok(typeof ask.data.qa.latencyMs === "number");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE}/chat/completions`);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers.Authorization, `Bearer ${AI_KEY}`);
    assert.equal(calls[0].body.model, "deepseek-chat");
    assert.equal(calls[0].body.stream, false);
    assert.equal(calls[0].body.messages.length, 2);
    assert.equal(calls[0].body.messages[0].role, "system");
    assert.equal(calls[0].body.messages[1].role, "user");
    assert.equal(calls[0].body.messages[1].content, q);

    const row = srv.db
      .prepare("SELECT q.*, s.student_no FROM ai_qa q JOIN students s ON s.id = q.student_id")
      .get();
    assert.equal(row.student_no, "20260001");
    assert.equal(row.question, q);
    assert.equal(row.model, "deepseek-chat");

    const mine = await studentA.get("/api/student/ai");
    assert.equal(mine.status, 200);
    assert.equal(mine.data.enabled, true);
    assert.equal(mine.data.items.length, 1);
    assert.equal(mine.data.items[0].answer, "事务的 ACID 是原子性、一致性、隔离性、持久性。");

    // 学生 B 看不到学生 A 的提问
    const other = await studentB.get("/api/student/ai");
    assert.deepEqual(other.data.items, []);

    // 教师看到带姓名学号的记录与总数
    const t = await teacher.get(`/api/classrooms/${room.id}/ai`);
    assert.equal(t.status, 200);
    assert.equal(t.data.enabled, true);
    assert.equal(t.data.total, 1);
    assert.equal(t.data.items.length, 1);
    assert.equal(t.data.items[0].studentName, "模拟甲");
    assert.equal(t.data.items[0].studentNo, "20260001");
    assert.equal(t.data.items[0].question, q);

    const ov = await teacher.get(`/api/classrooms/${room.id}/overview`);
    assert.equal(ov.data.counts.aiQuestions, 1);

    // 同步：教师能收到 ai_ask 事件；学生端不接收
    const tSync = (await teacher.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.ok(tSync.events.some((e) => e.kind === "ai_ask"));
    const sSync = (await studentA.get(`/api/classrooms/${room.id}/sync?afterMsg=0&afterEvent=0`)).data;
    assert.ok(!sSync.events.some((e) => e.kind === "ai_ask"));

    // 审计事件记录提问（用于公平审计线索）
    const ev = srv.db.prepare("SELECT * FROM audit_events WHERE kind = 'ai_ask'").get();
    assert.match(ev.detail_json, /20260001/);
  } finally {
    await srv.close();
  }
});

test("AI 提示词：包含进行中题目题干与选项，但不包含答案、解析，并要求不直接给答案", async () => {
  let fakeNow = 1_700_000_000_000;
  const { fetchImpl, calls } = makeMock(() => okResponse());
  const srv = await startTestServer({ config: aiConfig(), fetchImpl, now: () => fakeNow });
  try {
    const { teacher, room, studentA } = await setupScenario(srv.base);
    const created = await teacher.post(`/api/classrooms/${room.id}/questions`, {
      stem: "HTTP 默认端口是哪一个？",
      options: [
        { key: "A", text: "80" },
        { key: "B", text: "443" },
      ],
      answerKey: "B",
      explain: "EXPLAIN-SECRET-TOKEN-777",
    });
    assert.equal(created.status, 200);

    const ask = await studentA.post("/api/student/ai", { question: "这道题应该怎么判断？" });
    assert.equal(ask.status, 200);
    const sys = calls[0].body.messages[0].content;
    assert.match(sys, /HTTP 默认端口是哪一个？/);
    assert.match(sys, /A\. 80/);
    assert.match(sys, /B\. 443/);
    assert.ok(!sys.includes("EXPLAIN-SECRET-TOKEN-777"), "提示词不应包含解析");
    assert.ok(!/正确答案/.test(sys), "提示词不应包含正确答案字段");
    assert.match(sys, /不要直接说出|不要直接给/);
    assert.equal(calls[0].body.messages[1].content, "这道题应该怎么判断？");

    // 收题后该题不再作为“进行中题目”进入上下文
    await teacher.post(`/api/classrooms/${room.id}/questions/${created.data.question.id}/close`);
    fakeNow += 5000;
    const ask2 = await studentA.post("/api/student/ai", { question: "再讲一下端口知识" });
    assert.equal(ask2.status, 200);
    assert.ok(!calls[1].body.messages[0].content.includes("HTTP 默认端口是哪一个？"));
  } finally {
    await srv.close();
  }
});

test("AI 提问：参数校验 400、连续提问限频 429、间隔后恢复且不影响其他学生", async () => {
  let fakeNow = 1_700_000_100_000;
  const { fetchImpl, calls } = makeMock(() => okResponse());
  const srv = await startTestServer({
    config: aiConfig({ rateLimitMs: 3000 }),
    fetchImpl,
    now: () => fakeNow,
  });
  try {
    const { studentA, studentB } = await setupScenario(srv.base);

    const bad = [
      ["", /至少 2 个字/],
      ["   ", /至少 2 个字/],
      ["短", /至少 2 个字/],
      ["字".repeat(301), /不超过 300 字/],
    ];
    for (const [text, re] of bad) {
      const r = await studentA.post("/api/student/ai", { question: text });
      assert.equal(r.status, 400);
      assert.match(r.data.error, re);
    }
    const notText = await studentA.post("/api/student/ai", { question: { bad: 1 } });
    assert.equal(notText.status, 400);
    assert.equal(calls.length, 0);

    const ok = await studentA.post("/api/student/ai", { question: "什么是索引？" });
    assert.equal(ok.status, 200);
    const tooFast = await studentA.post("/api/student/ai", { question: "什么是视图？" });
    assert.equal(tooFast.status, 429);
    assert.match(tooFast.data.error, /提问太快/);
    assert.equal(calls.length, 1);

    fakeNow += 2999;
    const almost = await studentA.post("/api/student/ai", { question: "什么是视图？" });
    assert.equal(almost.status, 429);

    // 另一个学生不受该学生限频影响
    const b = await studentB.post("/api/student/ai", { question: "什么是事务？" });
    assert.equal(b.status, 200);
    assert.equal(calls.length, 2);

    fakeNow += 2;
    const recovered = await studentA.post("/api/student/ai", { question: "什么是视图？" });
    assert.equal(recovered.status, 200);
    assert.equal(calls.length, 3);
  } finally {
    await srv.close();
  }
});

test("AI 提问：课堂结束后拒绝提问且不调用外部服务", async () => {
  const { fetchImpl, calls } = makeMock(() => okResponse());
  const srv = await startTestServer({ config: aiConfig(), fetchImpl });
  try {
    const { teacher, room, studentA } = await setupScenario(srv.base);
    const patched = await teacher.patch(`/api/classrooms/${room.id}`, { status: "closed" });
    assert.equal(patched.status, 200);
    const ask = await studentA.post("/api/student/ai", { question: "课后还能问吗？" });
    assert.equal(ask.status, 403);
    assert.match(ask.data.error, /课堂已结束/);
    assert.equal(calls.length, 0);
  } finally {
    await srv.close();
  }
});

test("AI 服务异常：鉴权失败、限流、5xx、非 JSON、空回答、网络错误与超时都返回中文错误且不泄露密钥", async () => {
  let mode = "401";
  const { fetchImpl, calls } = makeMock(async ({ call }) => {
    if (mode === "401") {
      return new Response(JSON.stringify({ error: { message: `invalid key ${AI_KEY}` } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (mode === "429") {
      return new Response(JSON.stringify({ error: { message: "rate limit upstream-body-marker" } }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (mode === "500") return new Response("upstream boom body-marker", { status: 500 });
    if (mode === "badjson") {
      return new Response("<html>oops body-marker</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    }
    if (mode === "empty") {
      return new Response(JSON.stringify({ choices: [{ message: { content: "   " } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (mode === "network") throw new TypeError("fetch failed body-marker");
    if (mode === "timeout") {
      return await new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(okResponse()), 5000);
        const onAbort = () => {
          clearTimeout(t);
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        };
        if (call.signal) {
          if (call.signal.aborted) onAbort();
          else call.signal.addEventListener("abort", onAbort);
        }
      });
    }
    return okResponse();
  });
  const srv = await startTestServer({
    config: aiConfig({ timeoutMs: 200 }),
    fetchImpl,
    now: () => 1_700_000_200_000,
  });
  try {
    const { studentA } = await setupScenario(srv.base);
    const expectations = [
      ["401", 502, /AI 服务鉴权失败/],
      ["429", 503, /AI 服务当前繁忙/],
      ["500", 502, /HTTP 500/],
      ["badjson", 502, /无法解析/],
      ["empty", 502, /未返回有效回答/],
      ["network", 502, /连接失败/],
      ["timeout", 504, /超时/],
    ];
    for (const [m, status, re] of expectations) {
      mode = m;
      const r = await studentA.post("/api/student/ai", { question: "帮我理解一下这个概念" });
      assert.equal(r.status, status, `${m} 应返回 ${status}，实际 ${r.status}：${JSON.stringify(r.data)}`);
      assert.match(r.data.error, re);
      const raw = JSON.stringify(r.data);
      assert.ok(!raw.includes(AI_KEY), `${m} 响应不应包含 apiKey`);
      assert.ok(!raw.includes("body-marker"), `${m} 响应不应包含上游响应体`);
    }
    assert.equal(calls.length, expectations.length);
    assert.equal(Number(srv.db.prepare("SELECT COUNT(*) AS n FROM ai_qa").get().n), 0);
    assert.equal(Number(srv.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE kind = 'ai_ask'").get().n), 0);

    // 上游恢复后同一学生可以正常提问（失败不写库、不占限频）
    mode = "ok";
    const ok = await studentA.post("/api/student/ai", { question: "正常提问测试" });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.qa.answer, "AI 回答");
  } finally {
    await srv.close();
  }
});

test("AI 接口鉴权边界：未登录、学生访问教师 AI 记录均返回 401", async () => {
  const { fetchImpl, calls } = makeMock(() => okResponse());
  const srv = await startTestServer({ config: aiConfig(), fetchImpl });
  try {
    const { room, studentA } = await setupScenario(srv.base);
    const anon = await fetch(`${srv.base}/api/student/ai`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "未登录提问" }),
    });
    assert.equal(anon.status, 401);

    const anonHist = await fetch(`${srv.base}/api/student/ai`);
    assert.equal(anonHist.status, 401);

    const teacherEndpoint = await studentA.get(`/api/classrooms/${room.id}/ai`);
    assert.equal(teacherEndpoint.status, 401);

    const teacherAskStudent = await studentA.post("/api/student/ai", { question: "跨端调用测试" });
    // 学生 Cookie 可以调用自己的提问接口；这里同时确认不会误用到教师权限
    assert.equal(teacherAskStudent.status, 200);
    assert.equal(calls.length, 1);
  } finally {
    await srv.close();
  }
});
