import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function sourceFiles() {
  const files = [];
  for (const sub of ["server", "public", "tools"]) {
    const dir = path.join(ROOT, sub);
    if (fs.existsSync(dir)) files.push(...walk(dir));
  }
  files.push(path.join(ROOT, "classflow.config.example.json"), path.join(ROOT, "package.json"));
  return files;
}

test("凭据边界：源码与模板中不存在真实形态的 API Key / GitHub Token / 明文测试口令", () => {
  const patterns = [
    ["DeepSeek/OpenAI 样式 sk-", /sk-[A-Za-z0-9]{20,}/],
    ["GitHub 经典 PAT ghp_", /ghp_[A-Za-z0-9]{20,}/],
    ["GitHub 细粒度 PAT github_pat_", /github_pat_[A-Za-z0-9_]{20,}/],
    ["v1.0 原型明文口令样例", /isad-teacher/],
  ];
  const hits = [];
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, "utf8");
    for (const [name, re] of patterns) {
      if (re.test(text)) hits.push(`${path.relative(ROOT, file)} ← ${name}`);
    }
  }
  assert.deepEqual(hits, [], "命中凭据样式：" + hits.join("; "));
});

test("凭据边界：配置模板中口令哈希 / 仓库 / Token 均为空，.gitignore 排除本机配置与数据", () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, "classflow.config.example.json"), "utf8"));
  assert.equal(example.teacher.passwordHash, "");
  assert.equal(example.archive.token, "");
  assert.equal(example.archive.repo, "");
  assert.ok(Array.isArray(example.moderation.words));
  const gitignore = fs.readFileSync(path.resolve(ROOT, "..", ".gitignore"), "utf8");
  assert.match(gitignore, /classflow\.config\.json/);
  assert.match(gitignore, /05-实施成果\/data/);
});

test("凭据边界：服务端源码的 console 输出不打印口令 / Token 等凭据字段", () => {
  const serverFiles = walk(path.join(ROOT, "server")).filter((f) => f.endsWith(".mjs"));
  const offenders = [];
  for (const file of serverFiles) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!/console\.(log|info|warn|error)/.test(line)) return;
      if (/passwordHash|apiKey|archive\?\.token|\.token\b|teacherCfg|config\.teacher/.test(line)) {
        offenders.push(`${path.basename(file)}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], "控制台输出包含凭据字段：" + offenders.join(" | "));
});

test("凭据边界：前端源码中不存在本地文件路径、真实域名凭据或硬编码口令", () => {
  const publicFiles = walk(path.join(ROOT, "public")).filter((f) => /\.(mjs|html)$/.test(f));
  for (const file of publicFiles) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/E:\\\\|E:\//.test(text), `${file} 不应包含本机绝对路径`);
    assert.ok(!/password\s*=\s*["'][^"']{6,}["']/.test(text), `${file} 不应硬编码口令`);
    assert.ok(!/ghp_|sk-[A-Za-z0-9]{20,}/.test(text), `${file} 不应包含凭据`);
  }
});
