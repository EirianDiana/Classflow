import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startTestServer, setupScenario } from "./helpers.mjs";
import { buildSnapshot, maskStudentNo, pseudoId, sanitizeContent } from "../server/archive.mjs";

test("A5 快照：脱敏函数与摘要确定性，数据变化后 digest 改变", async () => {
  const srv = await startTestServer();
  try {
    const { teacher, room, studentA } = await setupScenario(srv.base);
    assert.match(pseudoId(room.id, "20260001"), /^stu_[0-9a-f]{10}$/);
    assert.equal(pseudoId(room.id, "20260001"), pseudoId(room.id, "20260001"));
    assert.notEqual(pseudoId(room.id, "20260001"), pseudoId(room.id, "20260002"));
    assert.equal(maskStudentNo("20260001"), "******01");
    assert.equal(maskStudentNo("123456789012"), "**********12");
    assert.equal(sanitizeContent("电话 13800138000，谢谢"), "电话 [数字]，谢谢");
    assert.ok(sanitizeContent("长".repeat(120)).length <= 80);

    const now = 1_760_000_000_000;
    const snap1 = buildSnapshot(srv.db, { roomId: room.id, now });
    const snap2 = buildSnapshot(srv.db, { roomId: room.id, now });
    assert.equal(snap1.digest, snap2.digest);
    assert.deepEqual(Object.keys(snap1.files).sort(), [
      "answers.csv",
      "manifest.json",
      "messages.csv",
      "questions.csv",
      "rollcalls.csv",
      "roster.csv",
      "summary.csv",
    ]);
    assert.equal(snap1.dataFiles["roster.csv"].includes("模拟甲"), false);

    await studentA.post("/api/student/messages", { content: "新弹幕" });
    const snap3 = buildSnapshot(srv.db, { roomId: room.id, now });
    assert.notEqual(snap3.digest, snap1.digest, "新增数据后摘要必须变化");
  } finally {
    await srv.close();
  }
});

function makeGithubMock({ conflictPatches = 0 } = {}) {
  const calls = [];
  let patches = 0;
  const json = (status, obj) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || "GET";
    const u = new URL(url);
    calls.push({ method, path: u.pathname, headers: opts.headers, body: opts.body });
    const p = u.pathname.replace("/repos/testowner/testrepo", "");
    if (method === "GET" && p === "/git/ref/heads/main") return json(200, { object: { sha: "head-sha-1" } });
    if (method === "GET" && p.startsWith("/git/commits/")) return json(200, { sha: "head-sha-1", tree: { sha: "tree-base" } });
    if (method === "POST" && p === "/git/blobs") return json(201, { sha: `blob-${calls.length}` });
    if (method === "POST" && p === "/git/trees") {
      const body = JSON.parse(opts.body);
      assert.equal(body.base_tree, "tree-base");
      assert.ok(body.tree.length >= 7, "一次提交应包含 7 个快照文件");
      return json(201, { sha: `tree-new-${calls.length}` });
    }
    if (method === "POST" && p === "/git/commits") {
      const body = JSON.parse(opts.body);
      assert.deepEqual(body.parents, ["head-sha-1"]);
      assert.match(body.message, /^chore\(archive\): 课堂快照 /);
      return json(201, { sha: `commit-${calls.length}` });
    }
    if (method === "PATCH" && p === "/git/refs/heads/main") {
      patches += 1;
      if (patches <= conflictPatches) return json(422, { message: "Update is not a fast forward" });
      const body = JSON.parse(opts.body);
      assert.equal(body.force, false);
      return json(200, { object: { sha: body.sha } });
    }
    return json(404, { message: `unexpected ${method} ${p}` });
  };
  return {
    fetchImpl,
    calls,
    get patches() {
      return patches;
    },
  };
}

const ARCHIVE_CONFIG = { archive: { repo: "testowner/testrepo", branch: "main", token: "tok-test" } };

test("A5 推送：经 Git Data API 单次提交推送 7 个快照文件，数据无变化时不重复推送", async () => {
  const mock = makeGithubMock();
  const srv = await startTestServer({ config: ARCHIVE_CONFIG, fetchImpl: mock.fetchImpl });
  try {
    const { teacher, room, studentA } = await setupScenario(srv.base);
    await studentA.post("/api/student/messages", { content: "第一条弹幕" });

    const r1 = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r1.status, 200);
    assert.equal(r1.data.pushed, true);
    assert.equal(r1.data.status, "pushed");
    assert.match(r1.data.commitSha, /^commit-/);
    assert.match(r1.data.commitUrl, /^https:\/\/github\.com\/testowner\/testrepo\/commit\//);
    const callsAfterFirst = mock.calls.length;
    assert.ok(mock.calls.some((c) => c.method === "POST" && c.path.endsWith("/git/blobs")));
    assert.ok(mock.calls.every((c) => c.headers.Authorization === "Bearer tok-test"));
    assert.ok(mock.calls.some((c) => c.method === "PATCH" && JSON.parse(c.body).force === false));

    // 数据无变化：不调用 GitHub，直接返回 unchanged
    const r2 = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r2.status, 200);
    assert.equal(r2.data.pushed, false);
    assert.equal(r2.data.status, "unchanged");
    assert.equal(r2.data.message, "数据无变化，未重复推送");
    assert.equal(mock.calls.length, callsAfterFirst, "无变化时不应再请求 GitHub");

    // 新增数据后应产生新提交
    await studentA.post("/api/student/messages", { content: "第二条弹幕" });
    const r3 = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r3.status, 200);
    assert.equal(r3.data.pushed, true);
    assert.ok(mock.calls.length > callsAfterFirst);
    assert.notEqual(r3.data.digest, r1.data.digest);

    const jobs = (await teacher.get(`/api/classrooms/${room.id}/archive/jobs`)).data.jobs;
    assert.equal(jobs.filter((j) => j.status === "pushed").length, 2);
    assert.equal(jobs.filter((j) => j.status === "unchanged").length, 1);
  } finally {
    await srv.close();
  }
});

test("A5 推送重试：分支更新冲突（422 fast-forward）时重取 HEAD 重试成功", async () => {
  const mock = makeGithubMock({ conflictPatches: 1 });
  const srv = await startTestServer({ config: ARCHIVE_CONFIG, fetchImpl: mock.fetchImpl });
  try {
    const { teacher, room } = await setupScenario(srv.base);
    const r = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r.status, 200);
    assert.equal(r.data.pushed, true);
    assert.equal(r.data.attempts, 2, "第一次 422 冲突后应重试一次成功");
    assert.equal(mock.patches, 2);
    const refGets = mock.calls.filter((c) => c.method === "GET" && c.path.endsWith("/git/ref/heads/main"));
    assert.equal(refGets.length, 2, "重试时应重新读取分支 HEAD");
  } finally {
    await srv.close();
  }
});

test("A5 推送失败：连续 3 次冲突后返回 502 中文原因、记录失败作业且本地快照仍保留", async () => {
  const mock = makeGithubMock({ conflictPatches: 99 });
  const srv = await startTestServer({ config: ARCHIVE_CONFIG, fetchImpl: mock.fetchImpl });
  try {
    const { teacher, room } = await setupScenario(srv.base);
    const r = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r.status, 502);
    assert.match(r.data.error, /^推送失败：/);
    assert.match(r.data.error, /本地快照已保存到/);
    assert.equal(mock.patches, 3, "最多尝试 3 次");

    const jobs = (await teacher.get(`/api/classrooms/${room.id}/archive/jobs`)).data.jobs;
    assert.equal(jobs[0].status, "failed");

    // 本地快照仍然存在
    const dirName = jobs[0].dirName;
    const [dateCode, stamp] = dirName.split("/");
    const files = fs.readdirSync(path.join(srv.dataDir, "snapshots", dateCode, stamp)).sort();
    assert.equal(files.length, 7);
  } finally {
    await srv.close();
  }
});

test("A5 未配置归档仓库或 Token：推送返回 400 中文提示，不发起任何网络请求", async () => {
  let called = 0;
  const srv = await startTestServer({
    fetchImpl: async () => {
      called++;
      throw new Error("不应发起请求");
    },
  });
  try {
    const { teacher, room } = await setupScenario(srv.base);
    const r = await teacher.post(`/api/classrooms/${room.id}/archive/push`);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /未配置 GitHub 归档仓库或 Token/);
    assert.equal(called, 0);
  } finally {
    await srv.close();
  }
});
