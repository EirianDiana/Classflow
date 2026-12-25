# 05-实施成果 · 课脉 ClassFlow

> 作者：2548403007戴欣阳
> 运行环境：Node.js ≥ 22.5（实测 v24.24.0），**零第三方依赖，无需 `npm install`**

## 运行

```bash
cd 05-实施成果
npm run set-password -- "你的课堂口令"   # 校验强度后只把 scrypt 哈希写入 classflow.config.json
npm start                                # 启动服务；默认端口 3000，占用时自动顺延
npm run prep-textbook                     # 可选：从 ../../isad-src/-ISAD-main 重新生成 textbook/ 静态资源与 index.json
npm test                                 # node --test "tests/*.test.mjs"，50 项测试
```

首次启动若不存在 `classflow.config.json`，会自动由 `classflow.config.example.json` 复制生成。配置文件、`data/` 下的 SQLite 与快照均被仓库根目录 `.gitignore` 排除；仓库中只保留敏感字段为空的模板。

## 页面入口

- `GET /`（`index.html`）：入口页，两个标签——教师登录 / 学生进入课堂（支持 `?code=<课堂码>` 预填）。
- `GET /teacher.html`：教师工作台，左侧 9 分区（课堂概览、名单与出勤、随堂互动、课件放映、教材阅读、AI 答疑、随机点名、数据归档、公平审计），顶部课堂码复制、同步状态胶囊、「结束课堂 / 重新开放」与立即刷新。课件放映支持教材 PPT 按章逐页放映（按钮与键盘翻页、首尾禁用、全屏）与本地图片导入（JPG/PNG/WebP，仅浏览器内临时地址，不上传）；教材阅读以同源 iframe 打开 9 章数字教材（章节下拉、打开章节、教材目录、新窗口打开）；「随堂互动」分区右侧新增「弹幕加分榜」卡片，显示同文弹幕加分触发批次与获奖名单（名次、学号、姓名、加分、首次发送时间），支持刷新与导出 CSV。
- `GET /student.html`：学生端，底部 6 标签（互动、答题、教材、点名、AI答疑、出勤），移动优先 375px 可用；「教材」标签内可打开 9 章数字教材（手机端在 iframe 内横向滚动，整页不横向滚动）；「互动」标签底部显示「我的加分」（同文弹幕加分累计与明细）。
- `GET /api/classrooms/:id/bonus`、`/api/classrooms/:id/bonus.csv`：同文弹幕加分名单查询（教师鉴权）与 CSV 导出（UTF-8 BOM；列：弹幕文字、名次、学号、姓名、加分、首次发送时间、触发人数）。
- `GET /textbook`、`/textbook/index.json`、`/textbook/<相对路径>`：教材与 PPT 静态资源只读托管（`05-实施成果/textbook/`，由 `tools/prep-textbook.mjs` 生成并随仓库分发）；`/textbook` 302 到教材目录页，`index.json` 为章节与 PPT 分组清单（9 章、17 组、812 页）；`server/textbook.mjs` 拒绝任何越出 `textbook/` 的路径（403「禁止访问教材目录外的文件」），目录缺失时返回 404「教材资源未准备：请在 05-实施成果 目录运行 npm run prep-textbook」。
- `GET /classflow-alive`：存活探测，固定返回 204。

## 模块地图

| 路径 | 职责 |
| --- | --- |
| `server/main.mjs` | 读取配置、建库、监听端口（占用顺延最多 6 次）、打印启动日志（不打印凭据） |
| `server/app.mjs` | 36 个 `/api` 路由、Cookie 会话校验、静态资源托管（路径穿越拒绝）、统一异常处理 |
| `server/auth.mjs` | scrypt 口令哈希 / 校验 / 强度检查、会话令牌、`LoginGuard` 登录限流（5 次/60 秒） |
| `server/db.mjs` | SQLite 表结构（13 张表）与事务包装 |
| `server/textbook.mjs` | 教材与课件静态资源：`createTextbook({rootDir})` 提供 `exists()` / `index()` / `resolve(rel)`；`index()` 读取并缓存 `textbook/index.json`，`resolve()` 统一解码、归一化并校验路径不出 `textbook/` 根目录 |
| `server/bonus.mjs` | 同文弹幕加分：`bonusSettings`（读取 `config.danmakuBonus`，默认阈值 10 人、窗口 60 秒、每人 1 分）、`normalizeDanmakuText`（空白折叠）、`settleDanmakuBonus`（窗口内相同文字的不同学生数 > 阈值时按首次发送取前 N 名写入 `bonus_batches` / `bonus_awards`，同一课堂同一文字只结算一次）、`listBonusBatches` / `listStudentBonus` / `bonusToCsv` |
| `server/ai.mjs` | AI 答疑服务端代理：配置读取、`buildSystemPrompt`（只含课堂标题与进行中题目的题干/选项，不含答案与个人信息）、问题校验、按学生限频、上游异常到中文提示的映射、`ai_qa` 落库与教师/学生查询 |
| `server/roster.mjs` | 名单解析（多分隔符、引号）、六类校验提示、预览与入库（`import_batches`） |
| `server/cloud-gateway.mjs` | v1.0 兼容的 8 个云端方法 + `closeQuestion` / `getStudentState` / `getStats`；答案隔离与自动收题；学生态返回 `ai:{enabled}` 与 `bonus:{total,items}`；`sendDanmaku` 落库后调用 `settleDanmakuBonus` 并返回 `bonus:{triggered,...}` |
| `server/stats.mjs` | 统计（选项人数占比、正确率、未作答、空态）与带 BOM 的 CSV |
| `server/rollcall.mjs` | Mulberry32 可复核点名（`seed / pool / verify`）、最少被点优先、仅被点学生确认 |
| `server/audit.mjs` | `audit_events` 记录与公平审计（秒答、同设备多学号、预警弹幕、偏难题；规则原文随结果返回） |
| `server/archive.mjs` | 7 文件快照生成与脱敏、本地落盘、GitHub Git Data API 单提交推送、幂等 `unchanged` 与冲突重试（≤3 次） |
| `server/http-util.mjs`、`router.mjs`、`util.mjs` | HTTP 响应与 Cookie、路由匹配、通用工具（`AppError`、`uid`、CSV 转义、数字打码等） |
| `public/js/sync-core.mjs` | 游标去重合并与 `Poller` 状态机（退避、3 次失败降级、`wake()`、单定时器） |
| `public/js/{index,teacher,student,api,ui-util}.mjs` | 三个页面的交互逻辑、请求封装与通用 UI 工具（含学生 AI 答疑、教师 AI 答疑分区、教师端课件放映 `initSlidesSection / setSlides / renderSlide / goSlide` 与教材阅读 `initBookSection`、学生端教材 `openBookFrame`、教师端加分榜 `renderBonus / loadBonus`、学生端我的加分 `renderBonus`） |
| `public/css/app.css` | 青绿主题样式、响应式断点（1020px / 860px）、移动端触控尺寸（40–46px）、AI 问答气泡样式 |
| `tools/set-password.mjs` | 写入教师口令哈希 |
| `tools/prep-textbook.mjs` | 从 ISAD 教材素材（默认同级 `isad-src/-ISAD-main`，支持 `--src` / `--out`）复制 `html教材/`、`app.js`、`style.css`、`pages/appendix.html`、被引用的 `images/` 与 `media/`、`images/ppt/` 全部 PPT 图片，并生成 `index.json`（9 章 + 17 组 PPT / 812 页） |
| `tests/*.test.mjs` | 10 个测试文件 50 项测试；`helpers.mjs` 提供真实 HTTP 测试服务器与 Cookie Jar 客户端；`textbook.test.mjs` 覆盖教材索引、静态资源 MIME 与缓存头、6 种路径穿越写法、`createTextbook` 边界与页面 9 分区 / 6 标签结构；`bonus.test.mjs` 7 项覆盖同文弹幕加分的阈值、顺序、去重、窗口、归一化、配置与鉴权 |

## 证据

- `evidence/test-output.txt`：`npm test` 最近一次完整输出（`tests 50 / pass 50 / fail 0`）。
- `evidence/smoke-output.txt`：临时端口 3107、临时数据目录真实启动后的 14 步 `curl` 冒烟输出（页面、登录、建课、名单、加入、弹幕预警、发题、答案隔离、作答、重复 409、CSV、本地快照 7 文件、未配置推送 400、点名、审计）。
- `evidence/ai-smoke-output.txt`：使用本机 DeepSeek 接口的真实 AI 答疑自检输出（登录、建课、名单、学生加入、`ai.enabled: true`、发题、学生提问 200 并返回中文回答、学生历史 1 条、教师列表可见该生、立即再问 429「提问太快，请稍候几秒再试」）。
- `evidence/ui-slides.png`、`ui-book.png`、`ui-student-book.png`：无头 Chrome 界面冒烟截图——教师端「课件放映」第 1 章 PPT 第 1 页（页信息「第 1 章 PPT · 第 1 / 22 页」）、教师端「教材阅读」第 3 章、学生端 390×844「教材」标签第 1 章；冒烟中验证了 9 分区侧栏、按钮与 `→` 键翻页（第 3 页 `p01_007.jpg`）、iframe 载入 ch03 / ch01、控制台无错误。
- `evidence/ui-bonus.png`、`ui-bonus-student.png`：同文弹幕加分界面冒烟截图——教师端「随堂互动」加分榜显示「已触发 1 组 · 10 人次 · 共 10 分」与第 1–10 位名单（学号 20260001–20260010，第 11 位学生触发但不加分）；学生端 390×844 显示「我的加分 +1 分」与「「答案选 B」第 1 位」；冒烟中验证 9 分区、6 标签、`/api/classrooms/:id/bonus` 与 CSV 链接、控制台无错误。

## 数据与隐私

- 运行数据：`data/kemai.sqlite`（含 `-wal` / `-shm`）；快照：`data/snapshots/<YYYY-MM-DD>_<课堂码>/<HHMMSS>/`，均为本机数据，不入库。
- 教材资源：`textbook/`（约 104 MB）为课程组发放的公开教材与 PPT 图片，随仓库入库、运行时只读，不含任何学生数据；`/textbook/*` 的读取被限制在 `textbook/` 目录内，PPT 本地图片课件只在浏览器内放映，不上传服务器、不写入 SQLite。
- 公开归档快照：不导出姓名；学号假名（`stu_` + sha256 前 10 位）且明文学号仅末 2 位；长数字脱敏；进行中题目答案列留空；`manifest.json` 的 `privacy` 自描述 5 条规则；AI 问答（`ai_qa`）与弹幕加分（`bonus_batches` / `bonus_awards`）不进入公开快照，快照仍固定 7 个文件；加分名单仅在本机数据库与本课堂教师端可见，可通过教师端导出 CSV。
- 教师口令仅以 `scrypt$16384$8$1$salt$hash` 存在本机配置；GitHub Token 仅由服务端读取并用于 `api.github.com`；`ai.apiKey` 仅由服务端读取并用于 `ai.baseUrl` 的请求头，提示词只发课堂标题、进行中题目的题干/选项与学生问题（不含答案、解析、姓名、学号、名单），密钥永不下发浏览器、不写日志；仓库被跟踪文件中不存在凭据（由 `tests/security.test.mjs` 与 `tests/ai.test.mjs` 断言）。

详细设计、测试与交付说明见仓库根目录 `docs/` 与 `CHANGELOG.md`。
