# AI 期末冲刺工作台 · AI Finals Workbench (FSRS-5)

面向人工智能专业本科生（机器学习、深度学习、概率统计与信息论、矩阵论、最优化方法、强化学习与智能搜索）的 **100% 离线、零外部 npm 依赖** 本地期末冲刺工作台。

*A zero-dependency, 100% offline local-first Node.js study workbench for AI undergraduates — featuring an exact FSRS-5 spaced repetition engine (with exam-date crunch capping), bundled offline KaTeX v0.16.47, a 24-week review heatmap, timed mock exams, mistake-to-flashcard feedback loops, and lecture slide extraction.*

---

## 核心亮点 · Highlights

- **零依赖 & 100% 离线安全**：纯 Node.js 标准库后端（Node.js 20+，无需 `npm install`），内置完整离线 **KaTeX v0.16.47** 字体与脚本，严格离线 CSP 与本机回环监听（`127.0.0.1:18777`），防 CSRF / DNS 重绑定与路径穿越，断网也能毫秒级渲染复杂矩阵与公式。
- **FSRS-5 科学间隔重复 + 考前自适应封顶**：严格实现 19 参数 FSRS-5 DSR 记忆模型（幂律遗忘曲线、线性阻尼+均值回归难度更新、同日短时复习、区间 Fuzz 扰动），并针对期末场景首创 **考前封顶模式（Exam-Date Crunch Cap）**——临考自动提升目标保留率并封顶最大复习间隔，避免考前漏背。
- **与 Codex 插件双向无缝协同**：与配套开源插件套件 [**`jjh-python667/AIStudyPlugins`**](https://github.com/jjh-python667/AIStudyPlugins) 共享 `.deck.json` / `.tsv` / 离线 `.html` 闪卡三件套与 `mistakes.json` / `mistakes.md` 错题本，通过跨进程原子文件锁（`app/lib/study-files.mjs`）安全读写，重复同步不丢失任何 FSRS 记忆参数。

---

## 五大工作台视图 · 5-Tab Workbench

| 视图 | 核心功能 |
| :--- | :--- |
| **1. 总览仪表盘（Dashboard）** | 24 周（168 天）GitHub 风格复习热力图、连续打卡统计、未来 14 天待复习负荷预测、课程考试倒计时与大纲完成度、顶部常驻环形 SVG 番茄钟（纯 Web Audio API 提示音） |
| **2. FSRS-5 闪卡台（Flashcards）** | 4 档评分（`1 重来 / 2 困难 / 3 良好 / 4 容易`）与实时区间预览、`Ctrl+Z` 撤销、顽固卡（Leech）识别、过滤/突击牌组（Cram Mode）；支持 `basic` / `cloze`（`{{c1::答案::提示}}` 与 `==挖空==`） / `derivation` 数学分步逐行展开、费曼自检草稿区、Markdown 速写制卡（`Q :: A`、`::: `双向卡）及 Anki 2.1.54+ `.tsv` / `.deck.json` / 离线 `.html` 导出 |
| **3. 限时模拟考（Mock Exam）** | 按课程、牌组、标签或高危错题自定义抽卷与限时作答，支持自评/自动判分，交卷后一键将错题/半对题批量写入 `mistakes.json` & `mistakes.md` 并可选同步 FSRS 状态 |
| **4. 错题本闭环（Mistakes）** | 1–5 级熟练度追踪、课程高危统计概览、与 `ai-study-tools` MCP 双向兼容，支持一键将高危错题转化为 FSRS 强化闪卡并维护 `mistakeId ↔ cardId` 双向关联 |
| **5. 资料库与知识图谱（Library）** | 课程大纲管理、讲义抽取器（导入 `.pdf` / `.pptx` / `.docx` / `.ipynb` / `.md` 自动识别 `$...$` 公式并生成可编辑候选闪卡）、论文与算法图解预览、跨会话知识图谱（`ai-study-memory.jsonl`）只读视图、暗黑/亮色/护眼纸感 3 套主题与完整 JSON 备份恢复 |

---

## 吸收的开源最佳实践 · Open-Source Inspirations

完整调研与架构规格见 [`docs/github_study_research.md`](./docs/github_study_research.md)：

| 开源项目 | 吸收的核心设计 |
| :--- | :--- |
| [`open-spaced-repetition/ts-fsrs`](https://github.com/open-spaced-repetition/ts-fsrs) & [`fsrs4anki`](https://github.com/open-spaced-repetition/fsrs4anki) | 完整 19 参数 FSRS-5 调度算法、4 档区间实时预览、区间 Fuzzing 与遗忘曲线 |
| [`ankitects/anki`](https://github.com/ankitects/anki) & [`glutanimate/review-heatmap`](https://github.com/glutanimate/review-heatmap) | `{{c1::answer::hint}}` 完形填空、过滤/突击牌组、顽固卡检测、`Ctrl+Z` 撤销、Anki 2.1.54+ 元数据头 `.tsv`、24 周热力图与 14 天负荷预测 |
| [`st3v3nmw/obsidian-spaced-repetition`](https://github.com/st3v3nmw/obsidian-spaced-repetition) & [`Mochi Cards`](https://mochi.cards) | Markdown 原生快速制卡语法（`::` / `:::` / `==挖空==`）与数学分步推导渐进展开 |
| [`Splode/pomotroid`](https://github.com/Splode/pomotroid) | 视觉化环形 SVG 番茄钟（25/5 与 50/10 预设）+ Web Audio 合成提示音与热力图联动 |
| [`KaTeX/KaTeX`](https://github.com/KaTeX/KaTeX) (`v0.16.47`) | 全量打包本地 JS/CSS 与 20 个 `.woff2` 数学字体，零 CDN 依赖离线渲染 |

---

## 快速开始 · Quick Start

### 环境要求

- **Node.js 20+**（必需，零第三方 `npm` 依赖）
- **Python 3.9+**（可选，仅在抽取 `.pdf` / `.pptx` / `.docx` 讲义时需要）：
  ```bash
  pip install pypdf python-pptx python-docx
  ```

### 启动方式

#### 方式 1：跨平台命令行启动（Windows / macOS / Linux）

```bash
git clone https://github.com/jjh-python667/ai-finals-workbench.git
cd ai-finals-workbench
node app/server.mjs
```

打开浏览器访问 **`http://127.0.0.1:18777`**。支持参数与环境变量：

- `--port 18777` / `AI_STUDY_PORT`：自定义本地监听端口
- `--study-root <path>` / `AI_STUDY_ROOT`：指定学习资料根目录（默认为仓库根目录）
- `--no-open` / `AI_STUDY_NO_OPEN=1`：启动服务时不自动弹出浏览器
- `AI_STUDY_MEMORY_PATH`：可选指定只读跨会话知识图谱 `ai-study-memory.jsonl` 路径

#### 方式 2：Windows 一键启动与桌面快捷方式

1. 双击根目录 [`启动AI期末冲刺工作台.bat`](./启动AI期末冲刺工作台.bat)：自动检测服务是否已在运行，未启动时后台拉起 Node.js 服务并打开浏览器，已运行时直接唤起界面不重复占端口。
2. 如需生成带自定义图标的桌面快捷方式，运行：
   ```powershell
   powershell -ExecutionPolicy Bypass -File app/scripts/create-shortcut.ps1
   ```

### 预置起手牌组

仓库 [`flashcards/`](./flashcards) 已预置 **24 张 AI 专业期末高频公式与核心考点卡**（18 张经典核心问答卡 + 3 张完形填空 `cloze` + 3 张数学分步推导 `derivation`）：

- [`flashcards/AI-专业期末核心公式速刷卡.deck.json`](./flashcards/AI-专业期末核心公式速刷卡.deck.json)（启动工作台后自动同步进 FSRS-5 队列）
- [`flashcards/AI-专业期末核心公式速刷卡.tsv`](./flashcards/AI-专业期末核心公式速刷卡.tsv)（Anki 2.1.54+ 一键导入格式）
- [`flashcards/AI-专业期末核心公式速刷卡.html`](./flashcards/AI-专业期末核心公式速刷卡.html)（离线双击即刷的独立 KaTeX 页面）

---

## 与 Codex `AIStudyPlugins` 插件套件协同

搭配 [**`jjh-python667/AIStudyPlugins`**](https://github.com/jjh-python667/AIStudyPlugins)（含 `ai-finals-coach`、`ai-flashcard-forge`、`ai-math-visualizer`、`ai-paper-reader` 及 `ai-study-tools` MCP）将环境变量 `AI_STUDY_ROOT` 指向本仓库目录，即可打通「AI 解析讲义 / SymPy 验算 → 生成 `.deck.json` 闪卡与错题 → FSRS-5 本地冲刺」全闭环：

1. **啃讲义/PPT**：`用 ai-finals-coach 读取这份课件 PDF/PPTX，提炼期末必背公式表、高频大题模板和 10 道易错题`
2. **生成三件套闪卡（自动同步工作台）**：`用 ai-flashcard-forge 把高频考点做成 basic / cloze / derivation 闪卡，输出 .deck.json、Anki .tsv 和离线 KaTeX 网页`
3. **高危错题一键急救**：`调用 mistake_log_manage(action="export_flashcards", maxMastery=2) 把高危错题打包为急救闪卡牌组，直接用 FSRS-5 速刷`
4. **画算法图解 / 精读论文**：配合 `ai-math-visualizer` 与 `ai-paper-reader` 输出到 `visuals/` 与 `papers/`，在工作台「资料库」标签页一站式预览。

---

## 测试与验证 · Verification

工作台自带完整零外部依赖自动化测试（运行在隔离临时目录，不污染用户数据）：

```bash
# 后端核心引擎、FSRS-5 数值精度、解析器、锁与安全防护测试（44/44 通过）
node --test app/tests/core.test.mjs

# 真实浏览器（Edge Headless）端到端冒烟测试：离线 KaTeX 渲染、刷卡/撤销、模拟考与错题闭环
node app/tests/browser-smoke.mjs
```

---

## 目录结构 · Repository Layout

```text
ai-finals-workbench/
├── 启动AI期末冲刺工作台.bat          # Windows 单例一键启动器
├── app/
│   ├── server.mjs                    # 纯 node:http 本地服务与安全防护
│   ├── lib/
│   │   ├── fsrs.mjs                  # 19 参数 FSRS-5 调度引擎 + 考前封顶
│   │   ├── store.mjs                 # 状态存储、牌组自动同步与错题双向关联
│   │   ├── parsers.mjs               # Anki TSV / Markdown / Cloze / 讲义抽取
│   │   └── study-files.mjs           # 跨进程原子写锁与批量回滚写入
│   ├── public/                       # 零构建原生 ESM 前端 SPA（5 大视图）
│   ├── vendor/katex/                 # 离线打包 KaTeX v0.16.47 (MIT)
│   ├── assets/study-hub.ico          # 自定义多尺寸桌面图标
│   ├── scripts/                      # 服务健康探测 & 便携式 Windows 快捷方式脚本
│   └── tests/                        # 44 项后端单测/集成测 + Edge 浏览器端到端冒烟测
├── flashcards/                       # 预置 24 张 AI 核心公式卡（.deck.json / .tsv / .html）
├── docs/github_study_research.md     # 开源调研、FSRS-5 数学规格与 API 架构文档
├── LICENSE                           # MIT License
└── THIRD_PARTY_NOTICES.md            # KaTeX v0.16.47 MIT 许可声明
```

---

## License

- 本项目源码采用 [MIT License](./LICENSE) 开源。
- `app/vendor/katex/` 下内置的离线数学排版库 **KaTeX v0.16.47** 采用 MIT License，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
