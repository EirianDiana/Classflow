import { api } from "./api.mjs";
import { esc, clock, toast } from "./ui-util.mjs";
import { Poller, createMessageState, mergeMessages } from "./sync-core.mjs";

const $ = (id) => document.getElementById(id);

let me = null;
let classroom = null;
let msgState = createMessageState();
let cursor = { msgId: 0, eventId: 0 };
let poller = null;
let shownQuestionId = null;
let shownAt = 0;
let lastState = null;
let aiHistory = [];
let aiEnabled = null;
let aiAsking = false;
let aiPending = null;
let bonusTotalShown = null;

function setSyncPill(state, text) {
  const pill = $("sSyncPill");
  const cls = { active: "pill-ok", backoff: "pill-warn", degraded: "pill-danger", idle: "pill-idle" }[state] || "pill-idle";
  pill.className = `pill ${cls}`;
  pill.textContent = text;
}

function onStatus(s) {
  if (s.state === "active") setSyncPill("active", "已连接");
  else if (s.state === "backoff") setSyncPill("backoff", "重连中…");
  else if (s.state === "degraded") setSyncPill("degraded", "连接断开 · 点此重连");
}

async function refreshState() {
  try {
    const state = await api("/api/student/state");
    lastState = state;
    renderHeader(state);
    renderAnswer(state);
    renderRollcall(state);
    renderAttend(state);
    renderAiMeta(state);
    renderBonus(state.bonus);
  } catch (err) {
    if (err.status === 401) location.href = "/";
  }
}

async function onData(data) {
  cursor.msgId = Math.max(cursor.msgId, data.cursor.msgId);
  if (data.events && data.events.length) cursor.eventId = Math.max(cursor.eventId, data.cursor.eventId);
  const added = mergeMessages(msgState, data.messages);
  if (added.length) renderMessages();
  await refreshState();
}

/* ───────────── 头部 / 出勤 ───────────── */

function renderHeader(state) {
  $("sRoomTitle").textContent = state.classroom.title;
  $("sRoomCode").textContent = state.classroom.code;
  $("sWho").textContent = `${state.me.name} · ${state.me.studentNo} · ${state.me.major}`;
}

function renderAttend(state) {
  const statusCls =
    state.me.attendance === "正常" || state.me.attendance === "迟到"
      ? "badge-ok"
      : state.me.attendance === "请假"
      ? "badge-warn"
      : "badge-danger";
  $("sAttendArea").innerHTML = `
    <h3>我的出勤</h3>
    <div class="row-between">
      <span class="attend-status">${esc(state.me.attendance)}</span>
      <span class="badge ${statusCls}">教师已标记</span>
    </div>
    <div class="kv-grid">
      <div class="kv"><span class="k">姓名</span><span class="v">${esc(state.me.name)}</span></div>
      <div class="kv"><span class="k">学号</span><span class="v">${esc(state.me.studentNo)}</span></div>
      <div class="kv"><span class="k">专业</span><span class="v">${esc(state.me.major)}</span></div>
      <div class="kv"><span class="k">课堂状态</span><span class="v">${state.classroom.status === "open" ? "进行中" : "已结束"}</span></div>
    </div>
    ${state.me.note ? `<p class="hint">教师备注：${esc(state.me.note)}</p>` : ""}
    <p class="hint">出勤状态由教师在教师端标记；如有疑问请举手向教师说明。</p>`;
}

/* ───────────── 弹幕 ───────────── */

function renderMessages() {
  const box = $("sMessages");
  if (!msgState.items.length) {
    box.innerHTML = `<div class="empty-box">还没有弹幕，来说第一句吧</div>`;
    return;
  }
  // 服务端按学生视角返回 mine 标记与打码后的 senderNo，前端不再依赖其他同学的完整学号
  box.innerHTML = msgState.items
    .map(
      (m) => `<div class="bubble ${m.mine ? "me" : ""}">
        <span class="b-meta">${m.mine ? "我" : esc(m.senderName)} · ${clock(m.createdAt)}${m.warned ? " · 已预警" : ""}</span>
        ${esc(m.content)}
      </div>`
    )
    .join("");
  box.scrollTop = box.scrollHeight;
}

$("sMsgForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("sMsgInput");
  const content = input.value.trim();
  if (!content) return;
  const btn = $("sMsgForm").querySelector("button");
  btn.disabled = true;
  try {
    const res = await api("/api/student/messages", { method: "POST", body: { content } });
    input.value = "";
    // 本地回显：不依赖轮询是否已启动/已降级，发送成功立即显示自己的弹幕；服务端后续返回同 id 会被游标去重
    const own = {
      id: res.id,
      content,
      senderName: me ? me.name : "",
      senderNo: me ? me.studentNo : "",
      mine: true,
      hidden: false,
      warned: !!res.warned,
      warnReason: res.warnReason || "",
      createdAt: res.createdAt,
    };
    const added = mergeMessages(msgState, [own]);
    if (added.length) renderMessages();
    cursor.msgId = Math.max(cursor.msgId, res.id);
    if (res.warned) toast(`已发送，但命中敏感词已被标记：${res.warnReason}`, "error");
    if (res.bonus && res.bonus.triggered) {
      toast(`同文弹幕已达 ${res.bonus.triggerCount} 人，前 ${res.bonus.awardedCount} 位发送的同学各 +${res.bonus.points} 分`, "ok");
    }
    // 轮询尚未建立（首屏初始化慢或曾失败）时由 ensurePoller 补建，避免轮询对象为空时报错
    if (classroom) ensurePoller();
    if (poller) poller.wake();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
});

/* ───────────── 我的加分（同文弹幕加分） ───────────── */

function renderBonus(bonus) {
  const box = $("sBonusArea");
  if (!box) return;
  const total = Number(bonus?.total || 0);
  const items = Array.isArray(bonus?.items) ? bonus.items : [];
  if (bonusTotalShown !== null && total > bonusTotalShown) {
    const latest = items[0];
    if (latest) toast(`恭喜！同文弹幕「${latest.content}」前 10 位发送，获得 +${latest.points} 分`, "ok");
  }
  bonusTotalShown = total;
  if (!items.length) {
    box.innerHTML = `<p class="hint">同文弹幕超过 10 人时，前 10 位发送的同学会获得加分；我的加分：<b>0</b> 分</p>`;
    return;
  }
  box.innerHTML = `<div class="bonus-me">
      <div class="row-between"><b>我的加分</b><span class="badge badge-ok">+${total} 分</span></div>
      <ul class="bonus-my-list">
        ${items
          .map(
            (it) =>
              `<li>「${esc(it.content)}」第 ${it.rank} 位 <span class="badge badge-ok">+${it.points} 分</span> <span class="muted">${clock(it.createdAt)}</span></li>`
          )
          .join("")}
      </ul>
    </div>`;
}

/* ───────────── 答题 ───────────── */

function renderOptionButtons(q, { picked = null, disabled = false, correctKey = null } = {}) {
  return q.options
    .map((o) => {
      const cls = ["opt-btn"];
      if (picked === o.key) cls.push("picked");
      if (correctKey && o.key === correctKey) cls.push("correct");
      if (correctKey && picked === o.key && picked !== correctKey) cls.push("wrong");
      if (disabled) cls.push("disabled");
      return `<button class="${cls.join(" ")}" type="button" ${disabled ? "disabled" : ""} data-answer="${esc(o.key)}">
        <span class="opt-key">${esc(o.key)}</span><span>${esc(o.text)}</span>
      </button>`;
    })
    .join("");
}

function renderAnswer(state) {
  const box = $("sAnswerArea");
  const q = state.activeQuestion;
  if (q) {
    if (shownQuestionId !== q.id) {
      shownQuestionId = q.id;
      shownAt = Date.now();
    }
    if (q.myChoice) {
      box.innerHTML = `<div class="row-between"><h3>随堂题 · 进行中</h3><span class="badge badge-ok">已提交</span></div>
        <div class="q-stem">${esc(q.stem)}</div>
        <div class="answer-options">${renderOptionButtons(q, { picked: q.myChoice, disabled: true })}</div>
        <p class="hint">你已选择 <b>${esc(q.myChoice)}</b>，等待教师收题后查看正确答案与统计。重复提交会被拒绝（409）。</p>`;
    } else {
      box.innerHTML = `<div class="row-between"><h3>随堂题 · 进行中</h3><span class="badge badge-warn">待作答</span></div>
        <div class="q-stem">${esc(q.stem)}</div>
        <div class="answer-options" id="sOptions">${renderOptionButtons(q)}</div>
        <p class="hint">收题前页面不会显示正确答案；每题只能提交一次。</p>`;
    }
    return;
  }
  const c = state.lastClosed;
  if (c) {
    const resultText =
      c.myChoice === null
        ? "你未作答本题"
        : c.correct
        ? `你选择了 ${c.myChoice}，回答正确`
        : `你选择了 ${c.myChoice}，正确答案是 ${c.answerKey}`;
    box.innerHTML = `<div class="row-between"><h3>上一题结果</h3><span class="badge ${c.myChoice === null ? "badge-warn" : c.correct ? "badge-ok" : "badge-danger"}">${c.myChoice === null ? "未作答" : c.correct ? "答对" : "答错"}</span></div>
      <div class="q-stem">${esc(c.stem)}</div>
      <div class="answer-options">${renderOptionButtons(c, { picked: c.myChoice, disabled: true, correctKey: c.answerKey })}</div>
      <p class="hint">${esc(resultText)}</p>
      ${c.explain ? `<div class="list-row"><b>解析</b><span class="sub">${esc(c.explain)}</span></div>` : ""}`;
    return;
  }
  box.innerHTML = `<h3>随堂答题</h3><div class="empty-box">暂时没有题目，等待教师发布</div>`;
}

$("sAnswerArea").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-answer]");
  if (!btn || btn.disabled || !lastState || !lastState.activeQuestion) return;
  const q = lastState.activeQuestion;
  const answerMs = Math.max(0, Date.now() - shownAt);
  document.querySelectorAll("#sOptions .opt-btn").forEach((b) => (b.disabled = true));
  try {
    await api("/api/student/answers", { method: "POST", body: { questionId: q.id, choice: btn.dataset.answer, answerMs } });
    toast("已提交答案", "ok");
    await refreshState();
  } catch (err) {
    toast(err.message, "error");
    await refreshState();
  }
});

/* ───────────── 点名 ───────────── */

function renderRollcall(state) {
  const box = $("sCallArea");
  const c = state.rollcall;
  if (!c) {
    box.innerHTML = `<div class="card"><h3>随机点名</h3><div class="empty-box">教师尚未发起点名</div></div>`;
    return;
  }
  if (c.pickedMe && !c.confirmed) {
    box.innerHTML = `<div class="call-panel called">
      <span class="badge badge-warn">教师点到你了</span>
      <div class="big">请确认你在场</div>
      <p class="hint">点击下方按钮完成确认，确认结果会实时同步到教师端。</p>
      <button class="btn btn-primary" data-confirm="${c.roundId}" type="button">我在这里</button>
    </div>`;
  } else if (c.pickedMe && c.confirmed) {
    box.innerHTML = `<div class="call-panel">
      <span class="badge badge-ok">已确认在场</span>
      <div class="big">点名已完成 ✓</div>
      <p class="hint">你的确认已记录，等待教师继续上课。</p>
    </div>`;
  } else {
    box.innerHTML = `<div class="card"><h3>随机点名</h3>
      <div class="empty-box">本轮未被点到，继续认真听讲吧</div>
      <p class="hint">抽签结果可复核：教师端保存了 seed 与候选池，可逐轮复算。</p>
    </div>`;
  }
}

$("sCallArea").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-confirm]");
  if (!btn) return;
  btn.disabled = true;
  try {
    await api(`/api/student/rollcall/${btn.dataset.confirm}/confirm`, { method: "POST" });
    toast("已确认在场", "ok");
    await refreshState();
  } catch (err) {
    toast(err.message, "error");
    btn.disabled = false;
    await refreshState();
  }
});

/* ───────────── AI 答疑 ───────────── */

function applyAiEnabled() {
  const badge = $("sAiBadge");
  const hint = $("sAiHint");
  const input = $("sAiInput");
  const btn = $("sAiForm").querySelector("button");
  if (aiEnabled === false) {
    badge.className = "badge badge-warn";
    badge.textContent = "未配置";
    hint.textContent = "教师尚未配置 AI 服务（ai.apiKey），暂时无法提问；已保存的历史问答仍可查看。";
    input.disabled = true;
    btn.disabled = true;
    input.placeholder = "AI 服务未配置";
  } else {
    badge.className = "badge badge-ok";
    badge.textContent = "可用";
    hint.textContent = "遇到没听懂的知识点可以问 AI；AI 会给出思路提示，不会直接透露进行中随堂题的答案，提问记录会同步给教师用于讲评。";
    input.disabled = false;
    btn.disabled = aiAsking;
    input.placeholder = "输入你的问题（2–300 字）";
  }
}

function renderAiMeta(state) {
  const enabledNow = !state.ai || state.ai.enabled !== false;
  if (aiEnabled === null || enabledNow !== aiEnabled) {
    aiEnabled = enabledNow;
    applyAiEnabled();
  }
}

function renderAiList() {
  const box = $("sAiList");
  const parts = [];
  for (const qa of aiHistory) {
    parts.push(`<div class="ai-item">
      <div class="ai-q"><span class="badge badge-brand">问</span><span>${esc(qa.question)}</span></div>
      <div class="ai-a"><span class="badge badge-ok">答</span><div class="ai-answer">${esc(qa.answer)}</div></div>
      <span class="ai-meta">${esc(qa.model || "AI")} · ${clock(qa.createdAt)}</span>
    </div>`);
  }
  if (aiPending) {
    parts.push(`<div class="ai-item pending">
      <div class="ai-q"><span class="badge badge-brand">问</span><span>${esc(aiPending)}</span></div>
      <div class="ai-a"><span class="badge badge-ok">答</span><div class="ai-answer ai-thinking">AI 正在思考，请稍候…</div></div>
    </div>`);
  }
  if (!parts.length) {
    box.innerHTML = `<div class="empty-box">还没有提问，试试问一个知识点吧</div>`;
    return;
  }
  box.innerHTML = parts.join("");
  box.scrollTop = box.scrollHeight;
}

async function loadAiHistory() {
  try {
    const data = await api("/api/student/ai");
    aiHistory = (data.items || []).slice().reverse();
    aiEnabled = data.enabled !== false;
    renderAiList();
    applyAiEnabled();
  } catch (err) {
    if (err.status === 401) location.href = "/";
  }
}

$("sAiForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (aiAsking) return;
  const input = $("sAiInput");
  const question = input.value.trim();
  if (question.length < 2) {
    toast("问题至少 2 个字", "error");
    return;
  }
  if (aiEnabled === false) {
    toast("教师尚未配置 AI 服务，暂时无法提问", "error");
    return;
  }
  const btn = $("sAiForm").querySelector("button");
  aiAsking = true;
  aiPending = question;
  btn.disabled = true;
  btn.textContent = "思考中…";
  renderAiList();
  try {
    const res = await api("/api/student/ai", { method: "POST", body: { question } });
    aiPending = null;
    input.value = "";
    aiHistory.push(res.qa);
    renderAiList();
  } catch (err) {
    aiPending = null;
    renderAiList();
    toast(err.message, "error");
  } finally {
    aiAsking = false;
    btn.disabled = false;
    btn.textContent = "问 AI";
  }
});

/* ───────────── 数字教材 ───────────── */

let bookIndex = null;

async function ensureBookIndex() {
  if (!bookIndex) bookIndex = await api("/textbook/index.json");
  return bookIndex;
}

async function openBookFrame() {
  const frame = $("sBookFrame");
  if (frame.dataset.loaded) return;
  const idx = await ensureBookIndex();
  const chapters = idx.chapters || [];
  $("sBookChapter").innerHTML = chapters.length
    ? chapters.map((c) => `<option value="${esc(c.url)}">${esc(c.title)}</option>`).join("")
    : `<option value="">未找到教材</option>`;
  $("sBookOpen").disabled = !chapters.length;
  $("sBookHome").disabled = !chapters.length;
  if (!chapters.length) {
    toast("未找到教材资源，请联系教师", "error");
    return;
  }
  frame.src = idx.home;
  frame.dataset.loaded = "1";
}

$("sBookOpen").addEventListener("click", () => {
  const url = $("sBookChapter").value;
  if (url) $("sBookFrame").src = url;
});

$("sBookHome").addEventListener("click", async () => {
  try {
    const idx = await ensureBookIndex();
    if ((idx.chapters || []).length) $("sBookFrame").src = idx.home;
  } catch (err) {
    if (err.status === 401) location.href = "/";
    else toast(err.message || "教材目录加载失败", "error");
  }
});

/* ───────────── 标签切换 ───────────── */

document.querySelectorAll(".stu-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".stu-tab").forEach((t) => t.classList.toggle("active", t === tab));
    const name = tab.dataset.tab;
    ["danmaku", "answer", "book", "rollcall", "attend", "ai"].forEach((t) => {
      $(`tab-${t}`).classList.toggle("hidden", t !== name);
    });
    if (name === "ai") loadAiHistory();
    if (name === "book") openBookFrame().catch((err) => toast(err.message || "教材加载失败", "error"));
  });
});

$("sSyncPill").addEventListener("click", () => {
  if (!classroom) {
    // 首屏初始化失败时，点击状态胶囊可重新初始化并建立轮询
    init();
    return;
  }
  ensurePoller();
  if (poller) poller.wake();
  refreshState();
});

// 手机切回前台 / 从后台恢复时立即补拉一次，避免定时器被系统挂起后长时间不同步
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && poller) poller.wake();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted && classroom) {
    if (poller) poller.wake();
    refreshState();
  }
});

/* ───────────── 启动 ───────────── */

let bootTries = 0;

function ensurePoller() {
  if (poller || !classroom) return poller;
  poller = new Poller({
    pull: () => api(`/api/classrooms/${classroom.id}/sync?afterMsg=${cursor.msgId}&afterEvent=${cursor.eventId}`),
    onData,
    onStatus,
    intervalMs: 1500,
    maxFailures: 3,
  });
  poller.start();
  return poller;
}

async function init() {
  try {
    const who = await api("/api/auth/me");
    if (who.role !== "student" || !who.classroom) {
      location.href = "/";
      return;
    }
    me = who.me;
    classroom = who.classroom;
    bootTries = 0;
    ensurePoller();
    await refreshState();
    loadAiHistory();
  } catch (err) {
    if (err && err.status === 401) {
      location.href = "/";
      return;
    }
    // 首次加载偶发失败（弱网、WebView 刚切前台等）：给出明确状态并自动重试，不再停留在“连接中”
    setSyncPill("degraded", "未连接 · 点此重试");
    const text = (err && err.message) || "初始化失败";
    toast(`${text}，正在重试…`, "error");
    bootTries += 1;
    if (bootTries <= 5) setTimeout(() => { if (!poller) init(); }, 3000);
  }
}

init();
