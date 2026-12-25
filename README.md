# 课脉 · ClassFlow 2.0（isad-classflow-2548403007）

> 《信息系统分析与设计》期末上机考试提交仓库
> 作者：2548403007戴欣阳
> 公开仓库：<https://github.com/EirianDiana/Classflow>（`main` 分支，20 个语义化提交）

## 项目简介

本项目以课程组发放的 ClassFlow v1.0 模糊原型为基线，**重新设计并独立实现**了一套面向真实课堂的互动与过程数据平台「课脉 · ClassFlow 2.0」：浏览器端原生 HTML/CSS/ESM + Node.js 零第三方依赖服务端 + 本地 SQLite 事实源 + GitHub 归档仓库快照。它覆盖名单导入健壮性（A1）、轮询同步可靠性（A2）、教师身份改进（A3）、答题统计增强（A4）、过程化课堂数据入仓（A5），并额外实现可复核随机点名与公平审计（重点方向 2）、受控的学生 AI 答疑（服务端代理调用 DeepSeek 兼容接口，提示词不含答案与个人信息，提问可留痕、教师可回看），以及基础教学资源整合：教材自带 PPT 按章逐页放映（键盘翻页 / 全屏 / 本地图片导入）与 9 章在线数字教材阅读（教师端与手机学生端均可打开，静态资源经 `/textbook/*` 只读托管并拒绝越界路径）。

> 说明：本仓库不包含此前基于他人作品整理的旧版作业的任何代码与文档；旧版作业仅保留在本人本地目录，相关情况由本人向任课教师如实说明。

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
| D8 | AI 交互过程证明 | [`docs/08-AI交互过程证明.md`](docs/08-AI交互过程证明.md)（原始附件目录：`docs/08-AI交互过程证明_图片/`，32 张） |

## 快速开始

**Windows 一键启动（课堂现场推荐）**：双击 `05-实施成果\Start.cmd`。首次运行会提示设置教师口令（至少 8 位），随后自动打开教师工作台；窗口不要关闭。本机已放置便携版 `05-实施成果\runtime\node.exe`（v24.24.0，已被 `.gitignore` 排除，不随仓库提交）。

```bash
cd 05-实施成果
npm run set-password -- "你的课堂口令"   # 至少 8 位；只写入 scrypt 哈希
npm start                                # 默认 http://127.0.0.1:3000/ （端口占用自动顺延）
npm test                                 # 43 项自动化测试
```

- 运行环境：Node.js ≥ 22.5（开发与验证使用 v24.24.0），零第三方依赖，无需 `npm install`。
- 教师工作台：`http://127.0.0.1:<端口>/`；学生端：`http://<教师电脑局域网 IP>:<端口>/`（用 6 位课堂码 + 学号 + 姓名进入）。
- 教师端上课顺序：口令登录 → 新建课堂 → 复制课堂入口链接/课堂码 → 教师端「名单与出勤」导入名单并标出勤 → 学生扫码/输码进入 → 「随堂互动」发题/收题/统计/看弹幕 → 「课件放映」选章节 PPT 逐页放映（`←`/`→`/空格 翻页、`Home`/`End` 首尾、全屏、可导入本地图片）→ 「教材阅读」按章打开数字教材 → 学生「AI答疑」提问、教师「AI 答疑」回看 → 「随机点名」→ 「数据归档」导出快照（可选推送 GitHub）→ 「公平审计」。学生端底部第 3 个标签「教材」可随时按章阅读数字教材。
- 归档到 GitHub（可选）：编辑 `05-实施成果/classflow.config.json` 的 `archive.repo` / `archive.branch` / `archive.token`（本机配置已被 `.gitignore` 排除，仓库只留字段为空的 `classflow.config.example.json`）。
- AI 答疑（可选）：在同一本机配置的 `ai.baseUrl`（默认 `https://api.deepseek.com/v1`）/ `ai.model`（默认 `deepseek-chat`）/ `ai.apiKey` 填入可用密钥后重启服务；未配置时学生端「AI答疑」显示「未配置」并禁用输入，其余功能不受影响。密钥只在服务端使用，永不下发浏览器、不写入仓库与日志。
- 课件放映与数字教材（内置，无需配置）：教材与 PPT 静态资源位于 `05-实施成果/textbook/`（9 章 `html教材/` + 17 组 `images/ppt/` 共 812 张图片 + `index.json` 清单，约 104 MB，随仓库分发），由服务端 `/textbook/*` 只读托管，无需登录即可访问媒体资源但不暴露 `textbook/` 之外的文件；如在其他机器上缺少该目录，可在 `05-实施成果` 目录运行 `npm run prep-textbook`（默认读取同级 `isad-src/-ISAD-main`，可用 `--src` 指定）重新生成。本地图片课件只支持 JPG / PNG / WebP（`.pptx` 请先导出为图片），导入的图片仅在浏览器内以临时地址放映、不上传服务器；教材页为桌面排版，手机端在 iframe 内横向滚动。

## 目录结构

```text
isad-classflow-2548403007/
├─ README.md                    本文件
├─ CHANGELOG.md                 D5 变更说明（改动文件 / 原因 / 验证命令 / 结果）
├─ .gitignore                   排除本机配置、运行数据与日志
├─ docs/                        D1–D4、D6–D8 文档
│  └─ 08-AI交互过程证明_图片/   D8 原始附件（真实会话截图 01.png–32.png，共 32 张，与 D8 正文引用一致）
└─ 05-实施成果/
   ├─ Start.cmd                 Windows 一键启动（生成配置、设置口令、打开浏览器）
   ├─ runtime/node.exe          本机便携 Node 运行时（v24.24.0，不入库）
   ├─ README.md                 运行与模块说明
   ├─ package.json              start / set-password / prep-textbook / test 脚本（零依赖）
   ├─ classflow.config.example.json  配置模板（敏感字段为空）
   ├─ server/                   15 个服务端 ESM 模块（含 ai.mjs AI 代理、textbook.mjs 教材静态托管）
   ├─ public/                   入口页 / 教师工作台 / 学生端 + CSS + 6 个前端 ESM
   ├─ tools/                    set-password.mjs 口令哈希、launch.mjs 启动引导、prep-textbook.mjs 生成教材资源
   ├─ textbook/                 教材与 PPT 静态资源（html教材/ 9 章、images/ppt/ 812 张、index.json，约 104 MB，入库）
   ├─ tests/                    9 个测试文件 + helpers（43 项测试）
   ├─ evidence/                 test-output.txt、smoke-output.txt、ai-smoke-output.txt、ui-*.png
   └─ data/                     .gitkeep（运行数据与快照不入库）
```

## 完成情况与待本人完成事项

- 已完成并验证：43 项自动化测试全部通过（`05-实施成果/evidence/test-output.txt`，9 个测试文件）；真实启动冒烟 14 步通过（`05-实施成果/evidence/smoke-output.txt`）；AI 答疑真实接口自检通过（`05-实施成果/evidence/ai-smoke-output.txt`，DeepSeek 接口正常返回中文回答，3 秒内重复提问返回 429「提问太快」）；课件放映与教材阅读界面冒烟通过（无头 Chrome 真实操作，`errors: none`，截图 `05-实施成果/evidence/ui-slides.png`、`ui-book.png`、`ui-student-book.png`）；34 个 ESM 文件（24 生产 + 9 测试 + 1 辅助）`node --check` 全部通过；D1–D7 文档与 D8 证明文档已完成。
- **仓库与提交**：公开仓库为 <https://github.com/EirianDiana/Classflow>（`main` 分支，保留 20 个语义化提交历史，本地 `origin` 已指向该仓库）。该仓库原先存放的旧版文件已全部移除并替换为本 2.0 项目的 8 项交付物（D1–D8），`main` 分支指向的提交历史与旧版提交无继承关系。
- **须由本人完成、当前留空未编造**：
  1. D8 已完成归档：`docs/08-AI交互过程证明.md` 已按要求替换为本人指定的那一版原文（未改动内容），32 张附件截图 `01.png`–`32.png`（`23.png` 的 API Key 已打码）放在 `docs/08-AI交互过程证明_图片/`，与 D8 正文中的图片引用路径一致。该版本记录的是早期原型实现的核验内容（`classroom.cjs` 等），与本仓库 2.0 重构实现的差异已在 `docs/07-部署交付.md` §5 如实说明；
  2. 课堂现场演示与验证后，填写 `docs/07-部署交付.md` §1.5 记录表（演示时间、地点、验证人、运行结果、提问答复、签字）与 §4 时间日志；
  3. 在课程指定仓库提交 GitHub Issue：标题 `[期末上机] 2548403007-戴欣阳`，正文包含本仓库完整 https 链接（<https://github.com/EirianDiana/Classflow>）、D8 路径与现场验证情况；
  4. 就旧版作业（基于他人作品）的情况向任课教师如实说明。
