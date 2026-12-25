import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startTestServer } from "./helpers.mjs";
import { createTextbook } from "../server/textbook.mjs";
import { AppError } from "../server/util.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BOOK_HOME = `/textbook/${encodeURIComponent("html教材")}/index.html`;
const CH01 = `/textbook/${encodeURIComponent("html教材")}/ch01.html`;

test("教材索引：/textbook/index.json 返回教材章节与教材 PPT 分组", async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(srv.base + "/textbook/index.json");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/json/);
    const data = await res.json();
    assert.equal(data.schema, "kemai-textbook/1.0");
    assert.equal(data.home, BOOK_HOME);
    assert.equal(data.chapters.length, 9);
    assert.deepEqual(
      data.chapters.map((c) => c.id),
      ["ch01", "ch02", "ch03", "ch04", "ch05", "ch06", "ch07", "ch08", "ch09"]
    );
    assert.match(data.chapters[0].title, /^第1章 /);
    assert.equal(data.chapters[0].url, CH01);
    assert.ok(data.decks.length >= 9, "教材 PPT 分组应覆盖教材章节");
    assert.equal(data.decks[0].key, "p01");
    assert.equal(data.decks[0].chapter, 1);
    assert.match(data.decks[0].title, /第 1 章/);
    const total = data.decks.reduce((n, d) => n + d.count, 0);
    assert.equal(total, data.totalSlides);
    assert.ok(data.totalSlides > 0);
    for (const deck of data.decks) {
      assert.equal(deck.slides.length, deck.count);
      for (const s of deck.slides) assert.match(s, /^\/textbook\/images\/ppt\/p\d+_\d+\.(jpg|png|webp)$/i);
    }
    // 章节顺序按 p01、p02… 递增
    const keys = data.decks.map((d) => d.key);
    assert.deepEqual(keys, keys.slice().sort());
  } finally {
    await srv.close();
  }
});

test("教材资源：/textbook 跳转到教材目录页，章节页、样式、脚本与 PPT 图片可离线访问且 MIME 正确", async () => {
  const srv = await startTestServer();
  try {
    const redirect = await fetch(srv.base + "/textbook", { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), BOOK_HOME);

    const home = await fetch(srv.base + BOOK_HOME);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type"), /text\/html/);
    const homeHtml = await home.text();
    assert.match(homeHtml, /数字教材/);
    assert.match(homeHtml, /ch01\.html/);

    const ch = await fetch(srv.base + CH01);
    assert.equal(ch.status, 200);
    const chHtml = await ch.text();
    assert.match(chHtml, /\.\.\/style\.css/);

    const css = await fetch(srv.base + "/textbook/style.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type"), /text\/css/);
    assert.match(css.headers.get("cache-control"), /max-age=3600/);

    const appJs = await fetch(srv.base + "/textbook/app.js");
    assert.equal(appJs.status, 200);
    assert.match(appJs.headers.get("content-type"), /javascript/);

    const index = await (await fetch(srv.base + "/textbook/index.json")).json();
    const firstSlide = index.decks[0].slides[0];
    const img = await fetch(srv.base + firstSlide);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/jpeg");
    const buf = Buffer.from(await img.arrayBuffer());
    assert.ok(buf.length > 1000, "PPT 图片应有实际内容");
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
  } finally {
    await srv.close();
  }
});

test("教材安全：路径穿越（%2e%2e、反斜杠、编码斜杠）被拒绝且不泄露教材目录外文件", async () => {
  const srv = await startTestServer();
  try {
    const attempts = [
      "/textbook/%2e%2e/%2e%2e/package.json",
      "/textbook/%2e%2e/%2e%2e/classflow.config.example.json",
      "/textbook/..%5c..%5cpackage.json",
      "/textbook/%2e%2e%2f%2e%2e%2fserver%2fapp.mjs",
      "/textbook/html%E6%95%99%E6%9D%90/%2e%2e%2f%2e%2e%2fserver/app.mjs",
      "/textbook/%2e%2e/%2e%2e/%2e%2e/isad-src",
    ];
    for (const p of attempts) {
      const res = await fetch(srv.base + p);
      const text = await res.text();
      assert.ok([400, 403, 404].includes(res.status), `${p} 应被拒绝，实际 ${res.status}`);
      assert.ok(!text.includes("createApp"), `${p} 不应返回服务端源码`);
      assert.ok(!text.includes('"scripts"'), `${p} 不应返回 package.json`);
      assert.ok(!text.includes("passwordHash"), `${p} 不应返回配置字段`);
    }
    const direct = await fetch(srv.base + "/textbook/..%5c..%5cpackage.json");
    assert.equal(direct.status, 403);
    assert.match(await direct.text(), /禁止访问教材目录外的文件/);

    // URL 规范化后跳出 /textbook 前缀的请求落到 public 静态目录，同样不可达
    const escaped = await fetch(srv.base + "/textbook/../server/app.mjs");
    assert.equal(escaped.status, 404);

    const missing = await fetch(srv.base + "/textbook/images/ppt/not-exist.jpg");
    assert.equal(missing.status, 404);
    const asDir = await fetch(srv.base + `/textbook/${encodeURIComponent("html教材")}/`);
    assert.equal(asDir.status, 404);

    const post = await fetch(srv.base + "/textbook/index.json", { method: "POST" });
    assert.equal(post.status, 405);
  } finally {
    await srv.close();
  }
});

test("教材安全：createTextbook 缺少资源目录时不抛异常，越界解析抛 403", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "kemai-book-"));
  try {
    const tb = createTextbook({ rootDir: empty });
    assert.equal(tb.exists(), false);
    const idx = tb.index();
    assert.deepEqual(idx.chapters, []);
    assert.deepEqual(idx.decks, []);
    assert.equal(idx.totalSlides, 0);
    assert.throws(() => tb.resolve("../package.json"), (e) => e instanceof AppError && e.status === 403);
    assert.throws(() => tb.resolve("..\\..\\server\\app.mjs"), (e) => e instanceof AppError && e.status === 403);
    assert.equal(tb.resolve("not-found.html"), null);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("页面结构：教师端含 9 个分区（新增课件放映/教材阅读），学生端含 6 个底部标签（新增教材）及配套控件", () => {
  const teacher = fs.readFileSync(path.join(ROOT, "public", "teacher.html"), "utf8");
  const student = fs.readFileSync(path.join(ROOT, "public", "student.html"), "utf8");
  for (const id of ["sec-slides", "sec-book", "slideChapter", "btnSlideLoad", "slideFiles", "slideStage", "slidePageInfo", "btnSlidePrev", "btnSlideNext", "btnSlideFull", "bookChapter", "btnBookOpen", "btnBookHome", "bookFrame"]) {
    assert.ok(teacher.includes(`id="${id}"`), `teacher.html 缺少 #${id}`);
  }
  assert.equal((teacher.match(/class="nav-item[^"]*" data-sec="/g) || []).length, 9);
  for (const sec of ["overview", "roster", "interact", "slides", "book", "ai", "rollcall", "archive", "audit"]) {
    assert.ok(teacher.includes(`data-sec="${sec}"`), `侧栏缺少 ${sec}`);
  }
  assert.ok(teacher.includes('data-sec="slides"') && teacher.indexOf('data-sec="slides"') < teacher.indexOf('data-sec="book"'));
  for (const id of ["tab-book", "sBookChapter", "sBookOpen", "sBookHome", "sBookFrame"]) {
    assert.ok(student.includes(`id="${id}"`), `student.html 缺少 #${id}`);
  }
  assert.equal((student.match(/class="stu-tab[^"]*" data-tab="/g) || []).length, 6);
  for (const tab of ["danmaku", "answer", "book", "rollcall", "ai", "attend"]) {
    assert.ok(student.includes(`data-tab="${tab}"`), `底部标签缺少 ${tab}`);
  }
});
