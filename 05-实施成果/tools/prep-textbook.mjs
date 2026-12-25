/**
 * 生成「在线数字教材 + 教材 PPT」静态资源目录。
 *
 * 用法：
 *   node tools/prep-textbook.mjs [--src <ISAD-main 目录>] [--out <textbook 目录>]
 *
 * 默认从仓库同级的 isad-src/-ISAD-main（课程组发放的 ISAD 教材素材）读取：
 *   html教材/、app.js、style.css、pages/appendix.html、被 HTML/CSS 引用的 media/ 资源、images/ppt/ 全部 PPT 图片（共 917 个文件）
 * 并在目标目录写入 index.json（教材目录 + 教材 PPT 分组），供服务端 `/textbook/index.json` 与前端使用。
 * 只做「复制素材 + 生成清单」，不改动教材正文。
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const TOOLS_DIR = import.meta.dirname;
const ROOT = path.resolve(TOOLS_DIR, ".."); // 05-实施成果
const SRC = path.resolve(argValue("--src", process.env.CLASSFLOW_TEXTBOOK_SRC || path.join(ROOT, "..", "..", "isad-src", "-ISAD-main")));
const OUT = path.resolve(argValue("--out", process.env.CLASSFLOW_TEXTBOOK_OUT || path.join(ROOT, "textbook")));

if (!fs.existsSync(SRC)) {
  console.error("找不到 ISAD 教材素材目录：" + SRC);
  console.error("请用 --src <ISAD-main 目录> 指定，或设置环境变量 CLASSFLOW_TEXTBOOK_SRC。");
  process.exit(1);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

function copyIfExists(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

/* 1) 教材页面、脚本与样式 */
fs.mkdirSync(path.join(OUT, "html教材"), { recursive: true });
for (const name of fs.readdirSync(path.join(SRC, "html教材"))) {
  copyIfExists(path.join(SRC, "html教材", name), path.join(OUT, "html教材", name));
}
copyIfExists(path.join(SRC, "app.js"), path.join(OUT, "app.js"));
copyIfExists(path.join(SRC, "style.css"), path.join(OUT, "style.css"));
copyIfExists(path.join(SRC, "pages", "appendix.html"), path.join(OUT, "pages", "appendix.html"));

/* 2) 收集 HTML / CSS 中引用的 ../images/...、../media/... 等静态资源 */
const refs = new Set();
const htmlRel = fs
  .readdirSync(path.join(OUT, "html教材"))
  .filter((f) => f.endsWith(".html"))
  .map((f) => path.join("html教材", f));
if (fs.existsSync(path.join(OUT, "pages", "appendix.html"))) htmlRel.push(path.join("pages", "appendix.html"));

for (const rel of htmlRel) {
  const text = fs.readFileSync(path.join(OUT, rel), "utf8");
  for (const m of text.matchAll(/(?:src|href)\s*=\s*["']\.\.\/([^"'#?]+)["']/g)) refs.add(m[1]);
  for (const m of text.matchAll(/url\(\s*["']?\.\.\/([^"')#?]+)["']?\s*\)/g)) refs.add(m[1]);
}
const cssText = fs.existsSync(path.join(OUT, "style.css")) ? fs.readFileSync(path.join(OUT, "style.css"), "utf8") : "";
for (const m of cssText.matchAll(/url\(\s*["']?\.?\/?((?:images|media)\/[^"')#?]+)["']?\s*\)/g)) refs.add(m[1]);

let copiedRefs = 0;
let missingRefs = 0;
let bytes = 0;
for (const rel of refs) {
  const from = path.join(SRC, rel);
  if (!fs.existsSync(from) || !fs.statSync(from).isFile()) {
    missingRefs += 1;
    continue;
  }
  const to = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  copiedRefs += 1;
  bytes += fs.statSync(from).size;
}

/* 3) 教材自带 PPT 图片（images/ppt/pXX_NNN.jpg） */
const pptSrc = path.join(SRC, "images", "ppt");
const pptOut = path.join(OUT, "images", "ppt");
fs.mkdirSync(pptOut, { recursive: true });
const pptFiles = fs.existsSync(pptSrc)
  ? fs.readdirSync(pptSrc).filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
  : [];
pptFiles.sort((a, b) => a.localeCompare(b));
let pptBytes = 0;
for (const f of pptFiles) {
  fs.copyFileSync(path.join(pptSrc, f), path.join(pptOut, f));
  pptBytes += fs.statSync(path.join(pptOut, f)).size;
}

const groups = new Map();
for (const f of pptFiles) {
  const m = /^p(\d+)_/i.exec(f);
  const key = m ? `p${m[1]}` : "other";
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(f);
}
const decks = [...groups.entries()]
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([key, list]) => {
    const num = /^p(\d+)$/.exec(key);
    const chapter = num ? Number(num[1]) : null;
    return {
      key,
      chapter,
      title: chapter ? `第 ${chapter} 章 PPT` : "其他课件",
      count: list.length,
      slides: list.map((f) => `/textbook/images/ppt/${encodeURIComponent(f)}`),
    };
  });

/* 4) 教材章节清单（取 <title> 去掉「 · 数字教材」） */
function chapterTitle(rel) {
  try {
    const text = fs.readFileSync(path.join(OUT, rel), "utf8");
    const m = /<title>([^<]*)<\/title>/i.exec(text);
    return (m ? m[1] : "").replace(/\s*·\s*数字教材\s*$/, "").trim() || path.basename(rel, ".html");
  } catch {
    return path.basename(rel, ".html");
  }
}
const BOOK_DIR_URL = `/textbook/${encodeURIComponent("html教材")}`;
const chapters = fs
  .readdirSync(path.join(OUT, "html教材"))
  .filter((f) => /^ch\d+\.html$/.test(f))
  .sort()
  .map((f) => ({
    id: f.replace(/\.html$/, ""),
    title: chapterTitle(path.join("html教材", f)),
    url: `${BOOK_DIR_URL}/${f}`,
  }));

const index = {
  schema: "kemai-textbook/1.0",
  home: `${BOOK_DIR_URL}/index.html`,
  chapters,
  decks,
  totalSlides: pptFiles.length,
};
fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 2) + "\n", "utf8");

const mb = (n) => (n / 1048576).toFixed(1) + " MB";
console.log("教材页面：" + htmlRel.length + " 个 HTML");
console.log("引用素材：复制 " + copiedRefs + " 个，缺失 " + missingRefs + " 个，" + mb(bytes));
console.log("PPT 图片：" + pptFiles.length + " 张，" + decks.length + " 个章节，" + mb(pptBytes));
console.log("教材章节：" + chapters.length + " 章 → " + chapters.map((c) => c.id).join(" / "));
console.log("输出目录：" + OUT);
