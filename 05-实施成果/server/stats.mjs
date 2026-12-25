import { toCsv, fmtTime, AppError } from "./util.mjs";

/**
 * 答题统计增强（A4）：
 * - 各选项人数与占比；
 * - 正确人数与正确率；
 * - 无作答时返回空状态（empty=true）而不是报错；
 * - 支持导出 CSV（含 UTF-8 BOM，Excel 可直接打开中文）。
 */
export function computeStats(db, question) {
  const options = JSON.parse(question.options_json);
  const rows = db
    .prepare("SELECT choice, COUNT(*) AS n FROM responses WHERE question_id = ? GROUP BY choice")
    .all(question.id);
  const countBy = new Map(rows.map((r) => [r.choice, Number(r.n)]));
  const total = rows.reduce((sum, r) => sum + Number(r.n), 0);
  const correctCount = countBy.get(question.answer_key) || 0;
  const rosterCount = Number(
    db.prepare("SELECT COUNT(*) AS n FROM students WHERE classroom_id = ?").get(question.classroom_id).n || 0
  );

  return {
    question: {
      id: question.id,
      stem: question.stem,
      status: question.status,
      answerKey: question.answer_key,
      options,
      createdAt: question.created_at,
      closedAt: question.closed_at,
    },
    empty: total === 0,
    total,
    rosterCount,
    unanswered: Math.max(0, rosterCount - total),
    correctCount,
    correctRate: total > 0 ? Math.round((correctCount / total) * 1000) / 10 : null,
    options: options.map((opt) => {
      const n = countBy.get(opt.key) || 0;
      return {
        key: opt.key,
        text: opt.text,
        count: n,
        percent: total > 0 ? Math.round((n / total) * 1000) / 10 : 0,
        isCorrect: opt.key === question.answer_key,
      };
    }),
  };
}

export function statsToCsv(stats) {
  const q = stats.question;
  const rows = [
    ["题目", q.stem],
    ["题目编号", q.id],
    ["状态", q.status === "open" ? "进行中" : q.status === "closed" ? "已收题" : "已撤回"],
    ["总作答", String(stats.total)],
    ["正确人数", String(stats.correctCount)],
    ["正确率", stats.correctRate === null ? "" : `${stats.correctRate}%`],
    [],
    ["选项", "内容", "人数", "占比", "是否正确"],
  ];
  for (const o of stats.options) {
    rows.push([o.key, o.text, String(o.count), stats.total > 0 ? `${o.percent}%` : "", o.isCorrect ? "是" : "否"]);
  }
  if (stats.empty) rows.push([], ["说明", "暂无作答，以上为初始空状态统计"]);
  return "\uFEFF" + toCsv(rows);
}

export function requireQuestion(db, questionId) {
  const q = db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId);
  if (!q) throw new AppError(404, "题目不存在");
  return q;
}

export { fmtTime };
