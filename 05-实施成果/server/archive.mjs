import fs from "node:fs";
import path from "node:path";
import { AppError, sha256Hex, toCsv, maskDigits, sleep, fmtTime } from "./util.mjs";

/**
 * 过程化课堂数据入仓（A5 / 方向 1）：
 * 本机导出可读 CSV/JSON 快照 → 需要时经 GitHub Git Data API 以「单次提交」原子推送到公开仓库。
 * 设计要点：
 * - 快照是异步派生视图：SQLite 是唯一事实源，推送失败不影响课堂；
 * - 幂等去重：快照内容摘要 digest 与上一次成功推送相同则不再生成新提交；
 * - 重试：ref 更新发生冲突（422 / fast-forward 校验失败）时重取 HEAD 重试，最多 3 次；
 * - 隐私：公开快照不含姓名与完整学号，学号假名化，弹幕内容长数字串脱敏并截断。
 */
const PSEUDO_SALT = "kemai-classflow-archive-v1";

export function pseudoId(roomId, studentNo) {
  return "stu_" + sha256Hex(`${roomId}:${studentNo}|${PSEUDO_SALT}`).slice(0, 10);
}

export function maskStudentNo(studentNo) {
  const s = String(studentNo ?? "");
  if (s.length <= 2) return "*".repeat(s.length);
  return "*".repeat(s.length - 2) + s.slice(-2);
}

export function sanitizeContent(text, maxLen = 80) {
  return maskDigits(String(text ?? "").replace(/\s+/g, " ").trim(), 6).slice(0, maxLen);
}

function timeParts(ms) {
  const p = (n) => String(n).padStart(2, "0");
  const d = new Date(ms);
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`,
    iso: d.toISOString(),
  };
}

/** 构建快照文件集合（不落盘）：返回 { dirName, roomCode, files, dataFiles, digest, manifest } */
export function buildSnapshot(db, { roomId, now = Date.now() }) {
  const room = db.prepare("SELECT * FROM classrooms WHERE id = ?").get(roomId);
  if (!room) throw new AppError(404, "课堂不存在");
  const students = db
    .prepare("SELECT * FROM students WHERE classroom_id = ? ORDER BY student_no ASC")
    .all(roomId);
  const messages = db
    .prepare(
      `SELECT m.*, s.student_no AS student_no FROM messages m JOIN students s ON s.id = m.student_id
       WHERE m.classroom_id = ? ORDER BY m.id ASC`
    )
    .all(roomId);
  const questions = db
    .prepare("SELECT * FROM questions WHERE classroom_id = ? ORDER BY created_at ASC, id ASC")
    .all(roomId);
  const responses = db
    .prepare(
      `SELECT r.*, s.student_no AS student_no FROM responses r JOIN students s ON s.id = r.student_id
       WHERE s.classroom_id = ? ORDER BY r.question_id ASC, s.student_no ASC`
    )
    .all(roomId);
  const rounds = db
    .prepare("SELECT * FROM call_rounds WHERE classroom_id = ? ORDER BY id ASC")
    .all(roomId);

  const studentById = new Map(students.map((s) => [s.id, s]));
  const ts = timeParts(now);
  const dirName = `${ts.date}_${room.code}/${ts.time}`;

  const rosterCsv = toCsv([
    ["pseudo", "student_no_masked", "major", "attendance", "note"],
    ...students.map((s) => [
      pseudoId(roomId, s.student_no),
      maskStudentNo(s.student_no),
      s.major,
      s.attendance,
      sanitizeContent(s.note, 60),
    ]),
  ]);

  const messagesCsv = toCsv([
    ["id", "time", "pseudo", "content", "warned", "warn_reason", "hidden"],
    ...messages.map((m) => [
      String(m.id),
      fmtTime(m.created_at),
      pseudoId(roomId, m.student_no),
      sanitizeContent(m.content),
      m.warned ? "1" : "0",
      m.warn_reason || "",
      m.hidden ? "1" : "0",
    ]),
  ]);

  const questionsCsv = toCsv([
    ["id", "time", "stem", "options", "answer_key", "status", "closed_at"],
    ...questions.map((q) => {
      const opts = JSON.parse(q.options_json)
        .map((o) => `${o.key}.${o.text}`)
        .join(" | ");
      // 进行中的题目不公开答案，避免学生从公开仓库提前拿到答案
      const key = q.status === "open" ? "" : q.answer_key;
      return [
        q.id,
        fmtTime(q.created_at),
        sanitizeContent(q.stem, 120),
        sanitizeContent(opts, 160),
        key,
        q.status,
        q.closed_at ? fmtTime(q.closed_at) : "",
      ];
    }),
  ]);

  const qById = new Map(questions.map((q) => [q.id, q]));
  const answersCsv = toCsv([
    ["question_id", "time", "pseudo", "choice", "is_correct", "answer_ms"],
    ...responses.map((r) => {
      const q = qById.get(r.question_id);
      return [
        r.question_id,
        fmtTime(r.created_at),
        pseudoId(roomId, r.student_no),
        r.choice,
        q && q.answer_key === r.choice ? "1" : "0",
        String(Math.round(r.answer_ms)),
      ];
    }),
  ]);

  const rollcallsCsv = toCsv([
    ["round", "time", "seed", "pool", "picked_pseudo", "confirmed", "verify"],
    ...rounds.map((c) => [
      String(c.id),
      fmtTime(c.created_at),
      c.seed,
      JSON.parse(c.pool_json).join(" "),
      "stu_" + sha256Hex(`${roomId}:${c.picked_no}|${PSEUDO_SALT}`).slice(0, 10),
      c.confirmed ? "1" : "0",
      c.verify,
    ]),
  ]);

  const closedQ = questions.filter((q) => q.status === "closed");
  const correctTotal = responses.filter((r) => {
    const q = qById.get(r.question_id);
    return q && q.answer_key === r.choice;
  }).length;
  const attendanceCount = {};
  for (const s of students) attendanceCount[s.attendance] = (attendanceCount[s.attendance] || 0) + 1;

  const summaryCsv = toCsv([
    ["metric", "value"],
    ["classroom_code", room.code],
    // 注意：不把导出时刻写进 summary.csv —— digest 只由“课堂数据”决定，
    // 否则同一份数据在不同时刻导出会得到不同 digest，导致幂等去重永远失效。
    // 导出时刻仅记录在 manifest.json 的 exportedAt 字段中。
    ["classroom_title", room.title],
    ["students_total", String(students.length)],
    ...Object.entries(attendanceCount).map(([k, v]) => [`attendance_${k}`, String(v)]),
    ["messages_total", String(messages.length)],
    ["messages_warned", String(messages.filter((m) => m.warned).length)],
    ["questions_total", String(questions.length)],
    ["questions_closed", String(closedQ.length)],
    ["answers_total", String(responses.length)],
    ["answers_correct", String(correctTotal)],
    ["overall_correct_rate", responses.length ? `${Math.round((correctTotal / responses.length) * 1000) / 10}%` : ""],
    ["rollcalls_total", String(rounds.length)],
    ["rollcalls_confirmed", String(rounds.filter((c) => c.confirmed).length)],
  ]);

  const dataFiles = {
    "roster.csv": rosterCsv,
    "messages.csv": messagesCsv,
    "questions.csv": questionsCsv,
    "answers.csv": answersCsv,
    "rollcalls.csv": rollcallsCsv,
    "summary.csv": summaryCsv,
  };
  const digest = sha256Hex(
    Object.keys(dataFiles)
      .sort()
      .map((name) => `${name}\n${dataFiles[name]}`)
      .join("\n--\n")
  );
  const manifest = {
    schema: "kemai-classroom-archive/1.0",
    classroom: { code: room.code, title: room.title, status: room.status },
    exportedAt: ts.iso,
    counts: {
      students: students.length,
      messages: messages.length,
      questions: questions.length,
      responses: responses.length,
      rollcalls: rounds.length,
    },
    privacy: {
      studentPseudo: "stu_ + sha256(classroomId:studentNo|salt) 前 10 位十六进制",
      studentNo: "保留末 2 位，其余替换为 *",
      name: "不导出姓名",
      messageContent: "6 位以上连续数字替换为 [数字]，截断为 80 字",
      openQuestionAnswerKey: "进行中的题目不公开答案，收题后才写入 answer_key 列",
    },
    digest,
  };

  return {
    dirName,
    roomCode: room.code,
    digest,
    dataFiles,
    manifest,
    files: { ...dataFiles, "manifest.json": JSON.stringify(manifest, null, 2) + "\n" },
  };
}

/** 本地导出快照到 data/snapshots/<日期>_<课堂号>/<时分秒>/ 并记录作业 */
export function exportLocalSnapshot(db, { roomId, dataDir, now = Date.now() }) {
  const snap = buildSnapshot(db, { roomId, now });
  const absDir = path.join(dataDir, "snapshots", ...snap.dirName.split("/"));
  fs.mkdirSync(absDir, { recursive: true });
  for (const [name, content] of Object.entries(snap.files)) {
    fs.writeFileSync(path.join(absDir, name), content, "utf8");
  }
  const info = db
    .prepare(
      "INSERT INTO archive_jobs (classroom_id, dir_name, digest, status, message, created_at) VALUES (?, ?, ?, 'local', ?, ?)"
    )
    .run(roomId, snap.dirName, snap.digest, `已保存到 ${snap.dirName}`, now);
  return {
    jobId: Number(info.lastInsertRowid),
    dirName: snap.dirName,
    absDir,
    digest: snap.digest,
    filesCount: Object.keys(snap.files).length,
    files: Object.keys(snap.files).sort(),
    manifest: snap.manifest,
  };
}

const API = "https://api.github.com";

class PushError extends Error {
  constructor(message, { status = 0, conflict = false } = {}) {
    super(message);
    this.status = status;
    this.conflict = conflict;
  }
}

function isConflict(status, message) {
  return (
    status === 422 ||
    status === 409 ||
    /fast.?forward|conflict|does not match|reference update failed|expected/i.test(String(message || ""))
  );
}

/** 经 GitHub Git Data API 推送快照（blob → tree → commit → update ref），冲突时重取 HEAD 重试 */
export async function pushArchiveToGithub(
  db,
  { roomId, config, dataDir, fetchImpl = globalThis.fetch, now = Date.now(), sleepFn = sleep, maxAttempts = 3 }
) {
  const archiveCfg = config?.archive || {};
  const repo = String(archiveCfg.repo || "").trim();
  const token = String(archiveCfg.token || "").trim();
  const branch = String(archiveCfg.branch || "main").trim();
  if (!repo || !token) {
    throw new AppError(400, "未配置 GitHub 归档仓库或 Token：请在 classflow.config.json 填写 archive.repo 与 archive.token");
  }

  const local = exportLocalSnapshot(db, { roomId, dataDir, now });
  const snap = buildSnapshot(db, { roomId, now });

  const lastPushed = db
    .prepare(
      "SELECT * FROM archive_jobs WHERE classroom_id = ? AND status = 'pushed' ORDER BY id DESC LIMIT 1"
    )
    .get(roomId);
  if (lastPushed && lastPushed.digest === snap.digest) {
    db.prepare(
      "INSERT INTO archive_jobs (classroom_id, dir_name, digest, status, commit_sha, message, created_at) VALUES (?, ?, ?, 'unchanged', ?, ?, ?)"
    ).run(roomId, snap.dirName, snap.digest, lastPushed.commit_sha, "数据无变化，未重复推送", now);
    return {
      pushed: false,
      status: "unchanged",
      message: "数据无变化，未重复推送",
      commitSha: lastPushed.commit_sha,
      commitUrl: `https://github.com/${repo}/commit/${lastPushed.commit_sha}`,
      dirName: local.dirName,
      digest: snap.digest,
      localDir: local.absDir,
    };
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "kemai-classflow-2.0",
  };

  async function request(method, apiPath, body) {
    let res;
    try {
      res = await fetchImpl(API + apiPath, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new PushError(`无法连接 GitHub：${e.message}`, { status: 0 });
    }
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text.slice(0, 200) };
    }
    return { status: res.status, ok: res.ok, data };
  }

  async function resolveHeadSha() {
    let r = await request("GET", `/repos/${repo}/git/ref/heads/${branch}`);
    if (r.status === 404) {
      // 空仓库：先通过 Contents API 写入 README 引导，再取 ref
      const put = await request("PUT", `/repos/${repo}/contents/README.md`, {
        message: "chore: 初始化课堂归档仓库",
        content: Buffer.from(`# ${repo} 课堂过程数据归档\n\n由课脉 ClassFlow 自动生成的脱敏课堂快照。\n`).toString("base64"),
        branch,
      });
      if (!put.ok && put.status !== 422) {
        throw new PushError(`无法初始化归档仓库：${put.data.message || put.status}`, { status: put.status });
      }
      r = await request("GET", `/repos/${repo}/git/ref/heads/${branch}`);
    }
    if (!r.ok) {
      throw new PushError(`读取归档仓库分支失败：${r.data.message || r.status}`, {
        status: r.status,
        conflict: isConflict(r.status, r.data.message),
      });
    }
    return {
      headSha: r.data.object.sha,
      headTreeSha: (await request("GET", `/repos/${repo}/git/commits/${r.data.object.sha}`)).data.tree?.sha,
    };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { headSha, headTreeSha } = await resolveHeadSha();
      if (!headTreeSha) throw new PushError("无法读取远端提交树", { status: 0 });

      const treeEntries = [];
      for (const [name, content] of Object.entries(snap.files)) {
        const blob = await request("POST", `/repos/${repo}/git/blobs`, {
          content: Buffer.from(content, "utf8").toString("base64"),
          encoding: "base64",
        });
        if (!blob.ok) {
          throw new PushError(`创建 blob 失败：${blob.data.message || blob.status}`, {
            status: blob.status,
            conflict: isConflict(blob.status, blob.data.message),
          });
        }
        treeEntries.push({
          path: `classroom-data/${snap.dirName}/${name}`,
          mode: "100644",
          type: "blob",
          sha: blob.data.sha,
        });
      }

      const tree = await request("POST", `/repos/${repo}/git/trees`, {
        base_tree: headTreeSha,
        tree: treeEntries,
      });
      if (!tree.ok) {
        throw new PushError(`创建 tree 失败：${tree.data.message || tree.status}`, {
          status: tree.status,
          conflict: isConflict(tree.status, tree.data.message),
        });
      }
      const commit = await request("POST", `/repos/${repo}/git/commits`, {
        message: `chore(archive): 课堂快照 ${snap.roomCode} ${snap.dirName.split("/")[1]}`,
        tree: tree.data.sha,
        parents: [headSha],
      });
      if (!commit.ok) {
        throw new PushError(`创建提交失败：${commit.data.message || commit.status}`, {
          status: commit.status,
          conflict: isConflict(commit.status, commit.data.message),
        });
      }
      const patch = await request("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, {
        sha: commit.data.sha,
        force: false,
      });
      if (!patch.ok) {
        throw new PushError(`更新分支失败：${patch.data.message || patch.status}`, {
          status: patch.status,
          conflict: isConflict(patch.status, patch.data.message),
        });
      }

      const commitSha = commit.data.sha;
      db.prepare(
        "INSERT INTO archive_jobs (classroom_id, dir_name, digest, status, commit_sha, message, created_at) VALUES (?, ?, ?, 'pushed', ?, ?, ?)"
      ).run(roomId, snap.dirName, snap.digest, commitSha, `已推送 ${repo}@${branch}`, now);
      return {
        pushed: true,
        status: "pushed",
        message: `已推送 ${repo}@${branch}`,
        commitSha,
        commitUrl: `https://github.com/${repo}/commit/${commitSha}`,
        attempts: attempt,
        dirName: local.dirName,
        digest: snap.digest,
        localDir: local.absDir,
      };
    } catch (e) {
      lastErr = e;
      if (e instanceof PushError && e.conflict && attempt < maxAttempts) {
        await sleepFn(300 * attempt);
        continue;
      }
      break;
    }
  }

  const message = lastErr ? lastErr.message : "未知错误";
  db.prepare(
    "INSERT INTO archive_jobs (classroom_id, dir_name, digest, status, message, created_at) VALUES (?, ?, ?, 'failed', ?, ?)"
  ).run(roomId, snap.dirName, snap.digest, message, now);
  throw new AppError(502, `推送失败：${message}（本地快照已保存到 ${local.dirName}）`);
}
