import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createApp } from "./app.mjs";
import { openDb } from "./db.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function loadConfig() {
  const file = process.env.CLASSFLOW_CONFIG || path.join(ROOT, "classflow.config.json");
  if (!fs.existsSync(file)) {
    const example = path.join(ROOT, "classflow.config.example.json");
    if (fs.existsSync(example)) fs.copyFileSync(example, file);
    console.log("已根据模板生成 classflow.config.json，请先配置教师口令后再登录。");
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    console.error("配置文件解析失败：" + file);
    throw e;
  }
}

function lanAddress() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal && !net.address.startsWith("169.254.")) return net.address;
    }
  }
  return "127.0.0.1";
}

function listen(server, port, host, maxTries = 6) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryPort = (p) => {
      const onError = (err) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && attempt < maxTries) {
          attempt += 1;
          tryPort(p + 1);
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(p);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, host);
    };
    tryPort(port);
  });
}

async function main() {
  const config = loadConfig();
  const dataDir = process.env.CLASSFLOW_DATA_DIR || path.join(ROOT, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, "kemai.sqlite");
  const db = openDb(dbFile);
  const app = createApp({ db, config, rootDir: ROOT, dataDir });
  const server = http.createServer(app);

  const startPort = Number(process.env.PORT || config.server?.port || 3000);
  const host = config.server?.host || "0.0.0.0";
  const port = await listen(server, startPort, host);
  const lan = lanAddress();

  console.log("课脉 ClassFlow 已启动");
  console.log(`教师工作台 http://127.0.0.1:${port}/`);
  console.log(`学生端     http://${lan}:${port}/`);
  if (port !== startPort) console.log(`端口 ${startPort} 被占用，已自动顺延到 ${port}`);
  console.log(`数据目录   ${dataDir}`);
  console.log(`归档仓库   ${config.archive?.repo ? `${config.archive.repo}@${config.archive.branch || "main"}` : "未配置（仅本地快照）"}`);
  console.log(
    `教师口令   ${config.teacher?.passwordHash ? "已配置（scrypt 哈希）" : "未配置：运行 npm run set-password -- <口令> 后重启"}`
  );
  if (process.env.OPEN_BROWSER === "1") openBrowser(`http://127.0.0.1:${port}/`);
}

/** 双击 Start.cmd 时自动打开教师工作台（仅 Windows 生效，失败不影响服务） */
function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    /* 打不开浏览器时，教师手动访问控制台打印的地址即可 */
  }
}

main().catch((e) => {
  console.error("启动失败：", e.message);
  process.exit(1);
});
