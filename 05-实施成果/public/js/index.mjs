import { api } from "./api.mjs";

const msg = document.getElementById("authMsg");
const teacherForm = document.getElementById("teacherForm");
const joinForm = document.getElementById("joinForm");
const segBtns = document.querySelectorAll(".seg-btn");

function showMsg(text) {
  msg.textContent = text || "";
}

function switchTab(tab) {
  segBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  teacherForm.classList.toggle("hidden", tab !== "teacher");
  joinForm.classList.toggle("hidden", tab !== "student");
  showMsg("");
}

segBtns.forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

function deviceFp() {
  const KEY = "kemai_device_fp";
  let fp = localStorage.getItem(KEY);
  if (!fp) {
    fp = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, "");
    localStorage.setItem(KEY, fp);
  }
  return fp;
}

teacherForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  showMsg("");
  const btn = teacherForm.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    await api("/api/auth/login", { method: "POST", body: { password: document.getElementById("teacherPassword").value } });
    location.href = "/teacher.html";
  } catch (err) {
    showMsg(err.message);
  } finally {
    btn.disabled = false;
  }
});

joinForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  showMsg("");
  const btn = joinForm.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    await api("/api/join", {
      method: "POST",
      body: {
        code: document.getElementById("joinCode").value.trim().toUpperCase(),
        studentNo: document.getElementById("joinNo").value.trim(),
        name: document.getElementById("joinName").value.trim(),
        deviceFp: deviceFp(),
      },
    });
    location.href = "/student.html";
  } catch (err) {
    showMsg(err.message);
  } finally {
    btn.disabled = false;
  }
});

// 支持扫码/分享链接 ?code=XXXXXX 自动切到学生端并预填课堂码
const params = new URLSearchParams(location.search);
const prefill = params.get("code");
if (prefill) {
  switchTab("student");
  document.getElementById("joinCode").value = prefill.toUpperCase();
  document.getElementById("joinNo").focus();
}
