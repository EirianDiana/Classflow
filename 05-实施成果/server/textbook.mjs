import fs from "node:fs";
import path from "node:path";
import { AppError } from "./util.mjs";

/**
 * 在线数字教材与教材 PPT 静态资源的只读访问层。
 * 资源目录：<05-实施成果>/textbook（由 tools/prep-textbook.mjs 生成，可随仓库分发，离线可用）。
 *  - index()       读取 textbook/index.json（教材章节清单 + 教材 PPT 分组），读不到时返回空清单
 *  - resolve(rel)  把 /textbook/ 之后的相对路径解析为目录内文件：
 *                  越出 textbook 目录（含 %2e%2e、反斜杠等写法）抛 403；不存在或目录返回 null
 */
export function createTextbook({ rootDir }) {
  const root = path.resolve(rootDir, "textbook");
  let indexCache = null;

  function exists() {
    try {
      return fs.statSync(path.join(root, "html教材")).isDirectory();
    } catch {
      return false;
    }
  }

  function index() {
    if (indexCache) return indexCache;
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8"));
    } catch {
      data = null;
    }
    if (!data || typeof data !== "object") {
      data = { schema: "kemai-textbook/1.0", home: "/textbook/html教材/index.html", chapters: [], decks: [], totalSlides: 0 };
    }
    indexCache = {
      schema: data.schema || "kemai-textbook/1.0",
      home: data.home || "/textbook/html教材/index.html",
      chapters: Array.isArray(data.chapters) ? data.chapters : [],
      decks: Array.isArray(data.decks) ? data.decks : [],
      totalSlides: Number(data.totalSlides) || 0,
    };
    return indexCache;
  }

  function resolve(rel) {
    let decoded;
    try {
      decoded = decodeURIComponent(String(rel || ""));
    } catch {
      throw new AppError(400, "教材资源路径无效");
    }
    if (decoded.includes("\0")) throw new AppError(403, "禁止访问教材目录外的文件");
    const full = path.resolve(root, decoded.replace(/\\/g, "/"));
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new AppError(403, "禁止访问教材目录外的文件");
    }
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    return full;
  }

  return { root, exists, index, resolve };
}
