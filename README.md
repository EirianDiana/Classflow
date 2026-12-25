# 课脉 · ClassFlow 2.0（isad-classflow-2548403007）

> 《信息系统分析与设计》期末上机考试提交仓库
> 作者：2548403007戴欣阳

## 项目简介

本项目以课程组发放的 ClassFlow v1.0 模糊原型为基线，**重新设计并独立实现**了一套面向真实课堂的互动与过程数据平台「课脉 · ClassFlow 2.0」：浏览器端原生 HTML/CSS/ESM + Node.js 零第三方依赖服务端 + 本地 SQLite 事实源 + GitHub 归档仓库快照。它覆盖名单导入健壮性（A1）、轮询同步可靠性（A2）、教师身份改进（A3）、答题统计增强（A4）、过程化课堂数据入仓（A5），并额外实现可复核随机点名与公平审计（重点方向 2），以及受控的学生 AI 答疑（服务端代理调用 DeepSeek 兼容接口，提示词不含答案与个人信息，提问可留痕、教师可回看）。

> 说明：本仓库不包含此前基于他人作品整理的旧版作业的任何代码与文档；旧版作业保存在其他目录与仓库，相关情况由本人向任课教师如实说明。

## 交付物索引

| 编号 | 交付物 | 位置 |
| --- | --- | --- |
| D1 | 规划与可行性报告 | [`docs/01-规划与可行性.md`](docs/01-规划与可行性.md) |
| D2 | 需求分析说明书 | [`docs/02-需求分析.md`](docs/02-需求分析.md) |
| D3 | 总体设计说明书 | [`docs/03-总体设计.md`](docs/03-总体设计.md) |
| D4 | 详细设计说明书 | [`docs/04-详细设计.md`](docs/04-详细设计.md) |
| D5 | 实施成果 + 变更说明 | [`05-实施成果/`](05-实施成果/) + [`CHANGELOG.md`](CHANGELOG.md) |
| D6 | 测试报告 | [`docs/06-测试报告.md`](docs/06-测试报告.md)（证据：`05-实施成果/evidence/`） |
| D7 | 部署交付手册 | [`docs/07-部署交付.md`](docs/07-部署交付.md) |
| D8 | AI 交互过程证明 | [`docs/08-AI交互过程证明.md`](docs/08-AI交互过程证明.md)（原始附件目录：`08-AI交互过程证明/`） |

## 快速开始

**Windows 一键启动（课堂现场推荐）**：双击 `05-实施成果\Start.cmd`。首次运行会提示设置教师口令（至少 8 位），随后自动打开教师工作台；窗口不要关闭。本机已放置便携版 `05-实施成果\runtime\node.exe`（v24.24.0，已被 `.gitignore` 排除，不随仓库提交）。

```bash
cd 05-实施成果
npm run set-password -- "你的课堂口令"   # 至少 8 位；只写入 scrypt 哈希
npm start                                # 默认 http://127.0.0.1:3000/ （端口占用自动顺延）
npm test                                 # 38 项自动化测试
```

- 运行环境：Node.js ≥ 22.5（开发与验证使用 v24.24.0），零第三方依赖，无需 `npm install`。
- 教师工作台：`http://127.0.0.1:<端口>/`；学生端：`http://<教师电脑局域网 IP>:<端口>/`（用 6 位课堂码 + 学号 + 姓名进入）。
- 教师端上课顺序：口令登录 → 新建课堂 → 复制课堂入口链接/课堂码 → 教师端「名单与出勤」导入名单并标出勤 → 学生扫码/输码进入 → 「随堂互动」发题/收题/统计/看弹幕 → 学生「AI答疑」提问、教师「AI 答疑」回看 → 「随机点名」→ 「数据归档」导出快照（可选推送 GitHub）→ 「公平审计」。
- 归档到 GitHub（可选）：编辑 `05-实施成果/classflow.config.json` 的 `archive.repo` / `archive.branch` / `archive.token`（本机配置已被 `.gitignore` 排除，仓库只留字段为空的 `classflow.config.example.json`）。
- AI 答疑（可选）：在同一本机配置的 `ai.baseUrl`（默认 `https://api.deepseek.com/v1`）/ `ai.model`（默认 `deepseek-chat`）/ `ai.apiKey` 填入可用密钥后重启服务；未配置时学生端「AI答疑」显示「未配置」并禁用输入，其余功能不受影响。密钥只在服务端使用，永不下发浏览器、不写入仓库与日志。

## 目录结构

```text
isad-classflow-2548403007/
├─ README.md                    本文件
├─ CHANGELOG.md                 D5 变更说明（改动文件 / 原因 / 验证命令 / 结果）
├─ .gitignore                   排除本机配置、运行数据与日志
├─ docs/                        D1–D4、D6–D8 文档
├─ 08-AI交互过程证明/           D8 原始附件（本人上传的真实会话截图 01.png–32.png，共 32 张）
└─ 05-实施成果/
   ├─ Start.cmd                 Windows 一键启动（生成配置、设置口令、打开浏览器）
   ├─ runtime/node.exe          本机便携 Node 运行时（v24.24.0，不入库）
   ├─ README.md                 运行与模块说明
   ├─ package.json              start / set-password / test 脚本（零依赖）
   ├─ classflow.config.example.json  配置模板（敏感字段为空）
   ├─ server/                   14 个服务端 ESM 模块（含 `ai.mjs` 服务端 AI 代理）
   ├─ public/                   入口页 / 教师工作台 / 学生端 + CSS + 6 个前端 ESM
   ├─ tools/set-password.mjs    写入教师口令 scrypt 哈希
   ├─ tools/launch.mjs          一键启动引导（首次设置口令后启动服务）
   ├─ tests/                    8 个测试文件 + helpers（38 项测试）
   ├─ evidence/                 test-output.txt、smoke-output.txt、ai-smoke-output.txt
   └─ data/                     .gitkeep（运行数据与快照不入库）
```

## 完成情况与待本人完成事项

- 已完成并验证：38 项自动化测试全部通过（`05-实施成果/evidence/test-output.txt`）；真实启动冒烟 14 步通过（`05-实施成果/evidence/smoke-output.txt`）；AI 答疑真实接口自检通过（`05-实施成果/evidence/ai-smoke-output.txt`，DeepSeek 接口正常返回中文回答，3 秒内重复提问返回 429「提问太快」）；31 个 ESM 文件 `node --check` 全部通过；D1–D7 文档与 D8 证明文档已完成。
- **须由本人完成、当前留空未编造**：
  1. 在 GitHub 创建公开仓库并推送本目录的 `main` 分支（建议仓库名 `isad-classflow-2548403007`）；
  2. D8 原始附件已放入：沿用本人上传的真实会话截图 `08-AI交互过程证明/01.png`–`32.png`（共 32 张，`23.png` 的 API Key 已打码）；重建阶段 7 条关键交互与 E-08（新增 AI 提问功能）已在 D8 §6 以文字续录，未补造截图；
  3. 课堂现场演示与验证后，填写 `docs/07-部署交付.md` §1.5 记录表（演示时间、地点、验证人、运行结果、提问答复、签字）与 §4 时间日志；
  4. 在课程指定仓库提交 GitHub Issue：标题 `[期末上机] 2548403007-戴欣阳`，正文包含本仓库完整 https 链接、D8 路径与现场验证情况；
  5. 就旧版作业（基于他人作品）的情况向任课教师如实说明。
