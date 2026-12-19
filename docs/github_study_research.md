# AI 期末学习中心升级蓝图：GitHub 开源学习软件调研与工程架构规范

> **文档角色**：Phase 1 架构与研究基线（供 Phase 2 并行实施小组 `study_core`、`study_ui`、`study_mcp` 与 Phase 3 独立验证使用）  
> **目标目录**：`<STUDY_ROOT>\app\`（主工作台）+ `<PLUGINS_ROOT>\`（`AIStudyPlugins` MCP 无缝联动）  
> **核心原则**：**100% 离线可用（零外部 CDN、零 `npm install`）、纯 Node.js 标准库后端、FSRS-5 科学间隔重复、全兼容现有 Codex 插件与 `mistakes.json`**

---

## 1. 本地环境与现有资产全面审计（2026-12-19 实测）

### 1.1 运行时与本机依赖实测

| 组件 | 实测结果 | 架构利用策略 |
| :--- | :--- | :--- |
| **Node.js** | `v26.13.1`（`npm 11.20.0`） | 具备完整原生 ESM、`node:http`、`node:test`、`fetch`、`crypto`、`fs`——**后端与测试完全零第三方 npm 依赖** |
| **Python** | `C:\Windows\py.exe` (`py -3`) → Python `3.9.13`（Windows 常见安装路径）；注意 `python` 未必在 `PATH`，Windows 下优先使用 `py -3` | 已预装 `pypdf`、`python-pptx` (`pptx`)、`python-docx` (`docx`)、`sympy`、`numpy`、`matplotlib`、`Pillow` (`PIL`)；未装 `fitz`/`pdfplumber`/`scipy`/`pandas`/`bs4`/`markdown`。**讲义提取与自定义 `.ico` 生成均可直接复用 `py -3`，无需 `pip install`** |
| **本地 KaTeX** | **已在本机发现离线完整包！**<br>`<USER_HOME>\.dsh\profiles\desktop\node_modules\katex\dist\`<br>**KaTeX `v0.16.47` (MIT)** | 直接拷贝 `katex.min.js` (272.5 KB)、`katex.min.css` (23.8 KB)、`contrib/auto-render.min.js` (3.5 KB) 与 `fonts/*.woff2` (20 个文件，共 259.8 KB) 至 `Study\app\vendor\katex\`，**总计 ~560 KB 实现 100% 离线公式渲染** |
| **AIStudyMCP** | `<WORKSPACE_ROOT>\Apps\AIStudyMCP` 已装 `@modelcontextprotocol/server-memory` (`^2.2.4`), `server-sequential-thinking`, `context7-mcp` | 仅需保持只读解析其生成的 `ai-study-memory.jsonl`，不改动其依赖 |
| **知识图谱文件** | `<SHARED_DIR>\ai-study-memory.jsonl`（由 `AI_STUDY_MEMORY_PATH` 配置） | 经源码核验，`server-memory` 使用 JSONL 行格式：`{"type":"entity","name","entityType","observations":[]}` 与 `{"type":"relation","from","to","relationType"}`。工作台须严格 **READ-ONLY** 读取，兼容空文件/畸形行 |
| **桌面快捷方式** | `<USER_HOME>\Desktop\AI-期末学习中心.lnk`（旧版直接指向 `<STUDY_ROOT>` 文件夹，默认系统图标 `imageres.dll,189`） | 升级为指向 `<STUDY_ROOT>\启动AI期末冲刺工作台.bat` + 自定义多尺寸图标 `app\assets\study-hub.ico`，同时在 Web 界面顶部保留「📂 打开 Study 文件夹」快捷入口 |

### 1.2 现有 `Study/` 与 `AIStudyPlugins/` 资产审计与核心痛点

目前磁盘已有文件：
- `<STUDY_ROOT>\README.md`
- `<STUDY_ROOT>\flashcards\AI-专业期末核心公式速刷卡.html`（18 张卡，内联 `const DECK = {...}`）
- `<STUDY_ROOT>\flashcards\AI-专业期末核心公式速刷卡.tsv`（3 列无表头 TSV）
- `<PLUGINS_ROOT>\`（4 个插件：`ai-finals-coach`, `ai-flashcard-forge`, `ai-math-visualizer`, `ai-paper-reader`；`ai-study-mcp.mjs` 共 882 行、6 个 MCP 工具；`scripts/smoke-test.mjs` 实测通过）

**精确诊断的 8 大架构缺口（Gaps）**：

1. **离线公式渲染存在单点故障（CDN 依赖）**：现有 `buildFlashcardHtml()` 硬编码加载 `https://cdn.jsdelivr.net/npm/katex@0.16.11/...`，断网或代理关闭时页面所有 LaTeX 退化为原始 `$...$` 源码。
2. **记忆调度过于原始（无间隔重复算法）**：现有单页闪卡仅有 3 档静态标记（`ok`/`warn`/`bad`）存入浏览器 `localStorage`，无遗忘曲线、无到期队列、无难度/稳定性追踪、无跨浏览器/跨盘持久化、无撤销（Undo）与顽固卡（Leech）识别。
3. **缺少主动回忆高级题型**：仅支持 `front/back` 基础问答卡，不支持 Anki 完形填空 `{{c1::答案::提示}}`、Obsidian `==挖空==`、数学分步推导逐行展开（Step-by-step Derivation）以及费曼自检草稿纸。
4. **无统一复习工作台与考前冲刺视图**：`Study/` 下 `flashcards/`、`mistakes.json`、`papers/`、`visuals/`、`courses/` 各自散落，缺少全局复习仪表盘、考试倒计时、每日热力图、专注番茄钟与限时模拟考。
5. **闪卡与错题本割裂**：`mistakes.json` 仅靠 Codex CLI 调用 MCP 增删改查，学生在刷卡或模拟考答错时无法一键写入 `mistakes.json`，也无法一键把高危错题（`mastery <= 2`）直接拉进间隔重复队列。
6. **无本地讲义提取 UI 与 Markdown 速写制卡**：虽然 `ai-study-mcp.mjs` 支持通过 `py -3` 解析 `.pdf`/`.pptx`/`.docx`/`.ipynb`，但学生在浏览器里无法直接导入课件预览大纲或用 `问题 :: 答案` 快速造卡。
7. **TSV 导出未利用 Anki 2.1.54+ 自动导入头**：当前 `.tsv` 无 `#separator:tab` / `#html:true` / `#deck:` / `#tags column:3` 元数据头，导入新版 Anki 时需手动勾选项；且缺少结构化 `.deck.json` 伴生文件，导致外部程序只能脆弱地从 `.html` 正则解析牌组。
8. **`smoke-test.mjs` 强约束风险（关键避坑点）**：`<PLUGINS_ROOT>\scripts\smoke-test.mjs` 第 88–95 行使用 `assert.deepEqual(toolNames, ["arxiv_search", "arxiv_get_paper", "wikipedia_lookup", "study_material_extract", "flashcard_deck_build", "mistake_log_manage"])` 精确比对 6 个工具名。**升级 `ai-study-mcp.mjs` 时必须保持这 6 个工具名与顺序完全不变**，通过向后兼容的可选参数与新 `action` 扩展能力！

---

## 2. GitHub 开源学习软件调研与吸收模式

| # | 开源项目 / 仓库 | 真实 GitHub URL | 吸收的核心工程模式 | 落位模块 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **ts-fsrs** & **fsrs4anki** & **awesome-fsrs** | `https://github.com/open-spaced-repetition/ts-fsrs`<br>`https://github.com/open-spaced-repetition/fsrs4anki`<br>`https://github.com/open-spaced-repetition/awesome-fsrs` | 完整 **FSRS-5**（19 参数 DSR 模型）：幂律遗忘曲线、初值稳定性/指数初值难度、线性阻尼+均值回归难度更新、成功/遗忘/当日短时稳定性公式、4 按钮实时区间预览、区间随机扰动（Fuzz） | `app/lib/fsrs.mjs` |
| 2 | **Anki** | `https://github.com/ankitects/anki` | 完形填空 `{{c1::answer::hint}}`（同编号共隐、异编号拆卡）、过滤/突击牌组（Filtered/Cram Decks）、顽固卡检测（Leech threshold）、复习撤销（Undo `Ctrl+Z`）、Anki 2.1.54+ TSV 导入头规范（`#separator:tab` / `#html:true` / `#deck:` / `#tags column:3`） | `app/lib/parsers.mjs` + `views/flashcards.js` |
| 3 | **Anki Review Heatmap** | `https://github.com/glutanimate/review-heatmap` | GitHub 风格年度/学期每日复习热力图 + **未来 14 天待复习负荷预测条** + 连续打卡天数（Current/Longest Streak）与日均复习量悬浮提示 | `views/dashboard.js` |
| 4 | **Obsidian Spaced Repetition** | `https://github.com/st3v3nmw/obsidian-spaced-repetition` | Markdown 原生快速制卡语法：单行 `问题 :: 答案`、双向卡 `概念 ::: 定义`、多行 `?` 分隔、以及内联 `==挖空==` 语法 | `app/lib/parsers.mjs` + `views/flashcards.js` |
| 5 | **Logseq** & **Mochi Cards** | `https://github.com/logseq/logseq`<br>`https://mochi.cards` | 课程→章节→知识点层级大纲、Markdown `---` 正反分隔与 `{{1::cloze}}` 分组挖空、数学推导步骤渐进展开（Progressive Reveal） | `app/lib/parsers.mjs` + `views/library.js` |
| 6 | **Orbit** (Andy Matuschak) | `https://github.com/andymatuschak/orbit` | 助记媒介（Mnemonic Medium）理念：在浏览课程大纲、讲义摘录和论文精读笔记时，直接联动该章节关联的闪卡即时抽背 | `views/library.js` |
| 7 | **Pomotroid** | `https://github.com/Splode/pomotroid` | 视觉化环形 SVG 番茄钟（25/5 标准与 50/10 考前冲刺预设）、纯 Web Audio API 合成柔美提示音（零音频文件依赖）、专注时长与课程绑定并自动计入热力图 | `js/app.js`（全局悬浮番茄栏） |
| 8 | **Super Productivity** | `https://github.com/johannesjo/super-productivity` | Local-first 零云端架构、考试倒计时与每日任务配额动态规划（根据剩余天数与待复习卡片自动推算日均负荷） | `views/dashboard.js` |
| 9 | **Open Cognition** & **StudyCoach** | `https://github.com/lfnovo/open-cognition`<br>`https://github.com/Professional-X/StudyCoach` | **费曼自检工作流**（翻卡前先在草稿区写出自己的解释/推导再对比打分）、**限时模拟考模式**（自动计分并将错题批量回流至错题本） | `views/flashcards.js` + `views/exam.js` |
| 10 | **KaTeX** | `https://github.com/KaTeX/KaTeX` | 本地离线打包 `v0.16.47` (`katex.min.js` + `katex.min.css` + `auto-render.min.js` + 20 个 `.woff2` 字体)，毫秒级离线渲染复杂 AI 矩阵与公式 | `app/vendor/katex/` |

> **关于 `.apkg` 导出兼容说明**：Anki 原生 `.apkg` 是内含 SQLite 数据库的 ZIP 包；为严格保持工作台零 `npm` 依赖，工作台默认导出 **Anki 2.1.54+ 带元信息头的标准 `.tsv`**（Anki「文件→导入」一步自动识别牌组、HTML 换行与标签，官方首推纯文本互通格式），同时在「导出向导」中提供一键复制的 Python `genanki`（`https://github.com/kerrickstaley/genanki`）转换脚本模板供重度 Anki 用户按需生成 `.apkg`。

---

## 3. FSRS-5 精确数学规格（`app/lib/fsrs.mjs` 实施依据）

`study_core` 必须严格按照以下经 `open-spaced-repetition/ts-fsrs` 与 `fsrs4anki` 核验的 **FSRS-5** 公式实现（不得退化为 SM-2 或简化启发式）：

### 3.1 常量与 19 维默认权重

```js
export const FSRS5_DECAY = -0.5;
export const FSRS5_FACTOR = 19 / 81; // 确保 R(S, S) = (1 + 19/81)^(-0.5) = 0.90 精确成立
export const FSRS5_DEFAULT_WEIGHTS = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105, // w0..w3: 初次评分稳定性 S_0(1..4)
  7.1949, 0.5345,                    // w4, w5: 指数初值难度 D_0(G)
  1.4604, 0.0046,                    // w6: ΔD 步长; w7: 均值回归强度
  1.54575, 0.1192, 1.01925,          // w8..w10: 成功回忆稳定性增益 S'_r
  1.9395, 0.11, 0.29605, 2.2698,     // w11..w14: 遗忘后稳定性重算 S'_f
  0.2315, 2.9898,                    // w15: Hard 惩罚系数; w16: Easy 奖励系数
  0.51655, 0.6621                    // w17, w18: 同日短时复习稳定性 S'_short
]);

export const Rating = Object.freeze({ Again: 1, Hard: 2, Good: 3, Easy: 4 });
export const CardState = Object.freeze({ New: 0, Learning: 1, Review: 2, Relearning: 3 });
```

### 3.2 核心状态转移方程

1. **可提取性（遗忘曲线）**：
   $$R(t, S) = \left(1 + \frac{19}{81} \cdot \frac{t}{S}\right)^{-0.5}, \quad t = \max(0,\; \text{elapsedDays})$$
2. **下一复习间隔（天）**（给定目标保留率 $r \in [0.70, 0.97]$，默认 $0.90$）：
   $$I(r, S) = \text{clamp}\left(\text{round}\left(\frac{S}{\text{FACTOR}} \cdot (r^{1/\text{DECAY}} - 1)\right),\; 1,\; \text{maxInterval}\right)$$
   其中 $\frac{1}{\text{FACTOR}} = \frac{81}{19}$，$\frac{1}{\text{DECAY}} = -2$，故 $I(0.90, S) = \text{round}(S)$。
3. **新卡初值稳定性与难度**（首次评分 $G \in \{1,2,3,4\}$）：
   $$S_0(G) = \max(0.1,\; w_{G-1})$$
   $$D_0(G) = \text{clamp}\left(w_4 - e^{w_5 \cdot (G - 1)} + 1,\; 1,\; 10\right)$$
4. **难度更新（FSRS-5 线性阻尼 + 向 $D_0(4)$ 均值回归）**：
   $$\Delta D = -w_6 \cdot (G - 3)$$
   $$D_{\text{damped}} = D + \Delta D \cdot \frac{10 - D}{9}$$
   $$D' = \text{clamp}\left(w_7 \cdot D_0(4) + (1 - w_7) \cdot D_{\text{damped}},\; 1,\; 10\right)$$
5. **同日短时稳定性更新**（`elapsedDays === 0` 或处于 `Learning`/`Relearning` 步内）：
   $$S'_{\text{short}}(S, G) = \max\left(0.1,\; S \cdot e^{w_{17} \cdot (G - 3 + w_{18})}\right)$$
   - 学习步长（默认 `learningStepsMin = [1, 10]`，重学步长 `relearningStepsMin = [5]`）：
     - `New` 评 `Again` → `Learning`（+1 min），`Hard` → `Learning`（+5 min），`Good` → `Learning`（+10 min），`Easy` → 直接毕业至 `Review`（间隔 $I(r, S_0(4))$ 天）。
     - `Learning`/`Relearning` 评 `Again` → 回第 1 步（+1/+5 min），`Hard` → 保持当前步（+5 min），`Good` → 毕业至 `Review`（间隔 $I(r, S'_{\text{short}})$ 天），`Easy` → 毕业至 `Review`（间隔 $\max(I(r, S'_{\text{short}}) + 1,\; I_{\text{good}} + 1)$ 天）。
6. **长期回忆成功稳定性**（`Review` 状态且 $G \in \{2,3,4\}$，当 $t > 0$）：
   $$h = (G = 2 ? w_{15} : 1), \quad b = (G = 4 ? w_{16} : 1)$$
   $$S'_r(D, S, R, G) = S \cdot \left(1 + e^{w_8} \cdot (11 - D) \cdot S^{-w_9} \cdot \left(e^{w_{10} \cdot (1 - R)} - 1\right) \cdot h \cdot b\right)$$
   *(若 $t = 0$ 则采用 $S'_{\text{short}}$)*
7. **遗忘（Lapse）后稳定性**（`Review` 状态评 `Again`，$G = 1$）：
   $$S'_f(D, S, R) = \min\left(S,\; \max\left(0.1,\; w_{11} \cdot D^{-w_{12}} \cdot \left((S + 1)^{w_{13}} - 1\right) \cdot e^{w_{14} \cdot (1 - R)}\right)\right)$$
   并令 `lapses += 1`、状态转入 `Relearning`（+5 min）；当 `lapses >= leechThreshold`（默认 `8`，期末冲刺可调低至 `4`）时自动标记 `leech = true`。
8. **区间随机扰动（Fuzzing）与单调性保证**：
   - 当 `enableFuzz && interval >= 2.5`：按分段系数累加扰动幅度 $\delta = 1 + 0.15\min(\max(I-2.5,0), 4.5) + 0.10\min(\max(I-7,0), 13) + 0.05\max(I-20,0)$，在 $[\max(2, \text{round}(I-\delta)),\; \min(\text{maxInterval}, \text{round}(I+\delta))]$ 内采样；
   - 必须保证按钮预览区间满足 `Again <= Hard <= Good <= Easy`（且长期复习中 `Easy > Good`）。
9. **AI 期末专属：考前自适应封顶模式（Exam-Date Crunch Cap）**：
   - 当卡片所属课程配置了 `examDate` 且用户启用 `examCrunchMode`：若距考试剩余 $d \ge 1$ 天，自动将该卡有效目标保留率提升至 $\max(r, 0.94)$，并将 `maxInterval` 封顶为 $\max(1, \lfloor d \times 0.6 \rfloor)$，确保考前必完成最后一次强化巩固！

---

## 4. 「AI 期末冲刺工作台」整体架构 (`<STUDY_ROOT>\app\`)

### 4.1 目录拓扑

```text
<STUDY_ROOT>\
├── 启动AI期末冲刺工作台.bat          # Windows 一键启动器（检测已运行实例 / 启动服务 / 自动开浏览器）
├── README.md                         # 更新后的总览与双入口使用指南
├── mistakes.json                     # 持久化错题本（与 ai-study-mcp.mjs 100% 双向兼容）
├── mistakes.md                       # 自动渲染 Markdown 错题本
├── docs\
│   └── github_study_research.md      # 本架构文档
├── flashcards\                       # 闪卡牌组目录（.deck.json + .tsv + 离线 .html）
│   ├── AI-专业期末核心公式速刷卡.deck.json
│   ├── AI-专业期末核心公式速刷卡.html
│   └── AI-专业期末核心公式速刷卡.tsv
├── courses\                          # 课程大纲、讲义摘录、Markdown 笔记
├── papers\                           # arXiv PDF 与三遍精读笔记
├── visuals\                          # Matplotlib 高清图与交互式算法 HTML 演示
└── app\                              # 新建：零外部依赖 Node.js 本地 Web 工作台
    ├── server.mjs                    # 主 HTTP 服务（127.0.0.1:18777，纯 node:http）
    ├── data\
    │   └── study_state.json          # FSRS 卡态、复习日志、课程/倒计时、番茄钟、模拟考记录
    ├── lib\
    │   ├── fsrs.mjs                  # FSRS-5 纯函数引擎 + 预测 + Fuzz + 考前封顶
    │   ├── store.mjs                 # 原子持久化 + flashcards/mistakes/papers/visuals/memory 同步器
    │   └── parsers.mjs               # Anki TSV、Markdown/Cloze 解析器 + py -3 讲义抽取桥
    ├── vendor\
    │   └── katex\                    # 从本机拷贝的 KaTeX v0.16.47 离线资产（零 CDN）
    │       ├── katex.min.js
    │       ├── katex.min.css
    │       ├── contrib\auto-render.min.js
    │       └── fonts\*.woff2         # 20 个 woff2 字体
    ├── assets\
    │   └── study-hub.ico             # 自定义多尺寸桌面图标（PIL 生成）
    ├── scripts\
    │   └── create-shortcut.ps1       # 更新桌面快捷方式 AI-期末学习中心.lnk
    ├── public\                       # 原生 ESM 前端 SPA（零打包构建步骤）
    │   ├── index.html
    │   ├── styles.css
    │   └── js\
    │       ├── app.js                # 路由、全局状态、API 客户端、常驻番茄钟、快捷键
    │       ├── render.js             # 安全 Markdown + Cloze + 分步推导 + 离线 KaTeX 渲染器
    │       └── views\
    │           ├── dashboard.js      # 冲刺仪表盘、考试倒计时、Review Heatmap、记忆曲线
    │           ├── flashcards.js     # FSRS-5 复习台、费曼草稿区、过滤/突击组、速写制卡
    │           ├── exam.js           # 限时模拟考、自动/自评判分、一键错题回流
    │           ├── mistakes.js       # 错题本管理、熟练度追踪、一键转闪卡
    │           └── library.js        # 课程大纲、讲义提取器、论文/图解库、知识图谱只读视图、设置
    └── tests\
        └── core.test.mjs             # node --test 后端单元与 API 集成测试
```

### 4.2 安全与健壮性底线

1. **严格回环绑定**：`server.listen(18777, "127.0.0.1")`（支持 `AI_STUDY_PORT` / `AI_STUDY_ROOT` 环境变量覆盖，便于独立测试隔离）。
2. **反 CSRF / 反 DNS 重绑定**：所有写请求（`POST`/`PUT`/`PATCH`/`DELETE`）校验 `Host` 必须为 `127.0.0.1:<port>` 或 `localhost:<port>`，若携带 `Origin` 亦必须同源回环，否则返回 `403`。
3. **路径穿越防护**：所有文件访问/上传/预览接口统一经 `safeResolveInside(STUDY_ROOT, relPath)` 验证，拒绝 `..`、盘符跳出及指向 `STUDY_ROOT` 外的符号链接。
4. **只读保护**：`<SHARED_DIR>\ai-study-memory.jsonl`（环境变量 `AI_STUDY_MEMORY_PATH`）仅暴露 `GET /api/memory`，代码中绝不打开写入句柄。
5. **原子写与串行队列**：所有 JSON/MD 写入复用 `writeAtomic`（临时文件 + `renameSync`）并经过内存串行写锁，防止快速连按 `1/2/3/4` 评分造成文件损坏。
6. **严格离线 CSP**：响应头附带 `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'`，彻底杜绝任何意外外链请求。
7. **单例启动体验**：`启动AI期末冲刺工作台.bat` 启动前探测 `http://127.0.0.1:18777/api/health`；若服务已在后台运行，直接打开默认浏览器并退出，不报错、不重复起端口。

---

## 5. 数据 Schema 与 HTTP API 契约（`study_core` ↔ `study_ui` 接口定稿）

### 5.1 核心数据结构

#### (1) `<STUDY_ROOT>\app\data\study_state.json`

```json
{
  "schemaVersion": 1,
  "settings": {
    "requestRetention": 0.9,
    "maximumInterval": 365,
    "enableFuzz": true,
    "leechThreshold": 6,
    "examCrunchMode": true,
    "learningStepsMin": [1, 10],
    "relearningStepsMin": [5],
    "weights": [0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621],
    "theme": "dark",
    "pomodoro": { "focusMin": 25, "shortBreakMin": 5, "longBreakMin": 15, "soundEnabled": true }
  },
  "courses": [
    {
      "id": "ml",
      "name": "机器学习",
      "code": "AI-301",
      "color": "#38bdf8",
      "examDate": null,
      "targetScore": 90,
      "chapters": [
        { "id": "ml-ch1", "title": "线性模型与正则化 (L1/L2)", "done": false, "weight": "high" }
      ]
    }
  ],
  "decks": {
    "AI-专业期末核心公式速刷卡": {
      "id": "AI-专业期末核心公式速刷卡",
      "deckName": "AI-专业期末核心公式速刷卡",
      "courseId": "core-ai",
      "course": "人工智能专业核心课（ML/DL/概率/最优化/RL/搜索）",
      "sourceFile": "flashcards/AI-专业期末核心公式速刷卡.deck.json",
      "updatedAt": "2026-12-19T00:00:00.000Z"
    }
  },
  "cards": {
    "card_a1b2c3d4": {
      "id": "card_a1b2c3d4",
      "deckId": "AI-专业期末核心公式速刷卡",
      "courseId": "dl",
      "cardType": "basic",
      "front": "Transformer 的 Scaled Dot-Product Attention 公式是什么？...",
      "back": "公式：$$\\text{Attention}(Q,K,V)=...$$",
      "hint": "",
      "steps": [],
      "tags": ["深度学习", "Transformer"],
      "sourceRef": "",
      "mistakeId": null,
      "suspended": false,
      "buriedUntil": null,
      "fsrs": {
        "state": 0,
        "due": "2026-12-19T00:00:00.000Z",
        "stability": 0,
        "difficulty": 0,
        "elapsedDays": 0,
        "scheduledDays": 0,
        "reps": 0,
        "lapses": 0,
        "lastReview": null,
        "leech": false
      },
      "createdAt": "2026-12-19T00:00:00.000Z",
      "updatedAt": "2026-12-19T00:00:00.000Z"
    }
  },
  "reviewLogs": [
    {
      "id": "rev_1",
      "cardId": "card_a1b2c3d4",
      "deckId": "AI-专业期末核心公式速刷卡",
      "courseId": "dl",
      "rating": 3,
      "stateBefore": 0,
      "stateAfter": 1,
      "stabilityAfter": 3.173,
      "difficultyAfter": 5.28,
      "scheduledDays": 0,
      "durationMs": 8400,
      "mode": "fsrs",
      "reviewedAt": "2026-12-19T06:00:00.000Z",
      "dayKey": "2026-12-19"
    }
  ],
  "studySessions": [
    {
      "id": "pomo_1",
      "type": "pomodoro",
      "courseId": "dl",
      "label": "深度学习-反向传播冲刺",
      "minutes": 25,
      "completed": true,
      "startedAt": "2026-12-19T06:00:00.000Z",
      "endedAt": "2026-12-19T06:25:00.000Z",
      "dayKey": "2026-12-19"
    }
  ],
  "examHistory": [
    {
      "id": "exam_1",
      "title": "深度学习考前 20 分钟模拟卷",
      "courseIds": ["dl"],
      "totalQuestions": 10,
      "correctCount": 7,
      "partialCount": 1,
      "wrongCount": 2,
      "score": 75,
      "durationSec": 912,
      "exportedMistakes": 2,
      "finishedAt": "2026-12-19T07:00:00.000Z"
    }
  ]
}
```

> **稳定性与确定性卡片 ID 规范**：首次自动导入已有 `.tsv` / `.html` / `.deck.json` 时，若卡片未显式携带 `id`，使用 `card_${sha1(deckId + "\0" + front).slice(0, 10)}` 生成确定性 ID；因此反复同步 Codex 生成的牌组时，**不会丢失用户已积累的 FSRS 记忆参数！**

#### (2) `flashcards/<slug>.deck.json`（MCP 与工作台共享的富牌组格式）

```json
{
  "schemaVersion": 1,
  "deckName": "AI-专业期末核心公式速刷卡",
  "course": "人工智能专业核心课（ML/DL/概率/最优化/RL/搜索）",
  "generatedBy": "ai-study-tools",
  "updatedAt": "2026-12-19T06:00:00.000Z",
  "cards": [
    {
      "id": "card_a1b2c3d4",
      "cardType": "basic",
      "front": "...",
      "back": "...",
      "hint": "",
      "steps": [],
      "tags": ["深度学习", "Transformer"],
      "sourceRef": ""
    }
  ]
}
```

#### (3) `<STUDY_ROOT>\mistakes.json`（与 `ai-study-mcp.mjs` 100% 向后兼容）

顶层保持 **JSON Array**，所有原有必填字段一字不改，仅追加可选字段：
```json
[
  {
    "id": "a1b2c3d4",
    "course": "概率统计",
    "topic": "贝叶斯公式",
    "question": "...",
    "myError": "...",
    "correctKey": "...",
    "mastery": 1,
    "createdAt": "2026-12-19T06:00:00.000Z",
    "updatedAt": "2026-12-19T06:00:00.000Z",
    "tags": ["后验概率"],
    "source": "mock_exam",
    "cardId": "card_9f8e7d6c"
  }
]
```

### 5.2 REST API 完整契约（`study_core` 实现，`study_ui` 调用）

所有 API 返回 JSON，出错返回 `{ "ok": false, "error": "..." }` 与标准 HTTP 状态码。

| 分类 | Method & Path | 功能与请求/响应要点 |
| :--- | :--- | :--- |
| **系统** | `GET /api/health` | 返回 `{ ok: true, service: "ai-study-workbench", version: "1.0.0", studyRoot, nodeVersion, hasPythonPy, katexOffline: true }` |
| | `GET /api/bootstrap` | 一次性返回前端首屏所需完整数据：`settings`, `courses`, `decks`, `summary`（到期/新卡/顽固卡/错题统计/连续天数）, `heatmap`（过去 168 天 + 未来 14 天预测）, `retentionDist`, `libraryCounts` |
| | `PATCH /api/settings` | 更新 FSRS 参数/主题/番茄钟配置；支持 `{ resetWeights: true }` |
| | `POST /api/sync` | 手动触发重新扫描 `flashcards/`（`.deck.json`/`.tsv`/`.html`）与 `mistakes.json` 合并同步 |
| | `POST /api/system/open-folder` | 仅打开 `STUDY_ROOT`（或其白名单子目录 `flashcards`/`papers`/`visuals`/`courses`）于 Windows 资源管理器 |
| | `GET /api/backup/export` / `POST /api/backup/import` | 导出/恢复完整 `study_state.json` + `mistakes.json` JSON 快照 |
| **闪卡 & FSRS** | `GET /api/decks` | 列出所有牌组及统计（total, due, new, learning, review, leech, avgRetrievability） |
| | `GET /api/cards?deckId=&courseId=&tag=&filter=all\|due\|new\|leech\|suspended&q=` | 卡片检索与过滤（供管理、浏览与过滤牌组使用） |
| | `GET /api/study/queue?mode=fsrs\|cram&deckId=&courseId=&tag=&onlyLeeches=&onlyMistakes=&limit=50` | 返回按优先级排序的待复习队列，每张卡附带实时计算的 **`preview`（1/2/3/4 四个按钮的精确下一间隔文本与天/分钟数）** 与当前 `retrievability` |
| | `POST /api/study/review` | Body `{ cardId, rating: 1..4, durationMs?, mode?: "fsrs"\|"cram", selfNote? }` → 执行 FSRS-5 转移，返回 `{ ok, card, reviewLog, undoToken, stats }`（`cram` 模式记录日志但可选 `affectFsrs: false`） |
| | `POST /api/study/undo` | 撤销最近一次复习（基于服务端内存撤销栈，恢复 `card.fsrs` 并移除对应 `reviewLog`） |
| | `POST /api/cards` | 新建单卡或批量导入 Markdown（支持 `rawMarkdown` 解析 `Q :: A`、`==cloze==`、`{{c1::ans::hint}}`、多步 `steps`），同时写回对应 `.deck.json` 与 `.tsv` |
| | `PATCH /api/cards/:id` / `DELETE /api/cards/:id` | 编辑卡面/标签/暂停/重置 FSRS 进度，或删除卡片 |
| | `POST /api/decks/import` | 导入上传的 `.tsv` / `.md` / `.deck.json` 文本内容生成新牌组或合并到现有牌组 |
| | `GET /api/decks/:deckId/export?format=anki-tsv\|json\|html` | 导出带 Anki 2.1.54+ 表头的 `.tsv`、`.deck.json` 或 100% 离线 KaTeX 单页 `.html` |
| **模拟考** | `POST /api/exam/generate` | Body `{ courseIds?, deckIds?, tags?, includeMistakes?, count, timeLimitMin, mode: "mixed"\|"cloze"\|"formula" }` → 抽取试卷题目 |
| | `POST /api/exam/submit` | Body `{ title, courseIds, durationSec, answers: [{ cardId, score: 0\|0.5\|1, userAnswer, myError? }], exportWrongToMistakes: true, updateFsrs: true }` → 记录 `examHistory`、将答错/半对题批量写入 `mistakes.json` & `mistakes.md`，并按需更新 FSRS |
| | `GET /api/exam/history` | 获取历史模拟考成绩趋势 |
| **错题本** | `GET /api/mistakes?course=&maxMastery=&q=` | 读取 `Study/mistakes.json` |
| | `POST /api/mistakes` | 新增错题并同步渲染 `Study/mistakes.md` |
| | `PATCH /api/mistakes/:id` | 更新错题内容或 `mastery` (1–5) |
| | `DELETE /api/mistakes/:id` | 删除错题并更新 `mistakes.md` |
| | `POST /api/mistakes/:id/to-card` | 一键将错题转为 FSRS 闪卡（写入「错题强化牌组」并建立 `mistakeId <-> cardId` 双向关联） |
| **课程 & 番茄钟** | `GET /api/courses` / `POST /api/courses` / `PATCH /api/courses/:id` / `DELETE /api/courses/:id` | 管理课程、考试倒计时 `examDate`、章节完成度大纲 |
| | `POST /api/sessions` / `GET /api/sessions` | 记录番茄钟/自习专注片段（自动更新热力图与每日专注分钟数） |
| **资料库 & 提取** | `GET /api/library` | 扫描 `courses/`、`papers/`、`visuals/` 文件列表与元信息 |
| | `GET /api/library/file?rel=...` | 安全读取文本/Markdown 预览或静态流式输出 PNG/SVG/PDF/HTML（严格白名单路径） |
| | `POST /api/extract` | Body `{ filePath? , fileName?, contentBase64? }` → 调用 Node 原生或 `py -3`（`pypdf`/`python-pptx`/`python-docx`）抽取讲义结构、页码大纲、自动识别 `$...$` 公式并生成可编辑的「候选闪卡草稿列表」 |
| **知识图谱** | `GET /api/memory` | **只读**读取 `AI_STUDY_MEMORY_PATH`（默认 `<SHARED_DIR>\ai-study-memory.jsonl`），返回 `{ exists, bytes, entities, relations, skippedLines }` |

---

## 6. `ai-study-mcp.mjs` 升级规格（100% 兼容 `smoke-test.mjs`）

> **硬性红线**：`TOOLS` 数组**必须保持原有 6 个工具名与顺序不变**，确保 `node <PLUGINS_ROOT>\scripts\smoke-test.mjs` 零改动也可直接通过！

### 6.1 `flashcard_deck_build` 增强（向后兼容）
1. **扩展可选字段**（原 `{ front, back, tags? }` 全部不变）：
   - `cards[].cardType`：`"basic" | "cloze" | "derivation"`（默认 `"basic"`）
   - `cards[].hint`：可选提示文本
   - `cards[].steps`：可选字符串数组（数学推导逐步展开）
   - `cards[].sourceRef`：可选讲义页码/论文章节来源
   - `ankiHeaders`：可选布尔值（默认 `true` 或自动兼容——注意检查原有 `smoke-test.mjs` 仅断言 `existsSync(deckOut.ankiTsvPath)`，建议在 `.tsv` 顶部写入 Anki 2.1.54+ 标准头 `#separator:tab\n#html:true\n#deck:<course>::<deckName>\n#tags column:3\n`，同时工作台解析器忽略以 `#` 开头的元数据行！）
2. **输出三件套（新增 `.deck.json` 伴生文件）**：
   - `<slug>.tsv`（Anki 2.1.54+ 一键导入格式）
   - `<slug>.deck.json`（含确定性 `id` 与丰富元数据，供工作台零损自动同步）
   - `<slug>.html`（**彻底升级为离线优先！** 优先加载相对路径 `../app/vendor/katex/katex.min.css`、`katex.min.js`、`contrib/auto-render.min.js`，移除对 `cdn.jsdelivr.net` 的强依赖；支持 Cloze 挖空展开、分步推导、4 档复习自评，并在顶栏增加「🚀 在 AI 期末冲刺工作台打开 (FSRS-5)」直链 `http://127.0.0.1:18777/#deck=<slug>`）
3. **返回值增量扩展**：保持原有 `{ ok, deckName, course, cardCount, ankiTsvPath, interactiveHtmlPath }`，附加 `deckJsonPath` 与 `workbenchUrl`。

### 6.2 `mistake_log_manage` 增强（向后兼容）
1. 原有 `action`: `"list" | "stats" | "add" | "update_mastery" | "delete"` 语义与返回结构 **100% 保持不变**。
2. 新增可选 `action: "export_flashcards"`：自动将 `mastery <= (maxMastery ?? 2)` 的高危错题直接调用 `handleFlashcardDeckBuild()` 生成「考前高危错题急救牌组」（含 `.deck.json` + `.tsv` + 离线 `.html`）。
3. `add` 支持可选 `tags`（字符串数组）、`source`（来源说明）、`cardId`（关联闪卡 ID），未知旧数据缺省安全兼容。
4. `mistakes.md` 升级渲染：顶部增加按课程汇总统计表与高危错题数量提示，保留清晰 Markdown 章节格式。

### 6.3 已有预置牌组与 Skill 文档更新
- 用升级后的逻辑重新生成 `<STUDY_ROOT>\flashcards\AI-专业期末核心公式速刷卡.deck.json` 与离线 KaTeX 版 `AI-专业期末核心公式速刷卡.html`（确保双击旧文件也 0 CDN 报错，且 18 道经典 AI 考点全部保留，并可补充若干 Cloze 与分步推导示例卡作为演示牌组）。
- 同步更新 `ai-finals-coach/SKILL.md`、`ai-flashcard-forge/SKILL.md` 与 `Study/README.md`，指引 Codex 与学生联动工作台。

---

## 7. Phase 2 并行实施分工方案（严格文件隔离）

三个核心 Worker 可 **完全并行** 开发，互不修改同一文件，统一遵守第 5 节 API 与 Schema 契约：

| Worker | 核心职责 | 独占拥有文件（Strict Ownership） | 完成验收标准 |
| :--- | :--- | :--- | :--- |
| **`study_core`** | FSRS-5 引擎、本地 HTTP 服务、存储/同步器、解析/讲义抽取、本地 KaTeX 离线搬运、Windows 启动器 & 自定义 `.ico` & 桌面快捷方式、后端测试 | • `Study\app\server.mjs`<br>• `Study\app\lib\fsrs.mjs`<br>• `Study\app\lib\store.mjs`<br>• `Study\app\lib\parsers.mjs`<br>• `Study\app\vendor\katex\**`（从本机 `<USER_HOME>\.dsh\profiles\desktop\node_modules\katex\dist\` 拷贝）<br>• `Study\app\assets\study-hub.ico`<br>• `Study\启动AI期末冲刺工作台.bat`<br>• `Study\app\scripts\create-shortcut.ps1`<br>• `Study\app\tests\core.test.mjs` | 1. `node --test Study\app\tests\core.test.mjs` 100% 通过（含 FSRS-5 数值校验、Undo、Leech、考前封顶、Cloze/MD/TSV 解析、路径穿越与 CSRF 拦截、`mistakes.json` 兼容、只读 `memory.jsonl`）<br>2. 启动 `127.0.0.1:18777` 返回 `/api/health` 正常且加载 `/vendor/katex/katex.min.js` 返回 `200`<br>3. 桌面 `AI-期末学习中心.lnk` 正确更新 |
| **`study_ui`** | 现代化 SPA 前端（零 CDN、零构建）：总览热力图与倒计时、FSRS-5 刷卡+费曼自检+速写制卡、限时模拟考、错题本、课程大纲+讲义抽取+资料库+知识图谱、常驻番茄钟 | • `Study\app\public\index.html`<br>• `Study\app\public\styles.css`<br>• `Study\app\public\js\app.js`<br>• `Study\app\public\js\render.js`<br>• `Study\app\public\js\views\dashboard.js`<br>• `Study\app\public\js\views\flashcards.js`<br>• `Study\app\public\js\views\exam.js`<br>• `Study\app\public\js\views\mistakes.js`<br>• `Study\app\public\js\views\library.js` | 1. 所有 `.js` 通过 `node --check`<br>2. 0 个外部 CDN/网络资源引用（全量使用 `/vendor/katex/...` 与纯 SVG/Canvas）<br>3. 暗黑/亮色/护眼纸感 3 套主题、全套快捷键（`Space`/`1-4`/`Ctrl+Z`）、响应式布局、全中文友好交互 |
| **`study_mcp`** | 升级 Codex 插件 MCP 运行时与冒烟测试、生成预置牌组 `.deck.json` 与离线 `.html`、更新 Skill 与 `Study/README.md` | • `Apps\AIStudyPlugins\ai-finals-coach\runtime\ai-study-mcp.mjs`<br>• `Apps\AIStudyPlugins\scripts\smoke-test.mjs`<br>• `Apps\AIStudyPlugins\ai-finals-coach\skills\ai-finals-coach\SKILL.md`<br>• `Apps\AIStudyPlugins\ai-flashcard-forge\skills\ai-flashcard-forge\SKILL.md`<br>• `Study\README.md`<br>• `Study\flashcards\AI-专业期末核心公式速刷卡.deck.json`<br>• `Study\flashcards\AI-专业期末核心公式速刷卡.html`（离线 KaTeX 升级版） | 1. `node Apps\AIStudyPlugins\scripts\smoke-test.mjs` 100% PASS（6 工具名与顺序不变 + 新特性断言）<br>2. 预置 18 卡 `.html` 与 `.deck.json` 0 CDN、在工作台自动无损识别 |

### 推荐 Phase 3 独立验收清单（`study_verifier`）
1. 跑通 `node --test <STUDY_ROOT>\app\tests\core.test.mjs` 与 `node <PLUGINS_ROOT>\scripts\smoke-test.mjs`。
2. 静态检查整个 `Study\app\` 与 `Study\flashcards\` 中 **0 条 `http://` / `https://` 外部 CDN 引用**，所有前端 JS `node --check` 零语法错误。
3. 隔离临时 `AI_STUDY_ROOT` 启动 `server.mjs`，使用真实 Edge (`1280x800`) 端到端验证：
   - Dashboard 热力图 + 考试倒计时 + 18 张预置公式卡加载；
   - KaTeX 离线渲染真实数学公式（验证 `.katex` DOM 元素成功渲染且无网络 404 / Console Error）；
   - FSRS-5 复习评分（验证 4 按钮间隔预览、评分后队列推进、Undo 恢复、费曼草稿区、Cloze 展开、一键加入错题本）；
   - 模拟考提交并自动回流错题到 `mistakes.json` & `mistakes.md`；
   - 番茄钟启停与课程大纲切换、知识图谱只读视图无报错。
4. 验证真实 `<STUDY_ROOT>` 与 `<SHARED_DIR>\ai-study-memory.jsonl` 未被测试数据污染，桌面快捷方式 `AI-期末学习中心.lnk` 指向正确且图标存在。
