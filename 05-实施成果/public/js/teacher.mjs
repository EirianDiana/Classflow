import { api } from "./api.mjs";
import { esc, clock, dateClock, toast, copyText } from "./ui-util.mjs";
import { Poller, createMessageState, mergeMessages } from "./sync-core.mjs";

const $ = (id) => document.getElementById(id);
const ATT_STATES = ["正常", "请假", "缺勤", "迟到", "早退", "其他"];
const STATUS_TEXT = { open: "进行中", closed: "已收题", withdrawn: "已撤回" };

let rooms = [];
let room = null;
let cursor = { msgId: 0, eventId: 0 };
let msgState = createMessageState();
let poller = null;
let roster = [];
let latestOverview = null;
let textbookIndex = null;
let slideDecks = [];
let slideState = { title: "", list: [], index: 0, objectUrls: [] };
let bonusData = null;

/* ───────────── 同步状态 ───────────── */

function setSyncPill(state, text) {
  const pill = $("syncPill");
  const cls = { active: "pill-ok", backoff: "pill-warn", degraded: "pill-danger", idle: "pill-idle" }[state] || "pill-idle";
  pill.className = `pill ${cls}`;
  pill.textContent = text;
}

function onSyncStatus(s) {
  if (s.state === "active") setSyncPill("active", "实时同步中");
  else if (s.state === "backoff") setSyncPill("backoff", `连接中断，重试第 ${s.failures} 次`);
  else if (s.state === "degraded") setSyncPill("degraded", "同步已降级：请点「立即刷新」");
}

async function onSyncData(data) {
  cursor.msgId = Math.max(cursor.msgId, data.cursor.msgId);
  const events = data.events || [];
  if (events.length) cursor.eventId = Math.max(cursor.eventId, data.cursor.eventId);
  const added = mergeMessages(msgState, data.messages);
  if (added.length) renderMessages();
  if (events.length) {
    const kinds = new Set(events.map((e) => e.kind));
    if (["question_open", "question_close", "question_withdraw", "answer_submit"].some((k) => kinds.has(k))) {
      loadOverview().catch(() => {});
    }
    if (kinds.has("rollcall") || kinds.has("rollcall_confirm")) {
      loadRollcalls().catch(() => {});
      loadOverview().catch(() => {});
    }
    if (kinds.has("attendance_update")) {
      loadRoster().catch(() => {});
      loadOverview().catch(() => {});
    }
    if (kinds.has("ai_ask")) {
      loadOverview().catch(() => {});
      if (!$("sec-ai").classList.contains("hidden")) loadAi().catch(() => {});
    }
    if (kinds.has("bonus_award")) {
      loadOverview().catch(() => {});
      loadBonus().catch(() => {});
    }
  }
}

function startPoller() {
  if (poller) poller.stop();
  poller = new Poller({
    pull: () => api(`/api/classrooms/${room.id}/sync?afterMsg=${cursor.msgId}&afterEvent=${cursor.eventId}`),
    onData: onSyncData,
    onStatus: onSyncStatus,
    intervalMs: 1500,
    maxFailures: 3,
  });
  poller.start();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && poller && room) poller.wake();
});

/* ───────────── 概览 ───────────── */

function renderRoomStatusBtn() {
  const btn = $("btnToggleRoom");
  if (!room) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");
  btn.textContent = room.status === "open" ? "结束课堂" : "重新开放";
  btn.title = room.status === "open" ? "结束后学生不能再加入，已有学生会话仍可查看" : "重新开放后学生可用课堂码加入";
}

async function loadOverview() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/overview`);
  latestOverview = data;
  if (room && data.classroom && room.status !== data.classroom.status) {
    room.status = data.classroom.status;
    renderRoomStatusBtn();
  }
  $("roomTitle").textContent = data.classroom.title;
  $("roomCode").textContent = data.classroom.code;
  $("ovStudents").textContent = data.counts.students;
  $("ovPresent").textContent = data.counts.present;
  $("ovMessages").textContent = data.counts.messages;
  $("ovWarned").textContent = `含预警 ${data.counts.warned} 条`;
  const st = data.latestStats;
  if (st && !st.empty) {
    $("ovCorrect").textContent = `${st.correctRate}%`;
    $("ovAnswered").textContent = `已作答 ${st.total} 人 · 正确 ${st.correctCount} 人`;
  } else {
    $("ovCorrect").textContent = "—";
    $("ovAnswered").textContent = st ? "暂无作答" : "尚未发布题目";
  }
  renderCurrentBrief(data.latestQuestion, st);
  renderArchiveBrief(data.latestArchive);
  renderQuestionCard(data.latestQuestion, st);
}

function renderCurrentBrief(q, st) {
  const box = $("ovCurrent");
  if (!q) {
    box.className = "empty-box";
    box.textContent = "暂无题目";
    return;
  }
  box.className = "list-row";
  box.innerHTML = `<div class="row-between"><b>${esc(q.stem)}</b><span class="badge ${q.status === "open" ? "badge-warn" : q.status === "closed" ? "badge-ok" : "badge-danger"}">${STATUS_TEXT[q.status]}</span></div>
    <span class="sub">正确答案 ${esc(q.answerKey)} · ${st && !st.empty ? `正确率 ${st.correctRate}%（${st.total} 人作答）` : "暂无作答"} · ${dateClock(q.createdAt)}</span>`;
}

function renderArchiveBrief(job) {
  const box = $("ovArchive");
  if (!job) {
    box.className = "empty-box";
    box.textContent = "暂无归档记录";
    return;
  }
  const text = { pushed: "已推送", local: "本地快照", failed: "推送失败", unchanged: "数据无变化" }[job.status] || job.status;
  box.className = "list-row";
  box.innerHTML = `<div class="row-between"><b>${esc(job.dirName)}</b><span class="badge badge-ok">${text}</span></div>
    <span class="sub">${esc(job.message || "")} · ${dateClock(job.createdAt)}</span>`;
}

function renderQuestionCard(q, stats) {
  const card = $("questionCard");
  if (!q) {
    card.innerHTML = `<h3>当前题目与统计</h3><div class="empty-box">尚未发布题目</div>`;
    return;
  }
  const statusCls = q.status === "open" ? "pill-warn" : q.status === "closed" ? "pill-ok" : "pill-danger";
  const opts = q.options
    .map(
      (o) =>
        `<div class="${o.key === q.answerKey ? "q-option-correct" : ""}">${esc(o.key)}. ${esc(o.text)}${o.key === q.answerKey ? " ✓" : ""}</div>`
    )
    .join("");
  let statsHtml = `<div class="empty-box">暂无作答${q.status === "open" ? "，学生提交后会在这里实时统计" : ""}</div>`;
  if (stats && !stats.empty) {
    const bars = stats.options
      .map(
        (o) => `<div class="bar-row">
            <b>${esc(o.key)}</b>
            <div class="bar-track"><div class="bar-fill ${o.isCorrect ? "correct" : ""}" style="width:${Math.max(2, o.percent)}%"></div></div>
            <span class="bar-num">${o.count} 人 · ${o.percent}%</span>
          </div>`
      )
      .join("");
    statsHtml = `<div class="bar-list">${bars}</div>
      <div class="hint">共 ${stats.total} 人作答 · 正确 ${stats.correctCount} 人 · 正确率 <b>${stats.correctRate}%</b> · 未作答 ${stats.unanswered} 人</div>`;
  }
  const actions = [];
  if (q.status === "open") {
    actions.push(`<button class="btn btn-primary btn-sm" data-qact="close" type="button">收题并展示答案</button>`);
    actions.push(`<button class="btn btn-danger btn-sm" data-qact="withdraw" type="button">撤回题目</button>`);
  } else if (q.status === "closed") {
    actions.push(`<span class="badge badge-ok">已收题，学生端可见答案与解析</span>`);
  }
  actions.push(`<a class="btn btn-ghost btn-sm" href="/api/classrooms/${room.id}/questions/${q.id}/stats.csv" download>导出 CSV</a>`);
  actions.push(`<button class="btn btn-ghost btn-sm" data-qact="stats" type="button">刷新统计</button>`);

  card.innerHTML = `
    <div class="row-between">
      <h3>当前题目 <span class="pill ${statusCls}">${STATUS_TEXT[q.status]}</span></h3>
      <span class="muted">${dateClock(q.createdAt)}</span>
    </div>
    <div class="q-stem">${esc(q.stem)}</div>
    <div class="q-options">${opts}</div>
    <div class="hint">正确答案：<b>${esc(q.answerKey)}</b>${q.explain ? ` · 解析：${esc(q.explain)}` : ""}（收题前学生端不返回答案）</div>
    ${statsHtml}
    <div class="row-inline">${actions.join("")}</div>`;
}

/* ───────────── 弹幕 ───────────── */

function renderMessages() {
  const list = $("msgList");
  $("msgCount").textContent = msgState.items.length ? `共 ${msgState.items.length} 条` : "";
  if (!msgState.items.length) {
    list.innerHTML = `<div class="empty-box">暂无弹幕，等待学生发言</div>`;
    return;
  }
  list.innerHTML = msgState.items
    .map((m) => {
      const warn = m.warned ? `<span class="badge badge-warn">${esc(m.warnReason || "敏感词预警")}</span>` : "";
      return `<div class="msg-item ${m.warned ? "warned" : ""} ${m.hidden ? "hidden-msg" : ""}">
        <div class="msg-meta"><b>${esc(m.senderName)} · ${esc(m.senderNo)}</b><span>${clock(m.createdAt)} ${warn}</span></div>
        <div class="msg-text">${esc(m.content)}</div>
        <div class="msg-actions">
          <span class="badge ${m.hidden ? "badge-warn" : "badge-ok"}">${m.hidden ? "已隐藏（学生不可见）" : "展示中"}</span>
          <button class="btn btn-ghost btn-sm" data-hide="${m.id}" data-to="${m.hidden ? 0 : 1}" type="button">${m.hidden ? "恢复" : "隐藏"}</button>
        </div>
      </div>`;
    })
    .join("");
}

async function loadMessagesFull() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/messages`);
  msgState = createMessageState();
  mergeMessages(msgState, data.messages, { maxItems: 1000 });
  cursor.msgId = Math.max(cursor.msgId, msgState.lastId);
  renderMessages();
}

/* ───────────── 弹幕加分榜（同文弹幕超过阈值取前 N 名加分） ───────────── */

function renderBonus(data) {
  bonusData = data;
  const s = data.settings || {};
  const threshold = s.threshold ?? 10;
  const points = s.points ?? 1;
  const windowSec = Math.max(1, Math.round((s.windowMs ?? 60000) / 1000));
  $("bonusRule").textContent = `规则：同一课堂内，相同文字的弹幕在 ${windowSec} 秒内被超过 ${threshold} 名不同学生发送时，按首次发送时间取前 ${threshold} 名各加 ${points} 分；同一文字只结算一次，同一学生重复发送只计 1 人。`;
  $("bonusCsv").href = room ? `/api/classrooms/${room.id}/bonus.csv` : "#";
  $("bonusSummary").textContent = data.batches.length
    ? `已触发 ${data.batches.length} 组 · ${data.totalAwards} 人次 · 共 ${data.totalPoints} 分`
    : "";
  const list = $("bonusList");
  if (!data.batches.length) {
    list.innerHTML = `<div class="empty-box">暂无加分记录（同文弹幕需超过 ${threshold} 名不同学生才会结算）</div>`;
    return;
  }
  list.innerHTML = data.batches
    .map(
      (b) => `<div class="bonus-batch">
        <div class="bonus-head">
          <b class="bonus-text">「${esc(b.content)}」</b>
          <span class="badge badge-brand">${b.triggerCount} 人参与 · 前 ${b.threshold} 名 +${b.points} 分</span>
          <span class="muted">${clock(b.createdAt)}</span>
        </div>
        <ol class="bonus-awards">
          ${b.awards
            .map(
              (a) => `<li><span class="bonus-rank">第 ${a.rank} 位</span> <b>${esc(a.name)}</b> <span class="muted">${esc(a.studentNo)}</span> <span class="badge badge-ok">+${a.points} 分</span> <span class="muted">${clock(a.createdAt)}</span></li>`
            )
            .join("")}
        </ol>
      </div>`
    )
    .join("");
}

async function loadBonus() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/bonus`);
  renderBonus(data);
}

$("btnBonusRefresh").addEventListener("click", () => {
  loadBonus()
    .then(() => toast("加分榜已刷新", "info"))
    .catch((err) => toast(err.message, "error"));
});

/* ───────────── 名单与出勤 ───────────── */

function renderRosterTable() {
  const body = $("rosterBody");
  $("rosterCount").textContent = `共 ${roster.length} 人`;
  if (!roster.length) {
    body.innerHTML = `<tr><td colspan="6" class="muted">暂无学生，请先导入名单</td></tr>`;
    return;
  }
  body.innerHTML = roster
    .map(
      (s) => `<tr>
        <td>${esc(s.studentNo)}</td>
        <td>${esc(s.name)}</td>
        <td>${esc(s.major)}</td>
        <td><select data-att="${s.id}">${ATT_STATES.map((a) => `<option ${a === s.attendance ? "selected" : ""}>${a}</option>`).join("")}</select></td>
        <td><input class="input input-sm note-input" data-note="${s.id}" maxlength="100" value="${esc(s.note)}" placeholder="备注"></td>
        <td><button class="btn btn-ghost btn-sm" data-save="${s.id}" type="button">保存</button></td>
      </tr>`
    )
    .join("");
}

async function loadRoster() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/roster`);
  roster = data.students;
  renderRosterTable();
}

function renderRosterResult(result, mode) {
  const box = $("rosterResult");
  const s = result.summary;
  const chips = `<div class="summary-chips">
    <span class="pill pill-brand">成功 ${s.ok} 行</span>
    <span class="pill ${s.skipped ? "pill-danger" : "pill-ok"}">跳过 ${s.skipped} 行</span>
    ${s.warnings ? `<span class="pill pill-warn">提醒 ${s.warnings.length} 条</span>` : ""}
    <span class="muted">原始数据 ${s.total} 行${mode === "import" ? " · 已写入名单" : ""}</span>
  </div>`;
  const skipped = result.skipped.length
    ? `<ul class="issue-list">${result.skipped.map((x) => `<li class="issue-error">${esc(x.message)}</li>`).join("")}</ul>`
    : "";
  const warnings = result.warnings.length
    ? `<ul class="issue-list">${result.warnings.map((x) => `<li class="issue-warn">${esc(x.message)}</li>`).join("")}</ul>`
    : "";
  let preview = "";
  if (result.accepted.length) {
    preview = `<div class="table-wrap preview-table"><table class="table">
      <thead><tr><th>行号</th><th>学号</th><th>姓名</th><th>专业</th></tr></thead>
      <tbody>${result.accepted
        .map(
          (r) => `<tr class="${r.defaulted ? "row-flag-warn" : ""}">
            <td>${r.line}</td><td>${esc(r.studentNo)}</td><td>${esc(r.name)}</td>
            <td>${esc(r.major)}${r.defaulted ? ' <span class="badge badge-warn">未填写</span>' : ""}</td>
          </tr>`
        )
        .join("")}</tbody></table></div>`;
  } else {
    preview = `<div class="empty-box">没有可导入的有效行</div>`;
  }
  box.innerHTML = chips + skipped + warnings + preview;
}

/* ───────────── 点名 ───────────── */

function renderRollResult(round, verify) {
  $("rollResult").innerHTML = `
    <div class="roll-hero">
      <div>
        <div class="roll-name">${esc(round.pickedName)}</div>
        <div class="roll-no">学号 ${esc(round.pickedNo)} · ${round.confirmed ? "学生已确认在场" : "等待学生确认"}</div>
      </div>
      <span class="pill ${verify.pass ? "pill-ok" : "pill-danger"}">${verify.pass ? "抽签校验通过" : "校验未通过"}</span>
    </div>
    <div class="kv-grid">
      <div class="kv"><span class="k">seed（随机种子）</span><span class="v">${esc(round.seed)}</span></div>
      <div class="kv"><span class="k">候选池（最少被点组）</span><span class="v">${round.pool.length} 人：${esc(round.pool.join(" "))}</span></div>
      <div class="kv"><span class="k">verify（校验哈希，sha256）</span><span class="v">${esc(round.verify)}</span></div>
      <div class="kv"><span class="k">算法</span><span class="v">${esc(verify.algorithm)}</span></div>
    </div>
    <div class="row-inline">
      <button class="btn btn-ghost btn-sm" data-verify="${round.id}" type="button">复核抽签</button>
      <span class="hint">复核会重新按 seed 在候选池中抽取，并比对校验哈希。</span>
    </div>`;
}

async function loadRollcalls() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/rollcalls`);
  const box = $("rollHistory");
  if (!data.rounds.length) {
    box.innerHTML = `<div class="empty-box">暂无点名记录</div>`;
    return;
  }
  box.innerHTML = data.rounds
    .map(
      (r) => `<div class="list-row">
        <div class="row-between">
          <b>${esc(r.pickedName)} <span class="muted">${esc(r.pickedNo)}</span></b>
          <span class="badge ${r.verifyResult.pass ? "badge-ok" : "badge-danger"}">${r.verifyResult.pass ? "校验通过" : "校验失败"}</span>
        </div>
        <span class="sub">${dateClock(r.createdAt)} · seed ${esc(r.seed)} · 候选池 ${r.pool.length} 人 · ${r.confirmed ? "已确认在场" : "未确认"}</span>
      </div>`
    )
    .join("");
}

/* ───────────── 归档 ───────────── */

async function loadJobs() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/archive/jobs`);
  const box = $("archiveJobs");
  if (!data.jobs.length) {
    box.innerHTML = `<div class="empty-box">暂无归档记录</div>`;
    return;
  }
  const label = (s) => ({ pushed: ["已推送", "badge-ok"], local: ["本地快照", "badge-ok"], failed: ["推送失败", "badge-danger"], unchanged: ["数据无变化", "badge-warn"] }[s] || [s, "badge-warn"]);
  box.innerHTML = data.jobs
    .map((j) => {
      const [text, cls] = label(j.status);
      return `<div class="list-row">
        <div class="row-between"><b>${esc(j.dirName)}</b><span class="badge ${cls}">${text}</span></div>
        <span class="sub">${esc(j.message || "")}${j.commitSha ? ` · commit ${esc(j.commitSha.slice(0, 7))}` : ""} · ${dateClock(j.createdAt)}</span>
      </div>`;
    })
    .join("");
}

/* ───────────── 审计 ───────────── */

async function loadAudit() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/audit`);
  const list = (items, render) =>
    items.length ? `<div class="stack">${items.map(render).join("")}</div>` : `<div class="empty-box">暂未发现</div>`;
  $("auditContent").innerHTML = `
    <ol class="rule-list">${data.rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ol>
    <div class="audit-grid" style="margin-top:14px">
      <div class="stack">
        <h4>秒答线索（${data.quickAnswers.length}）</h4>
        ${list(data.quickAnswers, (x) => `<div class="list-row"><div class="row-between"><b>${esc(x.name)} <span class="muted">${esc(x.studentNo)}</span></b><span class="badge badge-warn">${x.answerMs} ms</span></div><span class="sub">题目 ${esc(x.questionId)} · 选择 ${esc(x.choice)} · ${dateClock(x.createdAt)}</span></div>`)}
      </div>
      <div class="stack">
        <h4>同设备多学号（${data.multiDevice.length}）</h4>
        ${list(data.multiDevice, (x) => `<div class="list-row"><div class="row-between"><b>设备指纹 ${esc(x.deviceKey)}…</b><span class="badge badge-warn">${x.students.length} 个学号</span></div><span class="sub">${x.students.map((s) => `${esc(s.name)}(${esc(s.studentNo)})`).join("、")}</span></div>`)}
      </div>
      <div class="stack">
        <h4>预警弹幕（${data.warnedMessages.length}）</h4>
        ${list(data.warnedMessages, (x) => `<div class="list-row"><div class="row-between"><b>${esc(x.name)} <span class="muted">${esc(x.studentNo)}</span></b><span class="badge badge-danger">${esc(x.warnReason)}</span></div><span class="sub">${esc(x.content)} · ${dateClock(x.createdAt)}</span></div>`)}
      </div>
      <div class="stack">
        <h4>偏难题目（${data.hardQuestions.length}）</h4>
        ${list(data.hardQuestions, (x) => `<div class="list-row"><div class="row-between"><b>${esc(x.stem)}</b><span class="badge badge-danger">正确率 ${x.correctRate}%</span></div><span class="sub">${x.total} 人作答 · 题目 ${esc(x.id)}</span></div>`)}
      </div>
    </div>`;
}

/* ───────────── AI 答疑 ───────────── */

async function loadAi() {
  if (!room) return;
  const data = await api(`/api/classrooms/${room.id}/ai`);
  const status = $("aiStatus");
  status.innerHTML = data.enabled
    ? ""
    : `<span class="badge badge-warn">未配置 AI 服务</span> 请在 <span class="mono">classflow.config.json</span> 的 <span class="mono">ai.apiKey</span> 填写密钥并重启服务；当前仅展示历史记录。`;
  $("aiCount").textContent = data.items.length ? `共 ${data.total} 条，显示最近 ${data.items.length} 条` : "";
  const list = $("aiList");
  if (!data.items.length) {
    list.innerHTML = `<div class="empty-box">暂无 AI 提问</div>`;
    return;
  }
  list.innerHTML = data.items
    .map(
      (x) => `<div class="list-row ai-qa">
        <div class="row-between"><b>${esc(x.studentName)} <span class="muted">${esc(x.studentNo)}</span></b><span class="muted">${dateClock(x.createdAt)}</span></div>
        <div class="ai-q"><span class="badge badge-brand">问</span><span>${esc(x.question)}</span></div>
        <div class="ai-a"><span class="badge badge-ok">答</span><div class="ai-answer">${esc(x.answer)}</div></div>
        <span class="sub">${esc(x.model || "AI")} · 耗时 ${x.latencyMs} ms</span>
      </div>`
    )
    .join("");
}

/* ───────────── 课件放映与教材阅读 ───────────── */

async function ensureTextbookIndex() {
  if (!textbookIndex) textbookIndex = await api("/textbook/index.json");
  return textbookIndex;
}

async function initSlidesSection() {
  if (slideDecks.length) return;
  const idx = await ensureTextbookIndex();
  slideDecks = idx.decks || [];
  const sel = $("slideChapter");
  if (!slideDecks.length) {
    sel.innerHTML = `<option value="">未找到教材 PPT</option>`;
    $("btnSlideLoad").disabled = true;
    $("slideDeckInfo").textContent = "请先在 05-实施成果 目录运行 npm run prep-textbook";
    return;
  }
  sel.innerHTML = slideDecks.map((d) => `<option value="${esc(d.key)}">${esc(d.title)}（${d.count} 页）</option>`).join("");
  $("slideDeckInfo").textContent = `共 ${slideDecks.length} 个章节 · ${idx.totalSlides} 页`;
  $("btnSlideLoad").disabled = false;
}

function revokeLocalSlides() {
  for (const u of slideState.objectUrls) URL.revokeObjectURL(u);
  slideState.objectUrls = [];
}

function renderSlide() {
  const { list, index, title } = slideState;
  if (!list.length) {
    $("slideStage").innerHTML = `<div class="empty-box">请选择教材 PPT 章节，或导入本地图片</div>`;
    $("slidePageInfo").textContent = "未载入课件";
    $("btnSlidePrev").disabled = true;
    $("btnSlideNext").disabled = true;
    $("btnSlideFull").disabled = true;
    return;
  }
  $("slideStage").innerHTML = `<img class="slide-img" alt="课件第 ${index + 1} 页" src="${esc(list[index])}" draggable="false">`;
  $("slidePageInfo").textContent = `${title} · 第 ${index + 1} / ${list.length} 页`;
  $("btnSlidePrev").disabled = index <= 0;
  $("btnSlideNext").disabled = index >= list.length - 1;
  $("btnSlideFull").disabled = false;
}

function setSlides({ title, list, objectUrls = [] }) {
  revokeLocalSlides();
  slideState = { title, list, index: 0, objectUrls };
  renderSlide();
}

function goSlide(delta) {
  if (!slideState.list.length || !delta) return;
  const next = Math.min(slideState.list.length - 1, Math.max(0, slideState.index + delta));
  if (next === slideState.index) return;
  slideState.index = next;
  renderSlide();
}

function isSlideFullscreen() {
  return document.fullscreenElement === $("slideStageCard");
}

async function initBookSection() {
  if (!$("bookFrame").dataset.loaded) {
    const idx = await ensureTextbookIndex();
    const chapters = idx.chapters || [];
    $("bookChapter").innerHTML = chapters.length
      ? chapters.map((c) => `<option value="${esc(c.url)}">${esc(c.title)}</option>`).join("")
      : `<option value="">未找到教材</option>`;
    $("bookNewTab").href = idx.home;
    $("btnBookOpen").disabled = !chapters.length;
    $("btnBookHome").disabled = !chapters.length;
    if (!chapters.length) {
      toast("未找到教材资源：请先在 05-实施成果 目录运行 npm run prep-textbook", "error");
      return;
    }
    $("bookFrame").src = idx.home;
    $("bookFrame").dataset.loaded = "1";
  }
}

$("btnSlideLoad").addEventListener("click", async () => {
  try {
    await initSlidesSection();
    const deck = slideDecks.find((d) => d.key === $("slideChapter").value);
    if (!deck) {
      toast("请选择要放映的教材 PPT 章节", "error");
      return;
    }
    setSlides({ title: deck.title, list: deck.slides });
    toast(`已载入《${deck.title}》共 ${deck.count} 页`, "ok");
  } catch (err) {
    toast(err.message || "课件载入失败", "error");
  }
});

$("slideFiles").addEventListener("change", (e) => {
  const files = [...(e.target.files || [])]
    .filter((f) => /^image\/(jpeg|png|webp)$/i.test(f.type))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
  e.target.value = "";
  if (!files.length) {
    toast("请选择 JPG / PNG / WebP 图片（PPTX 请先导出为图片）", "error");
    return;
  }
  const urls = files.map((f) => URL.createObjectURL(f));
  setSlides({ title: "本地图片课件", list: urls, objectUrls: urls });
  toast(`已导入 ${files.length} 页本地课件`, "ok");
});

$("btnSlidePrev").addEventListener("click", () => goSlide(-1));
$("btnSlideNext").addEventListener("click", () => goSlide(1));
$("btnSlideFull").addEventListener("click", async () => {
  const card = $("slideStageCard");
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await card.requestFullscreen();
  } catch {
    toast("当前浏览器无法进入全屏，可直接最大化浏览器窗口放映", "error");
  }
});

document.addEventListener("fullscreenchange", () => {
  $("btnSlideFull").textContent = isSlideFullscreen() ? "退出全屏" : "全屏放映";
});

document.addEventListener("keydown", (e) => {
  if ($("sec-slides").classList.contains("hidden") || !slideState.list.length) return;
  const tag = e.target && e.target.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === " " || e.key === "PageDown") {
    e.preventDefault();
    goSlide(1);
  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
    e.preventDefault();
    goSlide(-1);
  } else if (e.key === "Home") {
    e.preventDefault();
    goSlide(-slideState.index);
  } else if (e.key === "End") {
    e.preventDefault();
    goSlide(slideState.list.length - 1 - slideState.index);
  }
});

$("btnBookOpen").addEventListener("click", () => {
  const url = $("bookChapter").value;
  if (url) $("bookFrame").src = url;
});

$("btnBookHome").addEventListener("click", async () => {
  try {
    const idx = await ensureTextbookIndex();
    if ((idx.chapters || []).length) $("bookFrame").src = idx.home;
  } catch (err) {
    toast(err.message || "教材目录加载失败", "error");
  }
});

/* ───────────── 导航与房间选择 ───────────── */

function setSection(sec) {
  document.querySelectorAll("#sideNav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.sec === sec));
  ["overview", "roster", "interact", "slides", "book", "ai", "rollcall", "archive", "audit"].forEach((s) => {
    $(`sec-${s}`).classList.toggle("hidden", s !== sec);
  });
  if (sec === "roster") loadRoster().catch(() => {});
  if (sec === "interact") {
    loadOverview().catch(() => {});
    loadMessagesFull().catch(() => {});
    loadBonus().catch(() => {});
  }
  if (sec === "slides") initSlidesSection().catch((e) => toast(e.message || "课件索引加载失败", "error"));
  if (sec === "book") initBookSection().catch((e) => toast(e.message || "教材目录加载失败", "error"));
  if (sec === "ai") loadAi().catch((e) => toast(e.message, "error"));
  if (sec === "rollcall") {
    loadRollcalls().catch(() => {});
    loadOverview().catch(() => {});
  }
  if (sec === "archive") loadJobs().catch(() => {});
  if (sec === "audit") loadAudit().catch(() => {});
}

async function selectRoom(id) {
  const found = rooms.find((r) => r.id === id);
  if (!found) return;
  room = found;
  localStorage.setItem("kemai_last_room", id);
  $("roomSelect").value = id;
  $("roomTitle").textContent = room.title;
  $("roomCode").textContent = room.code;
  $("btnCopyJoin").classList.remove("hidden");
  renderRoomStatusBtn();
  $("emptyState").classList.add("hidden");
  $("content").classList.remove("hidden");
  cursor = { msgId: 0, eventId: 0 };
  msgState = createMessageState();
  renderMessages();
  setSection("overview");
  await Promise.all([loadOverview(), loadRoster(), loadRollcalls(), loadJobs()]).catch(() => {});
  await loadMessagesFull().catch(() => {});
  startPoller();
}

async function refreshRooms() {
  const data = await api("/api/classrooms");
  rooms = data.classrooms;
  const sel = $("roomSelect");
  sel.innerHTML = rooms.length
    ? rooms.map((r) => `<option value="${r.id}">${esc(r.title)}（${esc(r.code)}）</option>`).join("")
    : `<option value="">暂无课堂</option>`;
  if (!rooms.length) {
    $("emptyState").classList.remove("hidden");
    $("content").classList.add("hidden");
    $("roomTitle").textContent = "尚未选择课堂";
    $("btnCopyJoin").classList.add("hidden");
    room = null;
    renderRoomStatusBtn();
    if (poller) poller.stop();
    return null;
  }
  const last = localStorage.getItem("kemai_last_room");
  const pick = rooms.some((r) => r.id === last) ? last : rooms[0].id;
  sel.value = pick;
  return pick;
}

/* ───────────── 事件绑定 ───────────── */

$("sideNav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (btn) setSection(btn.dataset.sec);
});

$("roomSelect").addEventListener("change", (e) => {
  selectRoom(e.target.value);
});

$("btnNewRoomToggle").addEventListener("click", () => {
  $("newRoomForm").classList.toggle("hidden");
  $("newRoomTitle").focus();
});

$("newRoomForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const data = await api("/api/classrooms", { method: "POST", body: { title: $("newRoomTitle").value.trim() } });
    $("newRoomTitle").value = "";
    $("newRoomForm").classList.add("hidden");
    const pick = await refreshRooms();
    if (pick) await selectRoom(data.classroom.id);
    toast(`课堂已创建，课堂码 ${data.classroom.code}`, "ok");
  } catch (err) {
    toast(err.message, "error");
  }
});

$("btnCopyJoin").addEventListener("click", async () => {
  if (!room) return;
  const link = `${location.origin}/index.html?code=${room.code}`;
  try {
    await copyText(link);
    toast(`已复制学生入口链接（课堂码 ${room.code}）`, "ok");
  } catch {
    toast(`课堂码：${room.code}`, "info");
  }
});

$("btnToggleRoom").addEventListener("click", async () => {
  if (!room) return;
  const next = room.status === "open" ? "closed" : "open";
  try {
    const data = await api(`/api/classrooms/${room.id}`, { method: "PATCH", body: { status: next } });
    room.status = data.classroom.status;
    const found = rooms.find((r) => r.id === room.id);
    if (found) found.status = room.status;
    renderRoomStatusBtn();
    toast(room.status === "open" ? "课堂已重新开放" : "课堂已结束：学生不能再加入", "ok");
  } catch (err) {
    toast(err.message, "error");
  }
});

$("btnRefresh").addEventListener("click", () => {
  if (poller) poller.wake();
  loadOverview().catch(() => {});
  toast("已刷新", "info");
});

$("btnLogout").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    location.href = "/";
  }
});

/* 名单 */
$("rosterFile").addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  $("rosterFileName").textContent = file.name;
  const reader = new FileReader();
  reader.onload = () => {
    $("rosterText").value = String(reader.result || "").replace(/^\uFEFF/, "");
  };
  reader.readAsText(file, "utf-8");
});

$("btnRosterPreview").addEventListener("click", async () => {
  if (!room) return;
  try {
    const data = await api(`/api/classrooms/${room.id}/roster/preview`, {
      method: "POST",
      body: { text: $("rosterText").value },
    });
    renderRosterResult(data, "preview");
  } catch (err) {
    toast(err.message, "error");
  }
});

$("btnRosterImport").addEventListener("click", async () => {
  if (!room) return;
  try {
    const data = await api(`/api/classrooms/${room.id}/roster/import`, {
      method: "POST",
      body: { text: $("rosterText").value },
    });
    renderRosterResult(data, "import");
    toast(`导入完成：成功 ${data.summary.ok} 行 / 跳过 ${data.summary.skipped} 行`, data.summary.ok ? "ok" : "error");
    await loadRoster();
    await loadOverview();
  } catch (err) {
    toast(err.message, "error");
  }
});

$("rosterBody").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-save]");
  if (!btn || !room) return;
  const id = btn.dataset.save;
  const attendance = $("rosterBody").querySelector(`[data-att="${id}"]`).value;
  const note = $("rosterBody").querySelector(`[data-note="${id}"]`).value;
  try {
    await api(`/api/classrooms/${room.id}/students/${id}`, { method: "PATCH", body: { attendance, note } });
    toast("已保存出勤状态", "ok");
    await loadRoster();
    await loadOverview();
  } catch (err) {
    toast(err.message, "error");
  }
});

/* 互动 */
$("qForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!room) return;
  const options = [];
  const map = [
    ["A", $("qA").value],
    ["B", $("qB").value],
    ["C", $("qC").value],
    ["D", $("qD").value],
  ];
  for (const [key, text] of map) {
    if (String(text).trim()) options.push({ key, text: String(text).trim() });
  }
  try {
    await api(`/api/classrooms/${room.id}/questions`, {
      method: "POST",
      body: { stem: $("qStem").value.trim(), options, answerKey: $("qAnswer").value, explain: $("qExplain").value.trim() },
    });
    $("qStem").value = "";
    $("qA").value = "";
    $("qB").value = "";
    $("qC").value = "";
    $("qD").value = "";
    $("qExplain").value = "";
    toast("题目已发布，学生端收题前看不到答案", "ok");
    await loadOverview();
    if (poller) poller.wake();
  } catch (err) {
    toast(err.message, "error");
  }
});

$("questionCard").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-qact]");
  if (!btn || !room || !latestOverview || !latestOverview.latestQuestion) return;
  const q = latestOverview.latestQuestion;
  const act = btn.dataset.qact;
  try {
    if (act === "close") {
      await api(`/api/classrooms/${room.id}/questions/${q.id}/close`, { method: "POST" });
      toast("已收题，学生端可见答案与解析", "ok");
    } else if (act === "withdraw") {
      if (!confirm("确认撤回当前题目？撤回后学生端不再显示该题。")) return;
      await api(`/api/classrooms/${room.id}/questions/${q.id}/withdraw`, { method: "POST" });
      toast("题目已撤回", "info");
    } else if (act === "stats") {
      await api(`/api/classrooms/${room.id}/questions/${q.id}/stats`);
      toast("统计已刷新", "info");
    }
    await loadOverview();
  } catch (err) {
    toast(err.message, "error");
  }
});

$("msgList").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-hide]");
  if (!btn || !room) return;
  try {
    await api(`/api/classrooms/${room.id}/messages/${btn.dataset.hide}/hide`, {
      method: "POST",
      body: { hidden: btn.dataset.to === "1" },
    });
    await loadMessagesFull();
  } catch (err) {
    toast(err.message, "error");
  }
});

/* 点名 */
$("btnRoll").addEventListener("click", async () => {
  if (!room) return;
  try {
    const data = await api(`/api/classrooms/${room.id}/rollcall`, { method: "POST" });
    renderRollResult(data.round, data.verify);
    toast(`抽到：${data.round.pickedName}（${data.round.pickedNo}）`, "ok");
    await loadRollcalls();
    await loadOverview();
  } catch (err) {
    toast(err.message, "error");
  }
});

$("rollResult").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-verify]");
  if (!btn || !room) return;
  try {
    const v = await api(`/api/classrooms/${room.id}/rollcall/${btn.dataset.verify}/verify`, { method: "POST" });
    toast(v.pass ? `复核抽签：校验通过（重新抽取结果 ${v.expectedNo}）` : `复核抽签：校验失败（期望 ${v.expectedNo}，记录 ${v.pickedNo}）`, v.pass ? "ok" : "error");
    await loadRollcalls();
  } catch (err) {
    toast(err.message, "error");
  }
});

/* 归档 */
$("btnArchiveExport").addEventListener("click", async () => {
  if (!room) return;
  const btn = $("btnArchiveExport");
  btn.disabled = true;
  try {
    const data = await api(`/api/classrooms/${room.id}/archive/export`, { method: "POST" });
    $("archiveResult").innerHTML = `<div class="list-row">
      <div class="row-between"><b>本地快照已生成</b><span class="badge badge-ok">${data.filesCount} 个文件</span></div>
      <span class="sub">目录：${esc(data.dirName)}</span>
      <span class="sub mono">digest ${esc(data.digest)}</span>
      <span class="sub">文件：${esc(data.files.join("、"))}</span>
    </div>`;
    toast("本地快照已导出", "ok");
    await loadJobs();
    await loadOverview();
  } catch (err) {
    $("archiveResult").innerHTML = `<div class="issue-list"><div class="issue-error">${esc(err.message)}</div></div>`;
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
});

$("btnArchivePush").addEventListener("click", async () => {
  if (!room) return;
  const btn = $("btnArchivePush");
  btn.disabled = true;
  try {
    const data = await api(`/api/classrooms/${room.id}/archive/push`, { method: "POST" });
    const badge = data.status === "pushed" ? "已推送到 GitHub" : data.status === "unchanged" ? "数据无变化，未重复推送" : data.status;
    $("archiveResult").innerHTML = `<div class="list-row">
      <div class="row-between"><b>${esc(data.message || badge)}</b><span class="badge ${data.pushed ? "badge-ok" : "badge-warn"}">${esc(badge)}</span></div>
      <span class="sub">快照目录：${esc(data.dirName)}</span>
      ${data.commitUrl ? `<span class="sub">提交：<a href="${esc(data.commitUrl)}" target="_blank" rel="noreferrer">${esc(data.commitUrl)}</a></span>` : ""}
      <span class="sub mono">digest ${esc(data.digest)}</span>
    </div>`;
    toast(data.message || badge, "ok");
  } catch (err) {
    $("archiveResult").innerHTML = `<div class="issue-list"><div class="issue-error">${esc(err.message)}</div></div>`;
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
    await loadJobs().catch(() => {});
    await loadOverview().catch(() => {});
  }
});

$("btnAuditRefresh").addEventListener("click", () => loadAudit().catch((e) => toast(e.message, "error")));
$("btnAiRefresh").addEventListener("click", () => loadAi().catch((e) => toast(e.message, "error")));

/* ───────────── 启动 ───────────── */

async function init() {
  const me = await api("/api/auth/me");
  if (me.role !== "teacher") {
    location.href = "/";
    return;
  }
  const pick = await refreshRooms();
  if (pick) await selectRoom(pick);
}

init().catch((err) => {
  if (err && err.status === 401) location.href = "/";
  else toast(err.message || "初始化失败", "error");
});
