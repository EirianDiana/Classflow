# CHANGELOG

> 项目：课脉 · ClassFlow
> 作者：2548403007戴欣阳
> 说明：按传统「Keep a Changelog」的「改动文件 / 改动原因 / 验证命令 / 结果」四要素记录每一项可验收改动；条目顺序与实施顺序一致，不记录日期与版本号。

## [feat(roster)] A1 名单导入健壮性

- **改动文件**：`05-实施成果/server/roster.mjs`、`05-实施成果/server/app.mjs`（`/api/classrooms/:id/roster/preview`、`.../import`、`.../roster`）、`05-实施成果/public/js/teacher.mjs`（名单预览结果渲染与名单表）、`05-实施成果/public/index.html` 无改动（与名单无关）
- **改动原因**：v1.0 的 `parseRosterText()` 不校验重复学号、非法学号与专业缺失，导入后也没有「成功 N 行 / 跳过 M 行」的反馈（痛点 P1）。新实现 `splitFields()` 支持英文逗号 / 中文逗号 / 制表符 / 引号 / 空白分隔；对 `BAD_COLUMNS`、`BAD_ID`、`BAD_NAME`、`DUPLICATE_EXISTING`、`DUPLICATE_IN_FILE`、`DEFAULT_MAJOR` 六类情况给出原始行号与中文说明；专业为空填「未填写」并返回 `defaulted: true`；导入只写 `accepted` 行并在事务中记录 `import_batches`。
- **验证命令**：`node --test "tests/roster.test.mjs"`；`node --check server/roster.mjs`
- **结果**：4 项测试通过（多分隔符 / 专业缺省 / 汇总文本、非法与重复行号提示、入库去重与 `import_batches` 记录、500 行解析 ≤1 秒）；语法检查通过。

## [feat(roster)] 出勤状态持久化（A5 的 5 子系统基础）

- **改动文件**：`05-实施成果/server/db.mjs`（`students.attendance` 六态 CHECK、`note`、`UNIQUE(classroom_id, student_no)`）、`05-实施成果/server/app.mjs`（`PATCH /api/classrooms/:id/students/:sid`）、`05-实施成果/public/js/teacher.mjs`（名单表出勤下拉与备注保存）
- **改动原因**：v1.0 把考勤只写进浏览器 `localStorage`，换设备即丢失（痛点 P2）。改为服务端 SQLite 持久化，非法状态返回 400「出勤状态不合法」，每次修改写 `attendance_update` 事件供学生端同步。
- **验证命令**：`node --test "tests/api.test.mjs"`（含点名用例中的出勤补丁断言）
- **结果**：通过。修改「缺勤」后重新查询名单仍为该状态，非法状态「旷课」返回 400；被标为「缺勤」的学生不进入随机点名候选池。

## [feat(sync)] A2 云端互动可靠性（游标去重、退避、降级、单定时器）

- **改动文件**：`05-实施成果/public/js/sync-core.mjs`（`mergeMessages()`、`Poller`）、`05-实施成果/server/app.mjs`（`GET /api/classrooms/:id/sync`）、`05-实施成果/public/js/teacher.mjs`、`05-实施成果/public/js/student.mjs`（接入 `Poller`、状态胶囊、`visibilitychange` 触发 `wake()`）
- **改动原因**：v1.0 约 2 秒轮询没有去重、没有失败降级、定时器可能叠加（痛点 P4）。新实现：`mergeMessages()` 只接受 `id > lastId` 且未在 `seen` 集合中的消息；`Poller` 每次 `#schedule()` 先清理旧定时器再挂新定时器；失败按 `min(5000, 1500 × 2^failures)` 退避；连续失败 3 次进入 `degraded` 并停止自动请求；`wake()` 立即补拉并恢复 `active`。
- **验证命令**：`node --test "tests/sync.test.mjs"`；`node --test "tests/api.test.mjs"`
- **结果**：4 项单元测试通过（去重合并、start 不叠加、失败降级与退避 3000/5000ms、wake 恢复补拉）；集成测试验证增量同步游标与隐藏弹幕过滤。

## [feat(auth)] A3 教师身份改进（scrypt 哈希 + HttpOnly 会话 + 登录限流）

- **改动文件**：`05-实施成果/server/auth.mjs`、`05-实施成果/server/http-util.mjs`（`makeSessionCookie` / `makeClearCookie`）、`05-实施成果/server/app.mjs`（`/api/auth/login`、`/api/auth/logout`、`/api/auth/me`、`teacherSession()`、`studentSession()`）、`05-实施成果/tools/set-password.mjs`、`05-实施成果/classflow.config.example.json`（`teacher.passwordHash: ""`）、`05-实施成果/public/index.html`（登录表单与安全边界说明）、`05-实施成果/public/js/index.mjs`
- **改动原因**：v1.0 教师口令以明文写在脚本里由前端比对，查看源码即可绕过（痛点 P3）。新实现移除前端比对；口令只以 `scrypt$16384$8$1$salt$hash` 存放服务端配置；登录成功后签发 24 字节随机会话令牌写入 `sessions` 表并下发 `HttpOnly; SameSite=Lax; Max-Age=43200` 的 `cf_teacher` Cookie；同一 IP 60 秒内失败 5 次后返回 429；所有教师接口由 `teacherSession()` 统一鉴权，学生 Cookie 一律 401。
- **验证命令**：`node --test "tests/auth.test.mjs"`；`node --test "tests/security.test.mjs"`
- **结果**：通过。scrypt 哈希格式与校验正确、错误口令 401、5 次后 429、登录响应含 HttpOnly Cookie 且不含明文、登出后会话失效、学生 Cookie 访问教师接口 401、未配置口令 503；安全测试 4 项全部通过（源码/模板/控制台/前端无凭据形态）。

## [feat(stats)] A4 答题统计增强与 CSV 导出

- **改动文件**：`05-实施成果/server/stats.mjs`（`computeStats()`、`statsToCsv()`）、`05-实施成果/server/app.mjs`（`GET /api/classrooms/:id/questions/:qid/stats`、`.../stats.csv`）、`05-实施成果/public/js/teacher.mjs`（`#questionCard` 统计条形图、收题、撤回、导出按钮）
- **改动原因**：v1.0 `showStats()` 只有简单计数、无空态、不能导出（痛点 P5）。新实现返回总作答、在册人数、未作答人数、正确人数、正确率（1 位小数）与各选项人数 / 占比 / 是否正确；无作答返回 `empty=true`、`correctRate=null` 且接口 200；CSV 以 UTF-8 BOM 开头，Excel 可直接打开中文。
- **验证命令**：`node --test "tests/stats.test.mjs"`；`node --test "tests/api.test.mjs"`
- **结果**：通过。空状态、3 人 2 正确 66.7%、未作答人数、CSV 字节以 `EF BB BF` 开头且包含 `A,3,1,50%,否` 与 `B,4,1,50%,是` 等断言全部通过。

## [feat(question)] 随堂题状态机、答案隔离与防重复作答

- **改动文件**：`05-实施成果/server/db.mjs`（`questions.status` CHECK、`responses UNIQUE(question_id, student_id)`）、`05-实施成果/server/cloud-gateway.mjs`（`publishQuestion` / `closeQuestion` / `withdrawQuestion` / `submitAnswer` / `studentQuestion` / `getStudentState`）、`05-实施成果/public/js/student.mjs`、`05-实施成果/public/js/teacher.mjs`
- **改动原因**：答题机会均等与答案隔离是公平性要求（痛点 P7）。实现：进行中题目对学生对象不含 `answerKey` / `explain`，收题后才在 `lastClosed` 下发；重复作答 409、已收题 410「已收题」、已撤回 410「已撤回」、非法选项 400；**发布新题时自动收起上一道进行中的题**（写 `question_close` 事件并带 `reason:"superseded"`），保证同一课堂同一时刻只有一道进行中的题。
- **验证命令**：`node --test "tests/api.test.mjs"`
- **结果**：通过。集成用例覆盖发题 → 学生态无答案 → 作答 → 重复 409 → 收题后 410 → 收题后可见答案与对错 → 撤回题学生端不可见 → 发布 q3 后 q2 自动 `closed`。

## [feat(archive)] A5 过程化课堂数据入仓（本地快照 + GitHub 单提交推送）

- **改动文件**：`05-实施成果/server/archive.mjs`、`05-实施成果/server/app.mjs`（`POST /api/classrooms/:id/archive/export`、`.../push`、`GET .../archive/jobs`）、`05-实施成果/public/js/teacher.mjs`（数据归档分区）、`05-实施成果/classflow.config.example.json`（`archive.repo/branch/token`）
- **改动原因**：v1.0 只手工上传名单 JSON，弹幕 / 题目 / 答卷未入仓、无隐私处理（痛点 P6）。实现：`buildSnapshot()` 生成 7 个文件并脱敏（学号假名 `stu_` + sha256 前 10 位、明文学号仅末 2 位、姓名不导出、长数字串脱敏、进行中题目 `answer_key` 留空）；`exportLocalSnapshot()` 写入 `data/snapshots/<YYYY-MM-DD>_<课堂码>/<HHMMSS>/` 并记录 `archive_jobs`；`pushArchiveToGithub()` 先比较 `digest` 与最近一次 `pushed` 作业，相同则返回 `unchanged` 不请求 GitHub，不同则经 Git Data API 以 blobs → trees → commits → PATCH ref（`force:false`）单次提交 7 个文件，冲突（422/409/fast-forward）重取 HEAD 最多 3 次，最终失败返回 502 中文原因并保留本地快照。
- **验证命令**：`node --test "tests/archive.test.mjs"`；`node --test "tests/api.test.mjs"`
- **结果**：通过。脱敏函数与 digest 确定性、mock GitHub 单提交 7 文件、无变化不重复推送、冲突重试 `attempts=2`、连续冲突 3 次返回 502 且本地 7 文件仍在、未配置仓库/Token 返回 400 且零网络请求全部通过。

## [feat(fairness)] 可复核随机点名与公平审计

- **改动文件**：`05-实施成果/server/rollcall.mjs`、`05-实施成果/server/audit.mjs`、`05-实施成果/server/app.mjs`（`POST .../rollcall`、`POST .../rollcall/:rid/verify`、`GET .../rollcalls`、`GET .../audit`、`POST /api/student/rollcall/:rid/confirm`）、`05-实施成果/public/js/teacher.mjs`（随机点名与公平审计分区）、`05-实施成果/public/js/student.mjs`（被点时「我在这里」、底部「点名」标签）
- **改动原因**：v1.0 无点名、无公平审计（痛点 P7）。实现：候选池为出勤「正常 / 迟到」按学号升序；优先从历史被点次数最少的一组抽取；保存 `seed / pool / verify` 并可逐轮复算；仅被点学生能确认（其他人 403、重复 409）；审计列出秒答（<1500ms）、同设备多学号、预警弹幕、偏难题（≥2 人且正确率 <40%）四类线索并随结果返回规则原文，只提示不自动判罚。
- **验证命令**：`node --test "tests/api.test.mjs"`（点名与审计用例覆盖在集成测试文件中）
- **结果**：通过。点名创建即 `verify.pass=true`；非被点学生确认 403、被点学生确认 200、重复确认 409；第二轮被点者与第一轮不同；审计四类线索均列出。

## [feat(ui)] 全新页面布局（教师侧边栏 7 分区 + 学生底部 5 标签；后续扩展为 9 分区 / 6 标签）

- **改动文件**：`05-实施成果/public/css/app.css`、`05-实施成果/public/index.html`、`05-实施成果/public/teacher.html`、`05-实施成果/public/student.html`、`05-实施成果/public/js/api.mjs`、`05-实施成果/public/js/ui-util.mjs`、`05-实施成果/public/js/index.mjs`、`05-实施成果/public/js/teacher.mjs`、`05-实施成果/public/js/student.mjs`
- **改动原因**：v1.0 页面功能零散、体验粗糙（P4、P5 的界面侧）；页面结构与交互均由本人独立设计：入口页双标签（教师登录 / 学生进入课堂）；教师端左侧课堂切换 + 7 个分区（后续 `[feat(ai)]` 增加「AI 答疑」、`[feat(teaching)]` 增加「课件放映」「教材阅读」，现为 9 分区）+ 顶部课堂码复制与同步状态胶囊；学生端移动优先单列 + 底部 5 标签（后续 `[feat(ai)]` 增加「AI答疑」、`[feat(teaching)]` 增加「教材」，现为 6 标签），`.stu-tab` 44px、`.opt-btn` 46px、`.btn` 40px 的触控高度。
- **验证命令**：`node --check public/js/*.mjs`；冒烟脚本 `curl` 访问 `/`、`/teacher.html`、`/student.html`、`/css/app.css`、`/js/teacher.mjs`
- **结果**：语法检查通过；冒烟输出 5 个资源全部 200，`/classflow-alive` 返回 204；`tests/api.test.mjs` 页面与路径穿越用例通过。

## [test] 自动化测试套件与缺陷修复

- **改动文件**：`05-实施成果/tests/helpers.mjs`、`roster.test.mjs`、`sync.test.mjs`、`auth.test.mjs`、`stats.test.mjs`、`api.test.mjs`、`archive.test.mjs`、`security.test.mjs`、`ai.test.mjs`、`textbook.test.mjs`、`05-实施成果/package.json`（`test` 脚本改为 `node --test "tests/*.test.mjs"`）
- **改动原因**：为 D6 提供可重复运行的证据，并覆盖 A1–A5 的关键验收点与安全边界。
- **验证命令**：`npm test`（等价于 `node --test "tests/*.test.mjs"`）
- **结果**：43 项测试全部通过（`evidence/test-output.txt`，9 个测试文件；其中 `ai.test.mjs` 的 7 项与 `textbook.test.mjs` 的 5 项为后续 AI 答疑、课件放映与教材阅读扩展）。测试期间发现并修复的真实缺陷见 `docs/06-测试报告.md` 第 3 节：
  1. `server/roster.mjs` 误引用不存在的 `./util-shim.mjs` 导致模块加载失败 → 改为 `./util.mjs` 与 `./db.mjs`；
  2. `server/archive.mjs` 把导出时刻 `exported_at` 写进 `summary.csv`，导致同一份数据每次导出 `digest` 都变化、`unchanged` 幂等去重永远失效 → 移除 `summary.csv` 的 `exported_at`（导出时刻只保留在 `manifest.json.exportedAt`），修复后 TC-18 通过；
  3. `server/app.mjs` 的 `/sync` 未按角色过滤事件，学生视角可能收到教师专属的 `answer_submit` → 仅教师视角追加该事件；
  4. `server/cloud-gateway.mjs` 的 `fetchDanmaku()` 原来把完整学号 `senderNo` 原样下发给学生视角，学生可在同步响应中看到同班同学的学号 → 学生视角改为打码 `******01` 并下发 `mine` 标记（`public/js/student.mjs` 改用 `mine` 高亮本人消息），教师视角保持完整学号；同步补充测试断言。

## [chore] 仓库规范与配置模板

- **改动文件**：`.gitignore`、`05-实施成果/package.json`、`05-实施成果/classflow.config.example.json`、`05-实施成果/data/.gitkeep`、`README.md`、`05-实施成果/README.md`
- **改动原因**：防止本机凭据、SQLite 数据与快照进入版本库；提供零依赖启动与测试脚本；说明项目结构与交付物索引。
- **验证命令**：`git status --short`；`node --test "tests/security.test.mjs"`
- **结果**：`.gitignore` 排除 `classflow.config.json`、`05-实施成果/data/*`（保留 `.gitkeep`）、`*.bak`、`*.log`；安全测试通过；仓库中仅保留字段为空的配置模板。

## [docs] D1–D8 交付文档

- **改动文件**：`docs/01-规划与可行性.md`、`docs/02-需求分析.md`、`docs/03-总体设计.md`、`docs/04-详细设计.md`、`docs/06-测试报告.md`、`docs/07-部署交付.md`、`docs/08-AI交互过程证明.md`、`08-AI交互过程证明/.gitkeep`、`CHANGELOG.md`
- **改动原因**：按课程期末上机考试设计要求完成 8 个交付物中的前 7 个，D8 按真实交互如实声明并预留原始记录附件位。
- **验证命令**：文档中每条追踪矩阵编号与源码文件 / 测试用例逐一核对（见 D2 §5 与 D6 用例表）；Mermaid 代码块用围栏格式直接可读
- **结果**：8 份文档齐全；D7 的现场演示记录表与时间日志留待本人现场填写，D8 原始对话导出待本人从真实对话客户端导出后放入 `08-AI交互过程证明/`（不补造、不伪造）。

## 过程化课堂数据入仓说明（C 版本管理与数据留存）

- **路径**：GitHub 归档仓库 `classroom-data/<YYYY-MM-DD>_<课堂码>/<HHMMSS>/`，每次 7 个文件（`roster.csv`、`messages.csv`、`questions.csv`、`answers.csv`、`rollcalls.csv`、`summary.csv`、`manifest.json`）；本地副本在 `05-实施成果/data/snapshots/`（被 `.gitignore` 排除）。
- **格式**：6 张 UTF-8 CSV（无 BOM，便于 git diff 与脚本处理；答题统计导出 CSV 另带 BOM 以适配 Excel）；`manifest.json` 为 2 空格缩进 JSON，`schema = "kemai-classroom-archive/1.0"`。
- **字段**：见 `docs/04-详细设计.md` §2.3 字段口径表。
- **提交频率**：教师手动触发，建议每堂课结束推送一次；课中可只导出本地快照。相同 `digest` 不重复提交；提交信息格式 `chore(archive): 课堂快照 <课堂码> <HHMMSS>`。
- **隐私处理**：不导出姓名；学号假名化（`stu_` + sha256 前 10 位）且明文学号仅保留末 2 位；备注 / 弹幕长数字脱敏并截断；进行中题目答案列留空；`manifest.privacy` 自描述规则。

## [fix(student)] 学生端弱网/初始化失败时发弹幕报空指针（现场问题 DEF-06）

- **改动文件**：`05-实施成果/public/js/student.mjs`（`init()`、`ensurePoller()`、弹幕提交回调、`#sSyncPill` 点击与 `visibilitychange` / `pageshow` 处理）、`05-实施成果/tests/api.test.mjs`（弹幕发送接口返回 `id / createdAt / warnReason` 字段断言）、`docs/06-测试报告.md`（缺陷表新增 DEF-06）
- **改动原因**：手机端（微信内置浏览器）打开学生端时，首屏 `GET /api/auth/me` 偶发失败会让 `init()` 中断且不再重试，`poller` 一直为 `null`、状态胶囊停在「连接中」；此时点发送弹幕会先 POST 成功再在 `poller.wake()` 抛 `Cannot read properties of null (reading 'wake')`，用户看到红色报错且看不到自己的弹幕。另外手机切后台再回来时原实现没有补拉机制。
- **验证命令**：`node --check public/js/student.mjs`；`node --test "tests/*.test.mjs"`；无头 Chrome 对临时端口 3110 的复现脚本（先拦截 `*api/auth/me*` 模拟首屏失败 → 发送弹幕 → 解除拦截点击状态胶囊 → 再发一条）
- **结果**：43 项测试全部通过；复现脚本输出：拦截期间「未连接 · 点此重试」，发送弹幕立即本地回显「我 · 弱网下发的弹幕」且无异常；解除拦截点击胶囊后恢复「已连接」，后续弹幕正常出现。正常路径复测「已连接」、发送后立刻显示弹幕、无控制台异常。

## [docs(isad)] D8 原始附件归档（本人上传的 32 张真实会话截图）

- **改动文件**：`08-AI交互过程证明/01.png`–`32.png`（新增 32 张，移除 `.gitkeep`）、`docs/08-AI交互过程证明.md`（重写为以 32 张截图索引为主、阶段交互文字续录、人机分工/采纳弃用/核验记录更新）、`docs/07-部署交付.md`（§5 AI 交互归档说明同步）、`README.md`（D8 附件与待办事项同步）
- **改动原因**：本人确认 D8 原始附件采用此前上传的真实会话截图，不再另行导出；D8 的附件状态与目录说明与仓库实际内容一致。
- **验证命令**：`ls 08-AI交互过程证明 | wc -l`；逐条核对 D8 §2 索引路径存在；`grep -rn "待本人导出" docs/ README.md`；`git status --short`
- **结果**：附件目录共 32 张（`01.png`–`32.png`），数量与索引一一对应；文档中不再有「待本人导出附件」的过期表述；`23.png` 的 API Key 仍为已打码状态；7 条关键交互按原文如实列入 D8 §6（其后 E-08 续录新增 AI 提问功能），未补造截图。

## [feat(ai)] 学生 AI 答疑（服务端受控代理、提示词不含答案、限频、教师可回看）

- **改动文件**：
  - 服务端：新增 `05-实施成果/server/ai.mjs`；修改 `server/db.mjs`（新增 `ai_qa` 表与两个索引）、`server/cloud-gateway.mjs`（`getStudentState()` 返回 `ai:{enabled}`）、`server/app.mjs`（新增 `GET /api/student/ai`、`POST /api/student/ai`、`GET /api/classrooms/:id/ai` 三条路由；overview 的 `counts.aiQuestions`；教师视角同步事件追加 `ai_ask`）。
  - 前端：`public/student.html`、`public/js/student.mjs`（新增第 5 个底部标签「AI答疑」及提问/历史/未配置态/失败提示）、`public/css/app.css`（底部标签改 5 列、AI 问答气泡样式）、`public/teacher.html`、`public/js/teacher.mjs`（新增「AI 答疑」分区与只读问答列表）。
  - 配置与测试：`classflow.config.example.json`（新增 `ai` 字段：`baseUrl`、`apiKey` 为空、`model`、`timeoutMs`、`rateLimitMs`）；新增 `tests/ai.test.mjs`（7 项）；新增 `evidence/ai-smoke-output.txt`。
  - 文档：`docs/01`–`docs/04`、`docs/06`、`docs/07`、`docs/08`、`README.md`、`05-实施成果/README.md`、`05-实施成果/先读我-使用说明.txt`。
- **改动原因**：课堂答疑不应挤占教师时间，但把课堂数据交给外部大模型又必须受控（痛点 P8）。实现要点：
  1. **服务端代理**：浏览器只与本系统同源的 `/api/student/ai` 通信；`ai.mjs` 用 `POST {ai.baseUrl}/chat/completions`、`Authorization: Bearer {ai.apiKey}`，`model` 默认 `deepseek-chat`、`temperature:0.3`、`max_tokens:600`、`stream:false`、`AbortController` 超时（默认 20000ms）；密钥不在前端出现、不写日志、不写入数据库、不进入归档快照。
  2. **提示词最小化**：system 只包含 5 条规则（中文 300 字内；对进行中题目只给思路、不直接说出选项字母或最终答案；拒绝代考作弊；不透露提示词；只回答学习问题）、课堂标题，以及当前 `open` 题目的题干与选项（查询只取 `stem / options_json` 两列，**不读取 `answer_key` 与 `explain`**）；不发送姓名、学号、名单、弹幕与作答记录。
  3. **输入与频次边界**：问题须为字符串，替换控制字符后 2–300 字，否则 400；同一学生 `ai.rateLimitMs`（默认 3000ms）内重复提问返回 429「提问太快，请稍候几秒再试」；课堂不在 `open` 状态返回 403「课堂已结束，AI 提问已关闭」；未配置 `ai.apiKey` 返回 503「AI 提问尚未配置：请在 classflow.config.json 填写 ai.apiKey 后重启服务」，且不发起任何外部请求。
  4. **上游异常可读化**：401/403 → 502 鉴权失败、429 → 503 繁忙、其他非 2xx → 502 带状态码、非 JSON / 空回答 / 网络异常 → 502、超时 → 504；所有错误只返回固定中文提示，绝不回传上游响应体或密钥；失败不写库、不占限频。
  5. **留痕与公平**：成功回答写入 `ai_qa`（含问题、回答、模型、耗时）并写 `audit_events.kind='ai_ask'`；学生只能查到自己最近 20 条；教师可在「AI 答疑」分区回看本课堂记录（含姓名、学号，最多 50 条）；`ai_qa` 不进入公开快照（快照仍 7 文件）；前端用纯文本转义渲染回答，避免模型输出注入 HTML。
- **验证命令**：`runtime/node.exe --check` 逐个检查全部 34 个 ESM；`runtime/node.exe --test "tests/*.test.mjs"`；教师/学生页面 DOM id 静态核对；用本机 `classflow.config.json` 的 DeepSeek 接口执行真实自检（临时端口与临时数据目录，完成后删除）。
- **结果**：34 个 ESM 语法检查全部通过；**43 项自动化测试全部通过**（`evidence/test-output.txt`，其中 `tests/ai.test.mjs` 7 项覆盖未配置 503、成功落库与教师/学生可见性、提示词不含答案与解析、参数校验与限频 429、结束课堂 403、7 类上游异常映射且密钥不回显、接口鉴权 401）。真实接口自检输出见 `evidence/ai-smoke-output.txt`：`ai.enabled: true`，学生提问返回 200，模型 `deepseek-flash`、耗时 1676ms、回答 398 字（主键/外键区别，未直接给出选项字母），学生历史 1 条、教师列表可见该生，立即再问返回 429「提问太快，请稍候几秒再试」。AI 答疑一次通过，未产生新缺陷（缺陷总数仍为 6）。

## [feat(teaching)] 基础课件放映与在线数字教材阅读（`/textbook/*` 只读托管）

- **改动文件**：
  - 服务端：新增 `05-实施成果/server/textbook.mjs`（`createTextbook({rootDir})` → `exists()` / `index()` / `resolve(rel)`；`index()` 缓存 `textbook/index.json`，目录缺失返回空清单；`resolve()` 统一 `decodeURIComponent`、反斜杠归一、越界抛 `AppError(403,"禁止访问教材目录外的文件")`、不存在返回 `null`、解码失败抛 400）；修改 `server/app.mjs`（在 `public/` 静态托管之前新增 `/textbook`、`/textbook/index.json`、`/textbook/<相对路径>` 只读路由：空路径 302 到教材目录页，`index.json` 以 JSON 返回，目录缺失 404「教材资源未准备：请在 05-实施成果 目录运行 npm run prep-textbook」，其余经 `resolve()` 后 `sendFile(..., { cacheControl: "public, max-age=3600" })`，不做登录拦截但不暴露 `textbook/` 之外的文件）；修改 `server/http-util.mjs`（`MIME` 扩展 `md / txt / jpeg / webp / gif / mp4 / webm / mp3 / wav / pdf / docx / xlsx / woff / woff2 / ttf`；`sendFile()` 新增 `cacheControl` 参数，默认 `no-cache` 保持其余静态资源行为不变）；修改 `package.json`（新增 `prep-textbook` 脚本）。
  - 资源生成：新增 `05-实施成果/tools/prep-textbook.mjs`（默认从同级 `isad-src/-ISAD-main` 读取，支持 `--src` / `--out` 与环境变量 `CLASSFLOW_TEXTBOOK_SRC` / `CLASSFLOW_TEXTBOOK_OUT`；复制 `html教材/` 14 个文件、`app.js`、`style.css`、`pages/appendix.html`，复制被 HTML/CSS 引用的 `media/` 资源 87 个与 `images/ppt/` 812 张 PPT 图片（教材正文 754 处图片引用全部覆盖），并写入 `index.json` 清单；生成 `05-实施成果/textbook/` 共 917 个文件、约 104 MB，9 章教材 + 17 组 PPT 共 812 页，随仓库入库，运行只读）。
  - 前端：`public/teacher.html`（侧栏在「随堂互动」与「AI 答疑」之间新增「课件放映」「教材阅读」，共 9 分区；`#sec-slides` 含 `slideDeckInfo / slideChapter / btnSlideLoad / slideFiles / slideStageCard / slidePageInfo / btnSlidePrev / btnSlideNext / btnSlideFull / slideStage`；`#sec-book` 含 `bookChapter / btnBookOpen / btnBookHome / bookNewTab / bookFrame`）；`public/js/teacher.mjs`（`ensureTextbookIndex / initSlidesSection / setSlides / renderSlide / goSlide / revokeLocalSlides / isSlideFullscreen / initBookSection`；键盘 `← → ↑ ↓ 空格 PageUp PageDown Home End` 仅在「课件放映」可见且课件非空时生效；`requestFullscreen()` / `exitFullscreen()` 与 `fullscreenchange` 同步按钮文字；本地图片按文件名数字顺序排序、`URL.createObjectURL()` 生成临时地址、切换或离开时 `revokeObjectURL()` 释放）；`public/student.html`（「答题」之后新增第 3 个底部标签「教材」`#tab-book` 与 `sBookChapter / sBookOpen / sBookHome / sBookFrame`）；`public/js/student.mjs`（`ensureBookIndex / openBookFrame`，标签数组 6 项、切到「教材」时懒加载 iframe，无资源时提示「未找到教材资源，请联系教师」）；`public/css/app.css`（`.student-tabs` 由 5 列改 6 列；新增 `.field-inline`、`.slide-stage`、`.slide-img`、`#slideStageCard:fullscreen` 系列、`.book-frame`、`.book-frame-mobile`）。
  - 测试与证据：新增 `05-实施成果/tests/textbook.test.mjs`（5 项，TC-34–TC-38）；新增界面冒烟截图 `evidence/ui-slides.png`、`ui-book.png`、`ui-student-book.png`；刷新 `evidence/test-output.txt`（43 项）。
  - 文档：`docs/01-规划与可行性.md`（P9、G5、MoSCoW、R7、M0–M6、计数）、`docs/02-需求分析.md`（UC24 / UC25、US-08、FR-18 / FR-19、NFR-11、追踪矩阵）、`docs/03-总体设计.md`（架构图、M5E、路由表、§4.5）、`docs/04-详细设计.md`（§2.7、分区 4–9、图 D4-4 / D4-5 / D4-7、T-13、残余风险）、`docs/06-测试报告.md`（TC-34–TC-38、执行记录、界面冒烟、R-10）、`docs/07-部署交付.md`（演示脚本 16 步、`/textbook` 说明、43 项、D8 归档说明）、`README.md`、`05-实施成果/README.md`、`05-实施成果/先读我-使用说明.txt`。
- **改动原因**：教材自带 PPT 与数字教材原先只能靠系统外的文件/浏览器打开，课堂内无法直接取用（新增痛点 P9，对应目标 G5「课件可放映、教材可在线阅读（基础）」）。按本项目设计补齐基础能力，范围为方向 4 的「基础覆盖」（MoSCoW Should）：① 教师端「课件放映」按章放映教材 PPT（9 章教材对应 17 组 p01–p17、共 812 张图片），按钮与键盘翻页、首尾禁用、全屏放映；另支持「导入本地图片…」临时课件（JPG/PNG/WebP，按文件名排序；`.pptx` 不直接解析，需先导出图片）；② 教师端「教材阅读」与学生端「教材」标签用同源 iframe 阅读 9 章数字教材（章节下拉、打开章节、教材目录，教师端另有新窗口打开）；③ 教材与 PPT 静态资源随仓库离线分发，经 `/textbook/*` 只读托管，`server/textbook.mjs` 把读取范围限制在 `textbook/` 内（路径穿越返回 403 / 404），防止借静态路由读取服务器源码或配置；④ 课件放映与教材阅读不读写课堂数据库，本地图片课件只在浏览器内以临时地址放映、不上传服务器、不写入 SQLite，与课堂数据隔离。
- **验证命令**：`runtime/node.exe --check` 逐个检查全部 34 个 ESM；`runtime/node.exe tools/prep-textbook.mjs`；`runtime/node.exe --test "tests/*.test.mjs"`；`npm test`（等价 `node --test "tests/*.test.mjs"`）；无头 Chrome 界面冒烟（临时端口 + 临时数据目录，打开教师端与学生端并真实点选课件放映、教材阅读与学生端教材标签）。
- **结果**：34 个 ESM 语法检查全部通过；**43 项自动化测试全部通过**（9 个测试文件、9 个套件 0 失败，`evidence/test-output.txt`）；新增 `tests/textbook.test.mjs` 5 项覆盖 `index.json` 结构（9 章、17 组、812 页、`key` 升序）、`/textbook` 302 与章节页 / 样式（`max-age=3600`）/ 脚本 / PPT 图片（`image/jpeg` 且 `FF D8` 开头）可离线访问、6 种路径穿越写法被拒且不泄露（`/textbook/..%5c..%5cpackage.json` 403「禁止访问教材目录外的文件」、`/textbook/../server/app.mjs` 404、目录与不存在图片 404、POST 405）、`createTextbook` 空目录不抛异常与越界解析 403、教师端 9 分区（`slides` 在 `book` 前）与学生端 6 标签的页面结构；界面冒烟结果：`chapters=9 / decks=17 / totalSlides=812`，侧栏 9 项，第 1 章 PPT 页信息「第 1 章 PPT · 第 1 / 22 页」→「下一页」第 2 页 → 键盘 `→` 第 3 页（`p01_007.jpg`），教材 iframe 载入 `ch03.html` / `ch01.html`，学生端 390×844 底部 6 标签且整页无横向滚动（教材页在 iframe 内横向滚动），控制台无错误；三张截图见 `evidence/ui-slides.png`、`ui-book.png`、`ui-student-book.png`。课件放映与教材阅读一次通过，未产生新缺陷（缺陷总数仍为 6）。

## [docs(d8)] D8 归档与附件目录整理（`docs/08-AI交互过程证明_图片/`）

- **改动文件**：`docs/08-AI交互过程证明.md`（采用本人提供的原文，内容未作改动）、`08-AI交互过程证明/` → `docs/08-AI交互过程证明_图片/`（`git mv`，32 张截图 `01.png`–`32.png` 随迁）、`docs/07-部署交付.md`（§1.4 Issue 模板、§1.6 演示脚本、§5 AI 交互归档的路径说明）、`README.md`、`05-实施成果/README.md`（附件目录与说明）。
- **改动原因**：本人明确要求 D8 直接采用其提供的原文且不作修改；D8 正文中的图片引用为 `08-AI交互过程证明_图片/xx.png`，将附件目录放在 `docs/` 下可使相对引用直接可用，同时其余文档中的 D8 路径说明需与仓库实际位置一致。
- **验证命令**：`cmp docs/08-AI交互过程证明.md <源文件>`（一致）；`ls docs/08-AI交互过程证明_图片 | wc -l`（32）；D8 内全部图片引用路径存在性检查；`git status --short`。
- **结果**：`docs/08-AI交互过程证明.md` 与本人提供的原文逐字节一致；附件 32 张与 D8「附件逐条索引（01–32）」一一对应，`23.png` 的 API Key 仍为已打码状态；D8 正文按要求未改。
## [docs(wording)] 统一项目口径：去除版本号表述，明确为本人独立完成

- **改动文件**：`README.md`、`CHANGELOG.md`、`docs/01-规划与可行性.md`–`docs/04-详细设计.md`、`docs/06-测试报告.md`、`docs/07-部署交付.md`、`05-实施成果/README.md`、`05-实施成果/先读我-使用说明.txt`、`05-实施成果/package.json`（`version` 为 `1.0.0`、描述去除「重构版」）、`05-实施成果/Start.cmd`（窗口标题）、`05-实施成果/public/index.html` 与 `public/teacher.html`（页面标题 `CLASSFLOW`）、`05-实施成果/server/archive.mjs`（归档 `User-Agent`）、`05-实施成果/server/db.mjs`（文件头注释）。
- **改动原因**：交付文档与页面统一以「课脉 · ClassFlow」称呼本系统，项目文件、页面与说明中不再出现版本号、「重构版」「旧版」等表述；项目简介与各说明书统一写为「以课程组发放的 ClassFlow v1.0 原型为基线、由本人独立完成」。
- **验证命令**：全文检索 `2.0`、`CLASSFLOW 2`、`重构`、`旧版`、`旧作业`、`重新设计`、`重建` 等词（课程教材目录 `textbook/`、便携运行时 `runtime/` 与 D8 证明原文除外）；`runtime/node.exe --test "tests/*.test.mjs"`。
- **结果**：项目文件与页面中不再有版本号与重构表述，业务代码与测试断言未受影响；43 项自动化测试全部通过（`tests 43 / pass 43 / fail 0`）；页面标题、归档请求头与文档描述一致。
## [docs(d7)] 补记课堂现场验收记录（2026-12-25 18:48 验收通过）

- **改动文件**：`docs/07-部署交付.md`（§1.4 Issue 模板「现场演示与验证」、§1.5 课堂现场演示与验证记录表）、`docs/06-测试报告.md`（未执行项如实说明中 TC-26 的现场验收状态）、`README.md`（待本人完成事项第 2 条）。
- **改动原因**：课堂验收已于 2026-12-25 18:48 完成并通过；按要求把验收结论补记到交付文档，使 §1.4 Issue 模板与 §1.5 记录表可直接摘录提交。地点、验证人信息、提问与答复、验证人签字四项无法由本人确认的事实仍留作「待本人填写」，不编造。
- **验证命令**：`grep -n "2026-12-25 18:48\|验收通过\|待本人填写" docs/07-部署交付.md README.md docs/06-测试报告.md`；`git diff --stat`。
- **结果**：§1.5 记录表演示时间为 2026-12-25 18:48、演示功能清单为 §1.6 脚本 16 项、运行结果「自动化测试 43 项全部通过；各演示环节按预期完成，未出现阻断性问题」、验证结论「通过」；地点、验证人、提问与答复、签字与 §4 时间日志保持待本人如实补填；D6 未执行项说明与 D7 验收结论一致；业务代码、测试与教材资源未改动，43 项测试口径不变。


## [feat(bonus)] 同文弹幕加分（副本新增）：超过 10 名不同学生发送相同文字弹幕时取前 10 名加分

- **改动文件**：`05-实施成果/server/bonus.mjs`（新建：`bonusSettings` / `normalizeDanmakuText` / `settleDanmakuBonus` / `listBonusBatches` / `listStudentBonus` / `bonusToCsv`）、`05-实施成果/server/db.mjs`（新增表 `bonus_batches`、`bonus_awards`）、`05-实施成果/server/cloud-gateway.mjs`（`sendDanmaku` 落库后结算并返回 `bonus`；`getStudentState` 返回 `bonus:{total,items}`）、`05-实施成果/server/app.mjs`（新增 `GET /api/classrooms/:id/bonus`、`GET /api/classrooms/:id/bonus.csv`；教师同步事件加 `bonus_award`）、`05-实施成果/public/teacher.html`（「随堂互动」右侧新增「弹幕加分榜」卡片）、`05-实施成果/public/js/teacher.mjs`（`renderBonus` / `loadBonus` 与同步刷新）、`05-实施成果/public/student.html`、`05-实施成果/public/js/student.mjs`（「互动」标签「我的加分」与触发提示）、`05-实施成果/public/css/app.css`（加分榜样式）、`05-实施成果/classflow.config.example.json`（新增 `danmakuBonus` 默认配置）、`05-实施成果/tests/bonus.test.mjs`（新建 7 项）、`05-实施成果/evidence/test-output.txt`（50 项通过）、`05-实施成果/evidence/ui-bonus.png`、`ui-bonus-student.png`（界面冒烟截图）、`README.md`、`05-实施成果/README.md`、`docs/01-规划与可行性.md`、`docs/02-需求分析.md`（US-09、FR-20、NFR-12、追踪与评分表）、`docs/03-总体设计.md`（模块 M3F 与 §4.6）、`docs/04-详细设计.md`（§2.8 规则与 DDL、13 张表）、`docs/06-测试报告.md`（TC-39~TC-45、R-11、50 项）、`docs/07-部署交付.md`（演示脚本第 17 步）。
- **改动原因**：课堂互动增强需求——当超过 10 名不同学生同时发送相同文字弹幕（如统一回复答案）时，自动按首次发送顺序统计前 10 名学生并各加 1 分，教师可查看加分榜与导出 CSV，学生可在「互动」中看到自己的加分；同一学生重复发送只计 1 人、时间窗外旧弹幕不计、同一文字只结算一次、空白差异归一化，规则可通过 `config.danmakuBonus` 调整。
- **验证命令**：`cd 05-实施成果 && runtime/node.exe --test "tests/bonus.test.mjs"`；`runtime/node.exe --test "tests/*.test.mjs"`；无头 Chrome 冒烟（注入教师 / 学生 Cookie 打开真实页面，11 人同文弹幕触发后检查加分榜、学生「我的加分」与控制台错误）。
- **结果**：`tests/bonus.test.mjs` 7 项全部通过（TC-39~TC-45），全量 50 项测试通过（`tests 50 / pass 50 / fail 0`，10 个测试文件）；界面冒烟教师端加分榜显示「已触发 1 组 · 10 人次 · 共 10 分」与第 1–10 位名单、学生端显示「我的加分 +1 分」「「答案选 B」第 1 位」，控制台无错误；未发现新缺陷（缺陷总数仍为 6）。
