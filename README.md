# AI 期末冲刺工作台 · AI Finals Workbench

[![CI](https://github.com/jjh-python667/ai-finals-workbench/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jjh-python667/ai-finals-workbench/actions/workflows/ci.yml)
[![License MIT](https://img.shields.io/badge/license-MIT-238636.svg)](LICENSE)
[![Node.js 22 and 24](https://img.shields.io/badge/Node.js-22%20%7C%2024-43853d.svg)](.github/workflows/ci.yml)

把考试日期、复习进度和错题放在同一张桌面上。自带 **24 张公式卡**，可在断网时刷题、看推导、做模拟卷。

*A local-first study workbench with FSRS-5 scheduling, bundled KaTeX, timed exams and a mistake notebook. No npm runtime dependencies.*

[示例牌组](flashcards) · [配套插件](https://github.com/jjh-python667/AIStudyPlugins) · [更新日志](CHANGELOG.md) · [报告问题](https://github.com/jjh-python667/ai-finals-workbench/issues/new/choose)

![六门课的考试倒计时、24 周复习热力图和未来 14 天负荷预测](docs/screenshots/overview.webp)

## 三分钟开始复习

安装 [Node.js](https://nodejs.org/) 20 或更高版本，推荐 22 或 24。无需运行 `npm install`。下载源码或克隆仓库。

```sh
git clone https://github.com/jjh-python667/ai-finals-workbench.git
cd ai-finals-workbench
```

| 平台 | 从仓库根目录启动 |
| --- | --- |
| Windows | 双击 [启动AI期末冲刺工作台.bat](启动AI期末冲刺工作台.bat)，已有同目录服务时会复用 |
| macOS / Linux | `node app/server.mjs`，然后访问 [127.0.0.1:18777](http://127.0.0.1:18777) |
| Windows 终端 | `node app/server.mjs`，默认自动打开浏览器 |

1. 在「总览」设置一门课的考试日期，查看倒计时。
2. 进入「闪卡刷题」，用预置公式卡尝试回忆。按空格翻面，用 `1` 到 `4` 评分，`Ctrl+Z` 可撤销。
3. 在「限时模拟考」交卷后，把错题送到「错题本」，记录错因并转成强化卡。

服务仅绑定本机。命令行启动时用 `Ctrl+C` 结束进程。浏览器关闭后，本地文件仍保留。

## 期末周怎么排

1. 在总览的「考试倒计时看板」填日期。点课程上的「时间与考场 · 测算卷面分」填写开考时刻、教室和平时成绩。期末占比默认 60%，按自己的课程大纲调整。平时成绩留空即可单独保存考场。
2. 在「期末周复习计划」填写每日可用的专注分钟数，点「重排」。默认 120 分钟，可设 15 到 600 分钟。今天只分配扣除已记录专注后的时间。可以切换日期预览七天建议，或导出 TXT 清单。
3. 今天的任务可直接开启对应课程的专注钟、订正高危错题、练卡、打开单科小测。学习完章节后点「已学完」，可在课程大纲中取消勾选。计时结束只累计时长，章节进度由你确认。

排程优先处理临考、错题、到期卡和重点章节。使用本机时间，两个科目同一时刻开考会显示提醒。已过考试日的课程退出排程，填了时刻的课程从开考起退出。不知道时刻时，考试日仍可能排课。未定日期的课程可以使用剩余时间。未来几天按现有记录估算，打开总览时更新，计划不会修改 FSRS 数据。

卷面分采用百分制加权计算。例如平时 85、期末占 60%、目标 90，需要卷面至少 94 分。请另行核对课程的最低卷面要求和加分规则。

## 选一个适合今天的练习

| 场景 | 入口 | 复习记录 |
| --- | --- | --- |
| 按计划复习 | FSRS-5 调度 | 四档评分更新记忆状态，可结合考试日期缩短间隔 |
| 考前再看一遍 | 考前冲刺 Cram | 按课程、标签或错题筛选，默认保留原调度 |
| 限时自测 | 限时模拟考 | 支持自评、错题归档与可选的复习记录更新 |
| 补齐知识点 | 课程与资料库 | 从讲义提取候选卡，确认后入库，勾选章节更新进度 |
| 复盘薄弱项 | 错题本 | 五级掌握度、错因与正解并排查看，关联已有卡片或新建强化卡 |

![亮色主题下的注意力公式，离线 KaTeX、分步推导与四档间隔预览](docs/screenshots/flashcards.webp)

支持普通问答、`{{c1::答案::提示}}` 完形填空和逐步推导。速写制卡可输入 `问题 :: 答案`。同一份牌组能导出 JSON、Anki TSV 和本地 HTML。

![纸感主题下的错题本，展示高危筛选、错因、正确思路和转卡入口](docs/screenshots/mistakes.webp)

截图使用隔离目录中的虚构课程进度、卡片与错题，在无头 Edge 以 1280 × 800 采集。新用户的热力图从空白开始。

## 与 AIStudyPlugins 联动

[AIStudyPlugins](https://github.com/jjh-python667/AIStudyPlugins) 通过文件与工作台同步。工作台可以单独运行。使用插件时，把 **MCP 客户端进程**的 `AI_STUDY_ROOT` 指向工作台根目录，并在修改后重启客户端。以下命令在工作台根目录执行，仅影响当前终端及其子进程。

```powershell
$env:AI_STUDY_ROOT = (Get-Location).Path
```

```sh
export AI_STUDY_ROOT="$PWD"
```

```mermaid
flowchart LR
  A[讲义或笔记] --> B[AIStudyPlugins]
  B --> C[ai-study-tools MCP]
  C <-->|共享写锁| D[闪卡与错题文件]
  D <-->|读取与同步| E[工作台本地服务]
  E <--> F[浏览器与离线 KaTeX]
  E --> G[FSRS 状态与复习历史]
```

让插件调用 `flashcard_deck_build` 生成牌组，回到工作台刷新即可查看。用 `mistake_log_manage` 的 `export_flashcards` 操作可按掌握度导出高危错题。两端通过同一套[文件锁与批量写入逻辑](app/lib/study-files.mjs)协调写入，更新答案时请保留卡片 ID。

| 数据 | 在学习目录中的位置 |
| --- | --- |
| 牌组与导出文件 | `flashcards/*.deck.json`、`.tsv`、`.html` |
| 错题本 | `mistakes.json`、`mistakes.md` |
| 调度状态、评分与模考记录 | `app/data/study_state.json` |

备份时请包括以上目录和文件。预置牌组也在 Git 跟踪范围内，提交前请检查差异，避免公开私人笔记。

## 常见问题

**端口占用，或需要单独的学习目录？**

可运行 `node app/server.mjs --port 18778 --no-open --study-root ./my-study`。对应环境变量为 `AI_STUDY_PORT`、`AI_STUDY_NO_OPEN=1`、`AI_STUDY_ROOT`。双击启动器固定使用本仓库和 18777。导出页的工作台直链也指向默认端口。可用 `AI_STUDY_MEMORY_PATH` 指定只读的记忆文件。

**公式显示为源码？**

离线渲染需要 [KaTeX 资源目录](app/vendor/katex)。若单独复制 HTML，请同时保留相对路径 `../app/vendor/katex/`。工作台本身无需网络或插件。

**讲义抽取失败？**

文本、Markdown 和 Notebook 可直接读取。PDF、PPTX、DOCX 抽取以及完整核心测试需要 Python 3 和三个文档包。Windows 执行 `py -3 -m pip install pypdf python-pptx python-docx`，macOS/Linux 在 Python 虚拟环境中执行 `python3 -m pip install pypdf python-pptx python-docx`。纯扫描件需要先做文字识别。

## 验证

```sh
node scripts/check-assets.mjs
node --test app/tests/core.test.mjs
```

第一条会对所有项目 JS/MJS 运行 `node --check`，同时检查离线资源和批处理换行。第二条覆盖 FSRS、同步、真实文档解析和服务边界。

**可选的无头 Edge 冒烟测试**需要本机已安装 Microsoft Edge。下面的 PowerShell 命令将测试驱动装到临时目录。若已并排克隆配套插件，可以取消注释第三行，额外验证插件导出的 HTML。

```powershell
$tools = Join-Path $env:TEMP ("workbench-test-" + [guid]::NewGuid())
npm install --prefix $tools --no-save playwright-core
# $env:AI_STUDY_PLUGINS = (Resolve-Path ..\AIStudyPlugins).Path
node app/tests/browser-smoke.mjs "$tools\node_modules\playwright-core"
```

[CI 配置](.github/workflows/ci.yml) · [架构调研](docs/github_study_research.md) · [MIT 源码许可](LICENSE) · [KaTeX 与字体许可](THIRD_PARTY_NOTICES.md)
