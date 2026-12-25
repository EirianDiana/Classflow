import { uid } from "./util.mjs";
import { tx } from "./db.mjs";

/**
 * 名单导入健壮性（A1）：
 * 1) 重复学号检测（文件内重复 + 与已入库名单重复）并跳过；
 * 2) 学号格式非法（非 8–12 位数字）给出原始行号与原因；
 * 3) 专业为空时填充「未填写」并在结果中标注 defaulted；
 * 4) 导入汇总返回「成功 N 行 / 跳过 M 行」。
 *
 * 支持分隔符：英文逗号、中文逗号、制表符（CSV 粘贴 / Excel 复制），无分隔符时退回空白切分。
 */
const ID_RE = /^\d{8,12}$/;
const HEADER_RE = /^(学号|student_?no|studentno|id)$/i;

export function parseRosterText(text, { existingNos = new Set() } = {}) {
  const rawLines = String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const accepted = [];
  const skipped = [];
  const warnings = [];
  const seenInFile = new Map(); // 学号 -> 首次出现的行号
  let headerChecked = false;
  let dataRows = 0;

  rawLines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (!line) return;

    let fields = splitFields(line);
    if (!headerChecked) {
      headerChecked = true;
      if (fields.length >= 2 && HEADER_RE.test(fields[0])) {
        return; // 表头行不计入统计
      }
    }
    dataRows += 1;

    if (fields.length < 2) {
      skipped.push({
        line: lineNo,
        raw: line,
        code: "BAD_COLUMNS",
        message: `第 ${lineNo} 行：字段不足（至少需要「学号,姓名[,专业]」），已跳过`,
      });
      return;
    }
    const [studentNo, name, majorRaw = ""] = fields;
    if (!ID_RE.test(studentNo)) {
      skipped.push({
        line: lineNo,
        raw: line,
        code: "BAD_ID",
        message: `第 ${lineNo} 行：学号“${studentNo || "空"}”不是 8–12 位数字，已跳过`,
      });
      return;
    }
    if (!name) {
      skipped.push({
        line: lineNo,
        raw: line,
        code: "BAD_NAME",
        message: `第 ${lineNo} 行：姓名为空，已跳过`,
      });
      return;
    }
    if (existingNos.has(studentNo)) {
      skipped.push({
        line: lineNo,
        raw: line,
        code: "DUPLICATE_EXISTING",
        message: `第 ${lineNo} 行：学号 ${studentNo} 已在名单中，已跳过`,
      });
      return;
    }
    if (seenInFile.has(studentNo)) {
      skipped.push({
        line: lineNo,
        raw: line,
        code: "DUPLICATE_IN_FILE",
        message: `第 ${lineNo} 行：学号 ${studentNo} 与第 ${seenInFile.get(studentNo)} 行重复，已跳过`,
      });
      return;
    }

    let major = majorRaw.trim();
    let defaulted = false;
    if (!major) {
      major = "未填写";
      defaulted = true;
      warnings.push({
        line: lineNo,
        raw: line,
        code: "DEFAULT_MAJOR",
        message: `第 ${lineNo} 行：专业为空，已标记为「未填写」`,
      });
    }
    seenInFile.set(studentNo, lineNo);
    accepted.push({ line: lineNo, studentNo, name, major, defaulted });
  });

  return {
    accepted,
    skipped,
    warnings,
    summary: {
      total: dataRows,
      ok: accepted.length,
      skipped: skipped.length,
      warnings: warnings.length,
      text: `成功 ${accepted.length} 行 / 跳过 ${skipped.length} 行`,
    },
  };
}

/** 拆分一行为字段数组；支持引号包裹的 CSV */
export function splitFields(line) {
  if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === "," || ch === "，") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  if (out.length === 1) return line.trim().split(/\s+/).filter(Boolean);
  return out;
}

/** 预览：不写库，返回校验结果（含与已入库名单的重复判断） */
export function previewRoster(db, classroomId, text) {
  const existingRows = db.prepare("SELECT student_no FROM students WHERE classroom_id = ?").all(classroomId);
  const existingNos = new Set(existingRows.map((r) => r.student_no));
  return parseRosterText(text, { existingNos });
}

/** 确认导入：只写入 accepted 行，并在 import_batches 记录汇总；返回导入批次信息 */
export function importRoster(db, classroomId, text, now = Date.now()) {
  const result = previewRoster(db, classroomId, text);
  let batchId = null;
  if (result.accepted.length > 0) {
    batchId = tx(db, () => {
      const ins = db.prepare(
        "INSERT INTO students (id, classroom_id, student_no, name, major, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      );
      for (const r of result.accepted) {
        ins.run(uid("stu_"), classroomId, r.studentNo, r.name, r.major, now);
      }
      const info = db
        .prepare(
          "INSERT INTO import_batches (classroom_id, ok_count, skipped_count, issues_json, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(
          classroomId,
          result.accepted.length,
          result.skipped.length,
          JSON.stringify({ skipped: result.skipped, warnings: result.warnings }),
          now
        );
      return Number(info.lastInsertRowid);
    });
  }
  return { ...result, batchId };
}
