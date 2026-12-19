/**
 * Persistent StudyStore & Sync Engine for AI 期末冲刺工作台
 * - Atomic writes (.tmp + renameSync) with a shared cross-process lock
 * - Configurable studyRoot & memoryPath (100% isolated in tests)
 * - Auto-syncs flashcards/ (.deck.json > .tsv > .html) preserving FSRS state by deterministic card ID
 * - 100% backwards-compatible mistakes.json (JSON Array) & mistakes.md rendering
 * - Strictly READ-ONLY reader for cross-session ai-study-memory.jsonl (AI_STUDY_MEMORY_PATH)
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CardState,
  DEFAULT_FSRS_SETTINGS,
  FSRS5_DEFAULT_WEIGHTS,
  Rating,
  clamp,
  createEmptyFsrsState,
  currentRetrievability,
  getDaysUntilExam,
  localDayNumber,
  addLocalDays,
  previewRatings,
  scheduleCard,
} from "./fsrs.mjs";
import {
  exportDeckToAnkiTsv,
  exportDeckToJson,
  exportDeckToOfflineHtml,
  generateCardId,
  parseAnkiTsv,
  parseDeckJson,
  parseLegacyDeckHtml,
  parseMarkdownCards,
  sanitizeSlug,
} from "./parsers.mjs";

import { withStudyLock, writeBatch, readMistakes, renderMistakesMarkdown } from "./study-files.mjs";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function availableAt(card) {
  const due = Date.parse(card.fsrs?.due);
  const buried = Date.parse(card.buriedUntil);
  return Number.isFinite(buried) ? Math.max(buried, due) : due;
}

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

export function writeAtomic(file, data) {
  writeBatch([[file, data]]);
}

function fileVersion(file) {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : "";
}

function records(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid card or deck map.");
  return Object.assign(Object.create(null), value);
}

/**
 * Strict path containment check blocking `..`, drive escapes, NUL bytes, and symlink escapes.
 */
export function safeResolveInside(rootDir, relOrAbsPath, { allowRoot = false } = {}) {
  if (typeof relOrAbsPath !== "string" || relOrAbsPath.includes("\0")) {
    return null;
  }
  if (relOrAbsPath.replace(/^[A-Za-z]:[\\/]/, "").includes(":")) return null;
  const normalizedRoot = path.resolve(rootDir);
  const candidate = path.isAbsolute(relOrAbsPath)
    ? path.resolve(relOrAbsPath)
    : path.resolve(normalizedRoot, relOrAbsPath);

  const rel = path.relative(normalizedRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  if (!allowRoot && rel === "") {
    return null;
  }

  // Even a missing target may have an existing junction or symlink ancestor.
  if (existsSync(normalizedRoot)) {
    let ancestor = candidate;
    while (ancestor !== normalizedRoot && !existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return null;
      ancestor = parent;
    }
    try {
      const realRoot = realpathSync(normalizedRoot);
      const realTarget = realpathSync(ancestor);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  return candidate;
}

export function getDayKey(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function createDefaultSettings() {
  return {
    requestRetention: DEFAULT_FSRS_SETTINGS.requestRetention,
    maximumInterval: DEFAULT_FSRS_SETTINGS.maximumInterval,
    enableFuzz: DEFAULT_FSRS_SETTINGS.enableFuzz,
    leechThreshold: DEFAULT_FSRS_SETTINGS.leechThreshold,
    examCrunchMode: DEFAULT_FSRS_SETTINGS.examCrunchMode,
    dailyNewLimit: 50,
    learnAheadMin: 20,
    learningStepsMin: [...DEFAULT_FSRS_SETTINGS.learningStepsMin],
    relearningStepsMin: [...DEFAULT_FSRS_SETTINGS.relearningStepsMin],
    weights: [...FSRS5_DEFAULT_WEIGHTS],
    theme: "dark",
    pomodoro: {
      focusMin: 25,
      shortBreakMin: 5,
      longBreakMin: 15,
      soundEnabled: true,
    },
  };
}

export function createDefaultCourses() {
  return [
    {
      id: "ml",
      name: "机器学习",
      code: "AI-301",
      color: "#38bdf8",
      examDate: null,
      targetScore: 90,
      chapters: [
        { id: "ml-ch1", title: "线性模型、广义线性模型与正则化 (L1/L2)", done: false, weight: "high" },
        { id: "ml-ch2", title: "偏差-方差分解与泛化理论 (VC维/过拟合)", done: false, weight: "high" },
        { id: "ml-ch3", title: "支持向量机 (SVM 原始/对偶/核技巧/KKT)", done: false, weight: "high" },
        { id: "ml-ch4", title: "决策树 (ID3/C4.5/CART) 与集成学习 (Bagging/Boosting)", done: false, weight: "medium" },
        { id: "ml-ch5", title: "降维 (PCA/SVD) 与无监督聚类 (K-Means/GMM)", done: false, weight: "medium" },
      ],
    },
    {
      id: "dl",
      name: "深度学习",
      code: "AI-302",
      color: "#a78bfa",
      examDate: null,
      targetScore: 90,
      chapters: [
        { id: "dl-ch1", title: "反向传播、计算图与 Softmax 交叉熵梯度", done: false, weight: "high" },
        { id: "dl-ch2", title: "CNN 卷积尺寸计算、感受野与经典主干网络 (ResNet)", done: false, weight: "high" },
        { id: "dl-ch3", title: "归一化技术 (BatchNorm vs LayerNorm) 与初始化", done: false, weight: "high" },
        { id: "dl-ch4", title: "Attention 机制与 Transformer 核心结构", done: false, weight: "high" },
        { id: "dl-ch5", title: "生成模型基础 (VAE / ELBO / Diffusion)", done: false, weight: "medium" },
      ],
    },
    {
      id: "prob",
      name: "概率统计与信息论",
      code: "AI-201",
      color: "#34d399",
      examDate: null,
      targetScore: 88,
      chapters: [
        { id: "prob-ch1", title: "贝叶斯公式、条件独立性与常见概率分布", done: false, weight: "high" },
        { id: "prob-ch2", title: "参数估计：极大似然 (MLE) 与最大后验 (MAP)", done: false, weight: "high" },
        { id: "prob-ch3", title: "信息熵、交叉熵、KL 散度与互信息", done: false, weight: "high" },
        { id: "prob-ch4", title: "EM 算法、Jensen 不等式与隐变量模型", done: false, weight: "high" },
      ],
    },
    {
      id: "linalg",
      name: "矩阵论与线性代数",
      code: "AI-202",
      color: "#f472b6",
      examDate: null,
      targetScore: 88,
      chapters: [
        { id: "la-ch1", title: "向量空间、正交投影与最小二乘法", done: false, weight: "high" },
        { id: "la-ch2", title: "特征值分解、谱定理与二次型/正定矩阵", done: false, weight: "high" },
        { id: "la-ch3", title: "奇异值分解 (SVD) 与低秩近似", done: false, weight: "high" },
        { id: "la-ch4", title: "矩阵求导、梯度与 Hessian 矩阵", done: false, weight: "medium" },
      ],
    },
    {
      id: "opt",
      name: "最优化方法",
      code: "AI-303",
      color: "#fbbf24",
      examDate: null,
      targetScore: 88,
      chapters: [
        { id: "opt-ch1", title: "凸集、凸函数判定与一阶/二阶最优性条件", done: false, weight: "high" },
        { id: "opt-ch2", title: "拉格朗日对偶理论与 KKT 条件", done: false, weight: "high" },
        { id: "opt-ch3", title: "梯度下降、牛顿法与拟牛顿法 (BFGS)", done: false, weight: "medium" },
        { id: "opt-ch4", title: "随机优化器：Momentum、RMSProp 与 Adam 偏差修正", done: false, weight: "high" },
      ],
    },
    {
      id: "rl",
      name: "强化学习与智能搜索",
      code: "AI-304",
      color: "#fb923c",
      examDate: null,
      targetScore: 88,
      chapters: [
        { id: "rl-ch1", title: "启发式搜索：A* 算法的可采纳性与一致性", done: false, weight: "high" },
        { id: "rl-ch2", title: "对抗博弈：Minimax 与 Alpha-Beta 剪枝", done: false, weight: "high" },
        { id: "rl-ch3", title: "马尔可夫决策过程 (MDP) 与 Bellman 最优方程", done: false, weight: "high" },
        { id: "rl-ch4", title: "值迭代 / 策略迭代 / Q-Learning 与策略梯度", done: false, weight: "medium" },
      ],
    },
  ];
}

const COURSE_KEYWORDS = [
  { id: "dl", patterns: [/深度学习/, /transformer/i, /cnn/i, /resnet/i, /反向传播/, /归一化/, /注意力/, /视觉/, /nlp/i, /vae/i, /diffusion/i, /神经网络/] },
  { id: "ml", patterns: [/机器学习/, /svm/i, /支持向量/, /决策树/, /集成学习/, /正则化/, /偏差.*方差/, /泛化/, /bagging/i, /boosting/i] },
  { id: "prob", patterns: [/概率/, /统计/, /信息论/, /熵/, /kl/i, /mle/i, /map/i, /贝叶斯/, /em算法/i, /参数估计/] },
  { id: "linalg", patterns: [/矩阵/, /线性代数/, /线代/, /pca/i, /svd/i, /特征值/, /降维/, /奇异值/] },
  { id: "opt", patterns: [/最优化/, /凸优化/, /拉格朗日/, /kkt/i, /adam/i, /梯度下降/, /牛顿法/] },
  { id: "rl", patterns: [/强化学习/, /mdp/i, /bellman/i, /搜索/, /a\*/i, /minimax/i, /博弈/, /剪枝/, /人工智能导论/] },
];

export function inferCourseId(tags = [], courseHint = "", courses = []) {
  const knownIds = new Set((courses || []).map((c) => c.id));
  const hint = String(courseHint || "").trim();
  const hintLower = hint.toLowerCase();

  // 1. Exact course ID or exact course name match on courseHint
  if (hint && knownIds.has(hint)) return hint;
  for (const c of courses || []) {
    if (hintLower && hintLower === String(c.name || "").toLowerCase()) {
      return c.id;
    }
  }

  // 2. Match card's own tags FIRST (in order, so primary tag wins over generic multi-course deck titles)
  const tagList = Array.isArray(tags) ? tags.map((t) => String(t || "").trim()).filter(Boolean) : [];
  for (const tag of tagList) {
    const tagLower = tag.toLowerCase();
    for (const c of courses || []) {
      const cName = String(c.name || "").toLowerCase();
      if (cName && (tagLower === cName || cName.includes(tagLower) || tagLower.includes(cName))) {
        return c.id;
      }
    }
    for (const rule of COURSE_KEYWORDS) {
      if (knownIds.size > 0 && !knownIds.has(rule.id)) continue;
      if (rule.patterns.some((re) => re.test(tag))) {
        return rule.id;
      }
    }
  }

  // 3. Fallback to courseHint substring / keyword match only when tags gave no match
  if (hint) {
    for (const c of courses || []) {
      const cName = String(c.name || "").toLowerCase();
      if (cName && hintLower.includes(cName)) {
        return c.id;
      }
    }
    for (const rule of COURSE_KEYWORDS) {
      if (knownIds.size > 0 && !knownIds.has(rule.id)) continue;
      if (rule.patterns.some((re) => re.test(hint))) {
        return rule.id;
      }
    }
  }

  return courses?.[0]?.id || "ml";
}

const DEFAULT_STORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export class StudyStore {
  constructor({
    studyRoot = process.env.AI_STUDY_ROOT || DEFAULT_STORE_ROOT,
    memoryPath = process.env.AI_STUDY_MEMORY_PATH || path.resolve(studyRoot, "..", "..", "shared", "ai-study-memory.jsonl"),
  } = {}) {
    this.studyRoot = path.resolve(studyRoot);
    this.memoryPath = path.resolve(memoryPath);
    this.statePath = path.join(this.studyRoot, "app", "data", "study_state.json");
    this.flashcardsDir = path.join(this.studyRoot, "flashcards");
    this.mistakesJsonPath = path.join(this.studyRoot, "mistakes.json");
    this.mistakesMdPath = path.join(this.studyRoot, "mistakes.md");

    this.maxUndoStack = 60;
    this.syncFlashcards();
  }

  get undoStack() { return this.state.undoStack; }

  // Synchronous critical section: no await between reading and publishing.
  // Exam grading and mistake conversion share one staged write with their child operations.
  _write(fn, syncDecks = false) {
    return withStudyLock(this.studyRoot, () => {
      for (const file of [this.statePath, this.mistakesJsonPath, this.mistakesMdPath, this.flashcardsDir]) {
        if (!safeResolveInside(this.studyRoot, file)) throw new Error("Invalid study data path.");
      }
      const version = fileVersion(this.statePath);
      if (!this.state || version !== this._version) {
        if (this.state && !version) throw new Error("Missing study_state.json. Refusing to overwrite.");
        this.state = this._loadOrInitState();
      }
      this._pending = new Map();
      try {
        if (syncDecks && this._sources() !== this._sourceVersion) this._syncFlashcards();
        const result = fn();
        if (this._mistakesDirty) {
          this._pending.set(this.mistakesJsonPath, JSON.stringify(this._mistakes, null, 2) + "\n");
          this._pending.set(this.mistakesMdPath, renderMistakesMarkdown(this._mistakes));
        }
        if (this._stateDirty) this._pending.set(this.statePath, JSON.stringify(this.state, null, 2) + "\n");
        writeBatch([...this._pending]);
        this._version = fileVersion(this.statePath);
        if (this._didSync || syncDecks) this._sourceVersion = this._sources();
        return result;
      } catch (err) {
        if (existsSync(this.statePath)) this.state = this._loadOrInitState();
        throw err;
      } finally {
        this._pending = this._mistakes = null;
        this._stateDirty = this._mistakesDirty = this._didSync = false;
      }
    });
  }

  _createFreshState() {
    return {
      schemaVersion: 1,
      settings: createDefaultSettings(),
      courses: createDefaultCourses(),
      decks: Object.create(null),
      cards: Object.create(null),
      undoStack: [],
      reviewLogs: [],
      studySessions: [],
      examHistory: [],
    };
  }

  _loadOrInitState() {
    if (existsSync(this.statePath)) {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8").replace(/^\uFEFF/, ""));
      const defaults = this._createFreshState();
      const mergedSettings = {
        ...defaults.settings,
        ...(parsed.settings || {}),
        pomodoro: {
          ...defaults.settings.pomodoro,
          ...(parsed.settings?.pomodoro || {}),
        },
      };
      if (!Array.isArray(mergedSettings.weights) || mergedSettings.weights.length !== 19) {
        mergedSettings.weights = [...FSRS5_DEFAULT_WEIGHTS];
      }
      return {
        schemaVersion: Number(parsed.schemaVersion || 1),
        settings: mergedSettings,
        courses: Array.isArray(parsed.courses) && parsed.courses.length > 0 ? parsed.courses : defaults.courses,
        decks: records(parsed.decks),
        cards: records(parsed.cards),
        undoStack: Array.isArray(parsed.undoStack) ? parsed.undoStack.slice(-this.maxUndoStack) : [],
        reviewLogs: Array.isArray(parsed.reviewLogs) ? parsed.reviewLogs : [],
        studySessions: Array.isArray(parsed.studySessions) ? parsed.studySessions : [],
        examHistory: Array.isArray(parsed.examHistory) ? parsed.examHistory : [],
      };
    }
    this._stateDirty = true;
    return this._createFreshState();
  }

  _saveStateSync() {
    this._stateDirty = true;
  }

  async saveState() {
    return this._write(() => this._saveStateSync());
  }

  // =========================================================================
  // Flashcards Auto-Sync & Write-back
  // =========================================================================

  _sources() {
    const dir = this.flashcardsDir;
    const versions = [fileVersion(this.mistakesJsonPath)];
    if (existsSync(dir) && safeResolveInside(this.studyRoot, dir)) {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isFile() && /\.(deck\.json|tsv|html)$/i.test(ent.name)) {
          versions.push(ent.name, fileVersion(path.join(dir, ent.name)));
        }
      }
    }
    return JSON.stringify(versions);
  }

  refreshIfChanged() {
    if (fileVersion(this.statePath) !== this._version || this._sources() !== this._sourceVersion) {
      this.syncFlashcards();
    }
  }

  syncFlashcards(options) {
    return this._write(() => this._syncFlashcards(options));
  }

  _syncFlashcards({ saveIfChanged = true } = {}) {
    this._didSync = true;
    let syncedDecks = 0;
    let addedCards = 0;
    let updatedCards = 0;
    let changed = false;

    const entries = existsSync(this.flashcardsDir)
      ? readdirSync(this.flashcardsDir, { withFileTypes: true }).filter(d => d.isFile()) : [];
    const grouped = new Map(); // slug -> { json?, tsv?, html? }

    for (const ent of entries) {
      const name = ent.name;
      const lower = name.toLowerCase();
      if (lower.endsWith(".deck.json")) {
        const slug = name.slice(0, -".deck.json".length);
        const rec = grouped.get(slug) || {};
        rec.json = path.join(this.flashcardsDir, name);
        grouped.set(slug, rec);
      } else if (lower.endsWith(".tsv")) {
        const slug = name.slice(0, -".tsv".length);
        const rec = grouped.get(slug) || {};
        rec.tsv = path.join(this.flashcardsDir, name);
        grouped.set(slug, rec);
      } else if (lower.endsWith(".html")) {
        const slug = name.slice(0, -".html".length);
        const rec = grouped.get(slug) || {};
        rec.html = path.join(this.flashcardsDir, name);
        grouped.set(slug, rec);
      }
    }

    const nowIso = new Date().toISOString();

    for (const [slug, files] of grouped.entries()) {
      let parsed = null;
      let sourceRel = "";
      try {
        if (files.json) {
          parsed = parseDeckJson(readFileSync(files.json, "utf8"), { deckId: slug });
          sourceRel = `flashcards/${path.basename(files.json)}`;
        } else if (files.tsv) {
          parsed = parseAnkiTsv(readFileSync(files.tsv, "utf8"), { deckId: slug });
          sourceRel = `flashcards/${path.basename(files.tsv)}`;
        } else if (files.html) {
          parsed = parseLegacyDeckHtml(readFileSync(files.html, "utf8"), { deckId: slug });
          sourceRel = `flashcards/${path.basename(files.html)}`;
        }
      } catch {
        continue;
      }

      if (!parsed || !Array.isArray(parsed.cards) || parsed.cards.length === 0) continue;

      syncedDecks++;
      const existingDeck = this.state.decks[slug];
      const deckCourseId =
        parsed.courseId ||
        existingDeck?.courseId ||
        inferCourseId([], parsed.course || parsed.deckName, this.state.courses);

      const nextDeckMeta = {
        id: slug,
        deckName: parsed.deckName || existingDeck?.deckName || slug,
        courseId: deckCourseId,
        course: parsed.course || existingDeck?.course || "",
        sourceFile: sourceRel,
        updatedAt: parsed.updatedAt || nowIso,
      };

      if (
        !existingDeck ||
        existingDeck.deckName !== nextDeckMeta.deckName ||
        existingDeck.course !== nextDeckMeta.course ||
        existingDeck.sourceFile !== nextDeckMeta.sourceFile
      ) {
        this.state.decks[slug] = nextDeckMeta;
        changed = true;
      }

      for (const pc of parsed.cards) {
        const existing = this.state.cards[pc.id];
        if (existing && existing.deckId !== slug) continue; // rescue exports may reference an existing card
        const cardCourseId =
          pc.courseId || existing?.courseId || inferCourseId(pc.tags, parsed.course, this.state.courses);

        if (!existing) {
          this.state.cards[pc.id] = {
            id: pc.id,
            deckId: slug,
            courseId: cardCourseId,
            cardType: pc.cardType || "basic",
            front: pc.front,
            back: pc.back,
            hint: pc.hint || "",
            steps: Array.isArray(pc.steps) ? pc.steps : [],
            tags: Array.isArray(pc.tags) ? pc.tags : [],
            sourceRef: pc.sourceRef || "",
            mistakeId: pc.mistakeId ?? null,
            suspended: false,
            buriedUntil: null,
            fsrs: createEmptyFsrsState(nowIso),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          addedCards++;
          changed = true;
        } else {
          // Preserve FSRS state, suspended, buriedUntil, mistakeId, createdAt
          const contentChanged =
            existing.front !== pc.front ||
            existing.back !== pc.back ||
            existing.hint !== (pc.hint || "") ||
            existing.cardType !== (pc.cardType || "basic") ||
            JSON.stringify(existing.steps || []) !== JSON.stringify(pc.steps || []) ||
            JSON.stringify(existing.tags || []) !== JSON.stringify(pc.tags || []);

          if (contentChanged) {
            existing.front = pc.front;
            existing.back = pc.back;
            existing.hint = pc.hint || "";
            existing.cardType = pc.cardType || existing.cardType || "basic";
            existing.steps = Array.isArray(pc.steps) ? pc.steps : [];
            existing.tags = Array.isArray(pc.tags) ? pc.tags : [];
            if (pc.sourceRef) existing.sourceRef = pc.sourceRef;
            existing.updatedAt = nowIso;
            updatedCards++;
            changed = true;
          }
        }
      }
    }

    // Reconcile bidirectional mistake links between mistakes.json and state.cards
    const mistakes = this.loadMistakes();
    const activeMistakeIds = new Set(mistakes.filter(m => m.cardId === undefined).map(m => m.id));
    const mistakeByCardId = new Map();
    for (const m of mistakes) {
      if (m?.cardId) mistakeByCardId.set(m.cardId, m.id);
    }
    for (const card of Object.values(this.state.cards)) {
      const linkedMistakeId = mistakeByCardId.get(card.id) || null;
      if (linkedMistakeId) {
        if (card.mistakeId !== linkedMistakeId) {
          card.mistakeId = linkedMistakeId;
          changed = true;
        }
      } else if (card.mistakeId && !activeMistakeIds.has(card.mistakeId)) {
        card.mistakeId = null;
        changed = true;
      }
    }

    if (changed && saveIfChanged) {
      this._saveStateSync();
    }

    return {
      ok: true,
      syncedDecks,
      addedCards,
      updatedCards,
      totalCards: Object.keys(this.state.cards).length,
      totalMistakes: this.loadMistakes().length,
    };
  }

  persistDeckFiles(deckId) {
    const deck = this.state.decks[deckId];
    if (!deck) return null;
    const slug = sanitizeSlug(deck.id || deck.deckName);
    const cards = Object.values(this.state.cards).filter((c) => c.deckId === deckId);
    ensureDir(this.flashcardsDir);

    const deckJsonObj = exportDeckToJson(deck, cards);
    const deckJsonPath = path.join(this.flashcardsDir, `${slug}.deck.json`);
    const tsvPath = path.join(this.flashcardsDir, `${slug}.tsv`);

    if (existsSync(deckJsonPath)) {
      const current = JSON.parse(readFileSync(deckJsonPath, "utf8").replace(/^\uFEFF/, ""));
      if (!Array.isArray(current?.cards)) throw new Error("Invalid deck file. Original preserved.");
    }
    this._pending.set(deckJsonPath, JSON.stringify(deckJsonObj, null, 2) + "\n");
    this._pending.set(tsvPath, exportDeckToAnkiTsv(deck, cards, { includeHeaders: true }));
    deck.sourceFile = `flashcards/${slug}.deck.json`;
    deck.updatedAt = deckJsonObj.updatedAt;

    return { deckJsonPath, tsvPath };
  }

  // =========================================================================
  // Courses & Exam Dates
  // =========================================================================

  getCourseById(courseId) {
    return this.state.courses.find((c) => c.id === courseId) || null;
  }

  getExamDateForCard(card) {
    if (!card?.courseId) return null;
    const course = this.getCourseById(card.courseId);
    return course?.examDate || null;
  }

  getCoursesWithStats(now = new Date()) {
    const allCards = Object.values(this.state.cards);
    const nowMs = now.getTime();
    return this.state.courses.map((course) => {
      const cards = allCards.filter((c) => c.courseId === course.id && !c.suspended);
      let dueCards = 0;
      let newCards = 0;
      let leechCards = 0;
      for (const c of cards) {
        if (c.fsrs?.leech) leechCards++;
        if (c.fsrs?.state === CardState.New) newCards++;
        else if (availableAt(c) <= nowMs) dueCards++;
      }
      const chapters = Array.isArray(course.chapters) ? course.chapters : [];
      const completedChapters = chapters.filter((ch) => ch.done).length;
      return {
        ...course,
        daysUntilExam: getDaysUntilExam(now, course.examDate),
        totalCards: cards.length,
        dueCards,
        newCards,
        leechCards,
        completedChapters,
        totalChapters: chapters.length,
      };
    });
  }

  async createCourse(...args) {
    return this._write(() => this._createCourse(...args));
  }

  _createCourse(payload) {
    const name = String(payload?.name || "").trim();
    if (!name) throw new Error("Course 'name' is required.");
    const id = payload?.id ? sanitizeSlug(payload.id).toLowerCase() : `course-${randomUUID().slice(0, 6)}`;
    if (this.getCourseById(id)) {
      throw new Error(`Course ID '${id}' already exists.`);
    }
    const chapters = Array.isArray(payload?.chapters)
      ? payload.chapters
          .map((ch, idx) => ({
            id: String(ch?.id || `${id}-ch${idx + 1}`),
            title: String(ch?.title || "").trim(),
            done: Boolean(ch?.done),
            weight: ["high", "medium", "low"].includes(ch?.weight) ? ch.weight : "medium",
          }))
          .filter((ch) => ch.title)
      : [];

    const course = {
      id,
      name,
      code: String(payload?.code || "").trim() || `AI-${Math.floor(300 + Math.random() * 199)}`,
      color: String(payload?.color || "#38bdf8").trim(),
      examDate: payload?.examDate ? String(payload.examDate).trim() : null,
      targetScore: clamp(Number(payload?.targetScore ?? 90), 50, 100),
      chapters,
    };
    this.state.courses.push(course);
    this._saveStateSync();
    return course;
  }

  async updateCourse(...args) {
    return this._write(() => this._updateCourse(...args));
  }

  _updateCourse(id, patch) {
    const course = this.getCourseById(id);
    if (!course) throw new Error(`Course '${id}' not found.`);
    if (patch.name !== undefined) {
      const n = String(patch.name).trim();
      if (!n) throw new Error("Course 'name' cannot be empty.");
      course.name = n;
    }
    if (patch.code !== undefined) course.code = String(patch.code).trim();
    if (patch.color !== undefined) course.color = String(patch.color).trim();
    if (patch.examDate !== undefined) {
      course.examDate = patch.examDate ? String(patch.examDate).trim() : null;
    }
    if (patch.targetScore !== undefined) {
      course.targetScore = clamp(Number(patch.targetScore) || 90, 50, 100);
    }
    if (Array.isArray(patch.chapters)) {
      course.chapters = patch.chapters
        .map((ch, idx) => ({
          id: String(ch?.id || `${course.id}-ch${idx + 1}-${randomUUID().slice(0, 4)}`),
          title: String(ch?.title || "").trim(),
          done: Boolean(ch?.done),
          weight: ["high", "medium", "low"].includes(ch?.weight) ? ch.weight : "medium",
        }))
        .filter((ch) => ch.title);
    }
    this._saveStateSync();
    return this.getCoursesWithStats().find((c) => c.id === course.id);
  }

  async deleteCourse(...args) {
    return this._write(() => this._deleteCourse(...args));
  }

  _deleteCourse(id) {
    const idx = this.state.courses.findIndex((c) => c.id === id);
    if (idx === -1) throw new Error(`Course '${id}' not found.`);
    const [removed] = this.state.courses.splice(idx, 1);
    this._saveStateSync();
    return removed;
  }

  // =========================================================================
  // Settings
  // =========================================================================

  async updateSettings(...args) {
    return this._write(() => this._updateSettings(...args));
  }

  _updateSettings(patch = {}) {
    const s = this.state.settings;
    if (patch.resetWeights) {
      s.weights = [...FSRS5_DEFAULT_WEIGHTS];
    } else if (Array.isArray(patch.weights) && patch.weights.length === 19) {
      if (!patch.weights.every(Number.isFinite)) throw new Error("Invalid FSRS weights.");
      s.weights = [...patch.weights];
    }
    if (patch.requestRetention !== undefined) {
      s.requestRetention = clamp(Number(patch.requestRetention) || 0.9, 0.7, 0.97);
    }
    if (patch.maximumInterval !== undefined) {
      s.maximumInterval = clamp(Math.round(Number(patch.maximumInterval) || 365), 7, 3650);
    }
    if (patch.enableFuzz !== undefined) s.enableFuzz = Boolean(patch.enableFuzz);
    if (patch.leechThreshold !== undefined) {
      s.leechThreshold = clamp(Math.round(Number(patch.leechThreshold) || 6), 2, 20);
    }
    if (patch.examCrunchMode !== undefined) s.examCrunchMode = Boolean(patch.examCrunchMode);
    if (patch.dailyNewLimit !== undefined) {
      s.dailyNewLimit = clamp(Math.round(Number(patch.dailyNewLimit) || 0), 0, 500);
    }
    if (patch.learnAheadMin !== undefined) {
      s.learnAheadMin = clamp(Math.round(Number(patch.learnAheadMin) || 0), 0, 120);
    }
    if (Array.isArray(patch.learningStepsMin)) {
      s.learningStepsMin = patch.learningStepsMin.map((n) => clamp(Math.round(Number(n) || 1), 1, 720));
    }
    if (Array.isArray(patch.relearningStepsMin)) {
      s.relearningStepsMin = patch.relearningStepsMin.map((n) => clamp(Math.round(Number(n) || 5), 1, 720));
    }
    if (typeof patch.theme === "string" && ["dark", "light", "sepia", "paper"].includes(patch.theme)) {
      s.theme = patch.theme;
    }
    if (patch.pomodoro && typeof patch.pomodoro === "object") {
      s.pomodoro = {
        ...s.pomodoro,
        ...(patch.pomodoro.focusMin !== undefined
          ? { focusMin: clamp(Math.round(Number(patch.pomodoro.focusMin) || 25), 1, 180) }
          : {}),
        ...(patch.pomodoro.shortBreakMin !== undefined
          ? { shortBreakMin: clamp(Math.round(Number(patch.pomodoro.shortBreakMin) || 5), 1, 60) }
          : {}),
        ...(patch.pomodoro.longBreakMin !== undefined
          ? { longBreakMin: clamp(Math.round(Number(patch.pomodoro.longBreakMin) || 15), 1, 90) }
          : {}),
        ...(patch.pomodoro.soundEnabled !== undefined
          ? { soundEnabled: Boolean(patch.pomodoro.soundEnabled) }
          : {}),
      };
    }
    this._saveStateSync();
    return this.state.settings;
  }

  // =========================================================================
  // Decks & Cards CRUD / Import / Export
  // =========================================================================

  getDecksWithStats(now = new Date()) {
    const nowMs = now.getTime();
    const cardsByDeck = new Map();
    for (const c of Object.values(this.state.cards)) {
      const list = cardsByDeck.get(c.deckId) || [];
      list.push(c);
      cardsByDeck.set(c.deckId, list);
    }

    const deckIds = new Set([...Object.keys(this.state.decks), ...cardsByDeck.keys()]);
    const result = [];

    for (const deckId of deckIds) {
      const meta = this.state.decks[deckId] || {
        id: deckId,
        deckName: deckId,
        courseId: "ml",
        course: "",
        sourceFile: "",
        updatedAt: new Date().toISOString(),
      };
      const cards = cardsByDeck.get(deckId) || [];
      let due = 0;
      let newCount = 0;
      let learning = 0;
      let review = 0;
      let leech = 0;
      let suspended = 0;
      let retSum = 0;
      let retCount = 0;

      for (const c of cards) {
        if (c.suspended) {
          suspended++;
          continue;
        }
        const st = c.fsrs?.state ?? CardState.New;
        if (c.fsrs?.leech) leech++;
        if (st === CardState.New) {
          newCount++;
        } else {
          if (st === CardState.Learning || st === CardState.Relearning) learning++;
          else if (st === CardState.Review) review++;
          if (availableAt(c) <= nowMs) due++;
          const r = currentRetrievability(c, now);
          if (r !== null) {
            retSum += r;
            retCount++;
          }
        }
      }

      result.push({
        ...meta,
        total: cards.length,
        due,
        new: newCount,
        learning,
        review,
        leech,
        suspended,
        avgRetrievability: retCount > 0 ? Math.round((retSum / retCount) * 1000) / 1000 : null,
      });
    }

    return result.sort((a, b) => (b.due + b.new) - (a.due + a.new) || a.deckName.localeCompare(b.deckName, "zh-CN"));
  }

  listCards({ deckId, courseId, tag, filter = "all", q } = {}, now = new Date()) {
    const nowMs = now.getTime();
    const qLower = q ? String(q).trim().toLowerCase() : "";
    const tagLower = tag ? String(tag).trim().toLowerCase() : "";

    let list = Object.values(this.state.cards);
    if (deckId) list = list.filter((c) => c.deckId === deckId);
    if (courseId) list = list.filter((c) => c.courseId === courseId);
    if (tagLower) {
      list = list.filter((c) => (c.tags || []).some((t) => String(t).toLowerCase() === tagLower));
    }

    if (filter === "due") {
      list = list.filter(
        (c) => !c.suspended && c.fsrs?.state !== CardState.New && availableAt(c) <= nowMs
      );
    } else if (filter === "new") {
      list = list.filter((c) => !c.suspended && (c.fsrs?.state ?? CardState.New) === CardState.New);
    } else if (filter === "leech") {
      list = list.filter((c) => Boolean(c.fsrs?.leech));
    } else if (filter === "suspended") {
      list = list.filter((c) => Boolean(c.suspended));
    }

    if (qLower) {
      list = list.filter((c) => {
        const hay = `${c.front} ${c.back} ${c.hint || ""} ${(c.tags || []).join(" ")}`.toLowerCase();
        return hay.includes(qLower);
      });
    }

    return list.map((c) => ({
      ...c,
      retrievability: currentRetrievability(c, now),
    }));
  }

  _ensureDeckRecord(deckIdOrName, { courseId, course } = {}) {
    const slug = sanitizeSlug(deckIdOrName || "自定义闪卡牌组");
    const existing = this.state.decks[slug];
    if (existing) {
      if (courseId && !existing.courseId) existing.courseId = courseId;
      if (course && !existing.course) existing.course = course;
      return existing;
    }
    const resolvedCourseId = courseId || inferCourseId([], course || deckIdOrName, this.state.courses);
    const courseObj = this.getCourseById(resolvedCourseId);
    const rec = {
      id: slug,
      deckName: String(deckIdOrName || slug).trim(),
      courseId: resolvedCourseId,
      course: course || courseObj?.name || "AI期末冲刺",
      sourceFile: `flashcards/${slug}.deck.json`,
      updatedAt: new Date().toISOString(),
    };
    this.state.decks[slug] = rec;
    return rec;
  }

  async addCards(...args) {
    return this._write(() => this._addCards(...args), true);
  }

  _addCards(payload) {
    const deckRec = this._ensureDeckRecord(payload?.deckId || payload?.deckName || "快速制卡牌组", {
      courseId: payload?.courseId,
      course: payload?.course,
    });
    const deckId = deckRec.id;
    const defaultTags = Array.isArray(payload?.tags) ? payload.tags : [];
    const nowIso = new Date().toISOString();

    let incoming = [];
    if (typeof payload?.rawMarkdown === "string" && payload.rawMarkdown.trim()) {
      incoming = parseMarkdownCards(payload.rawMarkdown, { deckId, defaultTags });
      if (incoming.length === 0) {
        throw new Error("Could not parse any flashcards from rawMarkdown. Use 'Q :: A', '==cloze==', or '---' blocks.");
      }
    } else if (Array.isArray(payload?.cards) && payload.cards.length > 0) {
      incoming = payload.cards.map((c) => ({
        id: c.id || generateCardId(deckId, c.front),
        cardType: c.cardType || (Array.isArray(c.steps) && c.steps.length > 0 ? "derivation" : "basic"),
        front: String(c.front || "").trim(),
        back: String(c.back || "").trim(),
        hint: String(c.hint || "").trim(),
        steps: Array.isArray(c.steps) ? c.steps.map((s) => String(s).trim()).filter(Boolean) : [],
        tags: Array.isArray(c.tags) ? c.tags.map((t) => String(t).trim()).filter(Boolean) : defaultTags,
        sourceRef: String(c.sourceRef || "").trim(),
        courseId: c.courseId || payload?.courseId,
        mistakeId: c.mistakeId ?? null,
      }));
    } else if (payload?.front) {
      const front = String(payload.front).trim();
      const back = String(payload.back || "").trim();
      if (!front || !back) {
        throw new Error("Card requires non-empty 'front' and 'back'.");
      }
      incoming = [
        {
          id: payload.id || generateCardId(deckId, front),
          cardType:
            payload.cardType ||
            (Array.isArray(payload.steps) && payload.steps.length > 0 ? "derivation" : "basic"),
          front,
          back,
          hint: String(payload.hint || "").trim(),
          steps: Array.isArray(payload.steps) ? payload.steps.map((s) => String(s).trim()).filter(Boolean) : [],
          tags: defaultTags,
          sourceRef: String(payload.sourceRef || "").trim(),
          courseId: payload.courseId,
          mistakeId: payload.mistakeId ?? null,
        },
      ];
    } else {
      throw new Error("Provide 'front'+'back', 'cards[]', or 'rawMarkdown'.");
    }

    const saved = [];
    for (const item of incoming) {
      if (!item.front || !item.back) continue;
      const cardId = item.id || generateCardId(deckId, item.front);
      const existing = this.state.cards[cardId];
      if (existing && existing.deckId !== deckId) throw new Error("Invalid cross-deck card ID.");
      const resolvedCourseId =
        item.courseId ||
        payload?.courseId ||
        existing?.courseId ||
        inferCourseId(item.tags, deckRec.course, this.state.courses);

      if (existing) {
        existing.front = item.front;
        existing.back = item.back;
        existing.hint = item.hint || "";
        existing.steps = item.steps || [];
        existing.tags = item.tags || [];
        existing.cardType = item.cardType || existing.cardType;
        existing.courseId = resolvedCourseId;
        if (item.sourceRef) existing.sourceRef = item.sourceRef;
        if (item.mistakeId !== undefined && item.mistakeId !== null) existing.mistakeId = item.mistakeId;
        existing.updatedAt = nowIso;
        saved.push(existing);
      } else {
        const card = {
          id: cardId,
          deckId,
          courseId: resolvedCourseId,
          cardType: item.cardType || "basic",
          front: item.front,
          back: item.back,
          hint: item.hint || "",
          steps: item.steps || [],
          tags: item.tags || [],
          sourceRef: item.sourceRef || "",
          mistakeId: item.mistakeId ?? null,
          suspended: false,
          buriedUntil: null,
          fsrs: createEmptyFsrsState(nowIso),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        this.state.cards[cardId] = card;
        saved.push(card);
      }
    }

    this.persistDeckFiles(deckId);
    this._saveStateSync();

    return { deckId, deck: this.state.decks[deckId], createdCount: saved.length, cards: saved, card: saved[0] || null };
  }

  async updateCard(...args) {
    return this._write(() => this._updateCard(...args), true);
  }

  _updateCard(cardId, patch = {}) {
    const card = this.state.cards[cardId];
    if (!card) throw new Error(`Card '${cardId}' not found.`);
    let contentChanged = false;

    if (patch.front !== undefined) {
      const f = String(patch.front).trim();
      if (!f) throw new Error("Card 'front' cannot be empty.");
      card.front = f;
      contentChanged = true;
    }
    if (patch.back !== undefined) {
      const b = String(patch.back).trim();
      if (!b) throw new Error("Card 'back' cannot be empty.");
      card.back = b;
      contentChanged = true;
    }
    if (patch.hint !== undefined) {
      card.hint = String(patch.hint || "").trim();
      contentChanged = true;
    }
    if (patch.cardType !== undefined && ["basic", "cloze", "derivation"].includes(patch.cardType)) {
      card.cardType = patch.cardType;
      contentChanged = true;
    }
    if (Array.isArray(patch.steps)) {
      card.steps = patch.steps.map((s) => String(s || "").trim()).filter(Boolean);
      contentChanged = true;
    }
    if (Array.isArray(patch.tags)) {
      card.tags = patch.tags.map((t) => String(t || "").trim()).filter(Boolean);
      contentChanged = true;
    }
    if (patch.sourceRef !== undefined) {
      card.sourceRef = String(patch.sourceRef || "").trim();
      contentChanged = true;
    }
    if (patch.courseId !== undefined) {
      card.courseId = String(patch.courseId || "").trim();
      contentChanged = true;
    }
    if (patch.suspended !== undefined) card.suspended = Boolean(patch.suspended);
    if (patch.buriedUntil !== undefined) card.buriedUntil = patch.buriedUntil ? String(patch.buriedUntil) : null;
    if (patch.resetProgress) {
      this.state.undoStack = this.undoStack.filter(e => e.cardId !== cardId);
      card.fsrs = createEmptyFsrsState(new Date());
    }
    card.updatedAt = new Date().toISOString();

    if (contentChanged) this.persistDeckFiles(card.deckId);
    this._saveStateSync();

    return card;
  }

  async deleteCard(...args) {
    return this._write(() => this._deleteCard(...args), true);
  }

  _deleteCard(cardId) {
    const card = this.state.cards[cardId];
    if (!card) throw new Error(`Card '${cardId}' not found.`);
    const deckId = card.deckId;
    this.state.undoStack = this.undoStack.filter(e => e.cardId !== cardId);
    const mistakes = this.loadMistakes();
    for (const m of mistakes) {
      if (m.cardId !== cardId) continue;
      m.cardId = null;
      this._saveMistakesSync(mistakes);
    }
    delete this.state.cards[cardId];
    this.persistDeckFiles(deckId);
    this._saveStateSync();
    return { deletedId: cardId, deckId };
  }

  async importDeck(...args) {
    return this._write(() => this._importDeck(...args), true);
  }

  _importDeck({ deckName, deckId, course, courseId, format = "auto", content } = {}) {
    const text = String(content || "").trim();
    if (!text) throw new Error("Import 'content' cannot be empty.");

    let detected = String(format || "auto").toLowerCase();
    if (detected === "auto") {
      if (text.startsWith("{")) detected = "json";
      else if (text.startsWith("#separator:") || text.includes("\t")) detected = "tsv";
      else detected = "md";
    }

    const baseName = deckName || deckId || `导入牌组-${getDayKey()}`;
    const slug = sanitizeSlug(deckId || baseName);
    let parsedCards = [];
    let resolvedDeckName = baseName;
    let resolvedCourse = course || "";

    if (detected === "json" || detected === "deck.json") {
      const parsed = parseDeckJson(text, { deckId: slug });
      parsedCards = parsed.cards;
      resolvedDeckName = deckName || parsed.deckName || slug;
      resolvedCourse = course || parsed.course || "";
    } else if (detected === "tsv" || detected === "anki-tsv") {
      const parsed = parseAnkiTsv(text, { deckId: slug, defaultCourse: course || "" });
      parsedCards = parsed.cards;
      resolvedDeckName = deckName || parsed.deckName || slug;
      resolvedCourse = course || parsed.course || "";
    } else {
      parsedCards = parseMarkdownCards(text, { deckId: slug });
    }

    if (parsedCards.length === 0) {
      throw new Error(`No valid cards found when importing as '${detected}'.`);
    }

    const deckRec = this._ensureDeckRecord(deckId || resolvedDeckName, { courseId, course: resolvedCourse });
    const targetDeckId = deckRec.id;
    let importedCount = 0;
    let updatedCount = 0;
    const nowIso = new Date().toISOString();

    for (const pc of parsedCards) {
      let id = pc.id || generateCardId(targetDeckId, pc.front);
      if (id === generateCardId(slug, pc.front) || (this.state.cards[id] && this.state.cards[id].deckId !== targetDeckId)) {
        id = generateCardId(targetDeckId, pc.front);
      }
      const existing = this.state.cards[id];
      const resolvedCardCourseId =
        pc.courseId || courseId || existing?.courseId || inferCourseId(pc.tags, deckRec.course, this.state.courses);
      if (existing) {
        existing.front = pc.front;
        existing.back = pc.back;
        existing.hint = pc.hint || existing.hint || "";
        existing.steps = pc.steps?.length ? pc.steps : existing.steps || [];
        existing.tags = pc.tags?.length ? pc.tags : existing.tags || [];
        existing.cardType = pc.cardType || existing.cardType;
        existing.updatedAt = nowIso;
        updatedCount++;
      } else {
        this.state.cards[id] = {
          id,
          deckId: targetDeckId,
          courseId: resolvedCardCourseId,
          cardType: pc.cardType || "basic",
          front: pc.front,
          back: pc.back,
          hint: pc.hint || "",
          steps: pc.steps || [],
          tags: pc.tags || [],
          sourceRef: pc.sourceRef || "",
          mistakeId: pc.mistakeId ?? null,
          suspended: false,
          buriedUntil: null,
          fsrs: createEmptyFsrsState(nowIso),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        importedCount++;
      }
    }

    this.persistDeckFiles(targetDeckId);
    this._saveStateSync();

    const totalInDeck = Object.values(this.state.cards).filter((c) => c.deckId === targetDeckId).length;
    return {
      deck: this.state.decks[targetDeckId],
      format: detected,
      importedCount,
      updatedCount,
      totalInDeck,
    };
  }

  exportDeck(deckId, format = "anki-tsv") {
    const deck = this.state.decks[deckId];
    const cards = Object.values(this.state.cards).filter((c) => c.deckId === deckId);
    if (!deck && cards.length === 0) {
      throw new Error(`Deck '${deckId}' not found.`);
    }
    const deckMeta = deck || { id: deckId, deckName: deckId, course: "AI期末冲刺" };
    const slug = sanitizeSlug(deckMeta.deckName || deckId);
    const fmt = String(format || "anki-tsv").toLowerCase();

    if (fmt === "json" || fmt === "deck.json") {
      return {
        filename: `${slug}.deck.json`,
        contentType: "application/json; charset=utf-8",
        body: `${JSON.stringify(exportDeckToJson(deckMeta, cards), null, 2)}\n`,
      };
    }
    if (fmt === "html") {
      return {
        filename: `${slug}.html`,
        contentType: "text/html; charset=utf-8",
        body: exportDeckToOfflineHtml(deckMeta, cards),
      };
    }
    return {
      filename: `${slug}.tsv`,
      contentType: "text/tab-separated-values; charset=utf-8",
      body: exportDeckToAnkiTsv(deckMeta, cards, { includeHeaders: true }),
    };
  }

  // =========================================================================
  // FSRS-5 Study Queue, Review & Undo
  // =========================================================================

  _newAllowance(now) {
    const today = getDayKey(now);
    const introduced = new Set();
    for (const log of this.state.reviewLogs) {
      if (log.stateBefore === CardState.New && (log.affectedFsrs ?? log.mode === "fsrs")
          && (log.dayKey || getDayKey(log.reviewedAt)) === today) introduced.add(log.cardId);
    }
    return Math.max(0, (this.state.settings.dailyNewLimit ?? 50) - introduced.size);
  }

  getStudyQueue(
    { mode = "fsrs", deckId, courseId, tag, cardId, onlyLeeches = false, onlyMistakes = false, offset = 0, limit = 50 } = {},
    now = new Date()
  ) {
    const nowMs = now.getTime();
    const studyMode = mode === "cram" ? "cram" : "fsrs";
    const cap = clamp(Math.round(Number(limit) || 50), 1, 200);
    const tagLower = tag ? String(tag).trim().toLowerCase() : "";

    let pool = Object.values(this.state.cards).filter((c) => !c.suspended);
    if (cardId && studyMode === "cram") pool = pool.filter(c => c.id === cardId);
    if (deckId) pool = pool.filter((c) => c.deckId === deckId);
    if (courseId) pool = pool.filter((c) => c.courseId === courseId);
    if (tagLower) pool = pool.filter((c) => (c.tags || []).some((t) => String(t).toLowerCase() === tagLower));
    if (onlyLeeches) pool = pool.filter((c) => Boolean(c.fsrs?.leech));
    if (onlyMistakes) {
      const mistakeCardIds = new Set(
        this.loadMistakes()
          .map((m) => m?.cardId)
          .filter(Boolean)
      );
      pool = pool.filter((c) => Boolean(c.mistakeId) || mistakeCardIds.has(c.id) || c.deckId === "错题强化牌组");
    }

    if (studyMode === "fsrs") {
      pool = pool.filter((c) => !(Date.parse(c.buriedUntil) > nowMs));
    }

    const recall = new Map();
    const recallOf = card => {
      if (!recall.has(card)) recall.set(card, currentRetrievability(card, now));
      return recall.get(card);
    };
    let ordered = [];
    let totalDue = 0;
    let totalNew = 0;

    if (studyMode === "cram") {
      ordered = [...pool].sort((a, b) => {
        // Prioritize leeches, then mistakes, then lowest retrievability, then new
        const leechDiff = Number(Boolean(b.fsrs?.leech)) - Number(Boolean(a.fsrs?.leech));
        if (leechDiff !== 0) return leechDiff;
        const mistakeDiff = Number(Boolean(b.mistakeId)) - Number(Boolean(a.mistakeId));
        if (mistakeDiff !== 0) return mistakeDiff;
        const rA = recallOf(a) ?? 0.5;
        const rB = recallOf(b) ?? 0.5;
        return rA - rB || (b.fsrs?.lapses || 0) - (a.fsrs?.lapses || 0);
      });
      totalDue = ordered.length;
      totalNew = ordered.filter((c) => (c.fsrs?.state ?? CardState.New) === CardState.New).length;
    } else {
      const learnAheadMs = (this.state.settings.learnAheadMin ?? 20) * 60_000;
      const learningDue = [];
      const learningAhead = [];
      const reviewDue = [];
      const newCards = [];

      for (const c of pool) {
        const st = c.fsrs?.state ?? CardState.New;
        if (st === CardState.New) {
          newCards.push(c);
        } else {
          const dueMs = Date.parse(c.fsrs?.due || 0);
          if (dueMs <= nowMs) {
            if (st === CardState.Learning || st === CardState.Relearning) {
              learningDue.push(c);
            } else {
              reviewDue.push(c);
            }
          } else if ((st === CardState.Learning || st === CardState.Relearning) && dueMs <= nowMs + learnAheadMs) {
            learningAhead.push(c);
          }
        }
      }

      learningDue.sort((a, b) => Date.parse(a.fsrs.due) - Date.parse(b.fsrs.due));
      learningAhead.sort((a, b) => Date.parse(a.fsrs.due) - Date.parse(b.fsrs.due));
      reviewDue.sort((a, b) => {
        const rA = recallOf(a) ?? 0;
        const rB = recallOf(b) ?? 0;
        return rA - rB || Date.parse(a.fsrs.due) - Date.parse(b.fsrs.due);
      });

      const newAllowance = this._newAllowance(now);
      const allowedNew = newCards.slice(0, newAllowance);

      const includeLearnAhead =
        learningAhead.length > 0 &&
        (onlyMistakes || (learningDue.length === 0 && reviewDue.length === 0 && allowedNew.length === 0));
      const activeLearning = includeLearnAhead ? [...learningDue, ...learningAhead] : learningDue;

      totalDue = activeLearning.length + reviewDue.length;
      totalNew = allowedNew.length;
      ordered = [...learningDue, ...reviewDue, ...allowedNew, ...(includeLearnAhead ? learningAhead : [])];
    }

    const start = studyMode === "cram" ? Math.max(0, Math.floor(Number(offset) || 0)) : 0;
    const queue = ordered.slice(start, start + cap).map((card) => {
      const examDate = this.getExamDateForCard(card);
      const preview = previewRatings(card, now, this.state.settings, examDate);
      const course = this.getCourseById(card.courseId);
      const deck = this.state.decks[card.deckId];
      return {
        ...card,
        courseName: course?.name || deck?.course || "",
        deckName: deck?.deckName || card.deckId,
        examDate,
        crunchApplied: Boolean(preview[3]?.crunchApplied || preview[4]?.crunchApplied),
        retrievability: currentRetrievability(card, now),
        preview,
      };
    });

    return {
      mode: studyMode,
      undoToken: this.undoStack.at(-1)?.undoToken ?? null,
      totalDue,
      totalNew,
      count: queue.length,
      nextOffset: studyMode === "cram" && start + cap < ordered.length ? start + cap : null,
      queue,
    };
  }

  async reviewCard(...args) {
    return this._write(() => this._reviewCard(...args));
  }

  _reviewCard(
    { cardId, rating, durationMs = 0, mode = "fsrs", affectFsrs, expectedReps, selfNote = "" } = {},
    now = new Date(),
    summarize = true
  ) {
    const card = this.state.cards[cardId];
    if (!card) throw new Error(`Card '${cardId}' not found.`);
    const ratingNum = Number(rating);
    if (![1, 2, 3, 4].includes(ratingNum)) {
      throw new Error(`Invalid rating '${rating}'. Must be 1, 2, 3, or 4.`);
    }

    const studyMode = mode === "cram" ? "cram" : "fsrs";
    const shouldUpdateFsrs = studyMode === "cram" ? affectFsrs === true : affectFsrs !== false;
    if (card.suspended || (studyMode === "fsrs" && Date.parse(card.buriedUntil) > now.getTime())) {
      throw Object.assign(new Error("卡片已暂停或暂缓复习，请刷新队列。"), { statusCode: 409 });
    }
    if (shouldUpdateFsrs && expectedReps !== undefined && expectedReps !== card.fsrs.reps) {
      throw Object.assign(new Error("评分已变化，请刷新队列。"), { statusCode: 409 });
    }
    if (shouldUpdateFsrs && studyMode === "fsrs" && card.fsrs.state === CardState.New && !this._newAllowance(now)) {
      throw Object.assign(new Error("今日新卡已达上限，请刷新队列。"), { statusCode: 409 });
    }
    const prevFsrs = structuredClone(card.fsrs || createEmptyFsrsState(now));
    const examDate = this.getExamDateForCard(card);

    let stateAfter = prevFsrs.state;
    let stabilityAfter = prevFsrs.stability;
    let difficultyAfter = prevFsrs.difficulty;
    let scheduledDays = prevFsrs.scheduledDays;

    if (shouldUpdateFsrs) {
      const scheduled = scheduleCard(card, ratingNum, now, this.state.settings, examDate);
      card.fsrs = scheduled.fsrs;
      card.updatedAt = now.toISOString();
      stateAfter = scheduled.fsrs.state;
      stabilityAfter = scheduled.fsrs.stability;
      difficultyAfter = scheduled.fsrs.difficulty;
      scheduledDays = scheduled.fsrs.scheduledDays;
    }

    const reviewLog = {
      id: `rev_${randomUUID().slice(0, 10)}`,
      cardId: card.id,
      deckId: card.deckId,
      courseId: card.courseId,
      rating: ratingNum,
      stateBefore: prevFsrs.state,
      stateAfter,
      stabilityAfter,
      difficultyAfter,
      scheduledDays,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      mode: studyMode,
      affectedFsrs: shouldUpdateFsrs,
      selfNote: selfNote ? String(selfNote).slice(0, 1000) : undefined,
      reviewedAt: now.toISOString(),
      dayKey: getDayKey(now),
    };
    this.state.reviewLogs.push(reviewLog);

    const undoToken = `undo_${randomUUID().slice(0, 10)}`;
    this.undoStack.push({
      undoToken,
      cardId: card.id,
      prevFsrs,
      reviewLogId: reviewLog.id,
    });
    if (this.undoStack.length > this.maxUndoStack) {
      this.undoStack.shift();
    }

    this._saveStateSync();

    return {
      card: { ...card, retrievability: currentRetrievability(card, now) },
      reviewLog,
      preview: studyMode === "cram" ? previewRatings(card, now, this.state.settings, examDate) : undefined,
      undoToken,
      stats: summarize ? this.getSummary(now) : undefined,
    };
  }

  async undoLastReview(...args) {
    return this._write(() => this._undoLastReview(...args));
  }

  _undoLastReview(undoToken = null, now = new Date()) {
    const entry = this.undoStack.at(-1);
    if (!entry || (undoToken && undoToken !== entry.undoToken)) {
      throw Object.assign(new Error("撤销记录已变化，请刷新后重试。"), { statusCode: 409 });
    }
    const card = this.state.cards[entry.cardId];
    const log = this.state.reviewLogs.findLast(l => l.id === entry.reviewLogId);
    if (!card || log?.id !== entry.reviewLogId || (log.affectedFsrs && card.fsrs.lastReview !== log.reviewedAt)) {
      throw Object.assign(new Error("卡片进度已变化，不能撤销。"), { statusCode: 409 });
    }
    this.undoStack.pop();
    if (log.affectedFsrs) {
      card.fsrs = structuredClone(entry.prevFsrs);
      card.updatedAt = now.toISOString();
    }
    const logIdx = this.state.reviewLogs.lastIndexOf(log);
    if (logIdx !== -1) {
      this.state.reviewLogs.splice(logIdx, 1);
    }

    this._saveStateSync();

    return {
      card: card ? { ...card, retrievability: currentRetrievability(card, now) } : null,
      undoneLogId: entry.reviewLogId,
      remainingUndoCount: this.undoStack.length,
      undoToken: this.undoStack.at(-1)?.undoToken ?? null,
      stats: this.getSummary(now),
    };
  }

  // =========================================================================
  // Mistakes Book (100% compatible with ai-study-mcp.mjs)
  // =========================================================================

  loadMistakes() {
    if (!this._pending) return readMistakes(this.mistakesJsonPath);
    return this._mistakes ??= readMistakes(this.mistakesJsonPath);
  }

  _saveMistakesSync(items) {
    this._mistakes = items;
    this._mistakesDirty = true;
  }

  listMistakes({ course, maxMastery, q } = {}) {
    const items = this.loadMistakes();
    const maxM = maxMastery !== undefined && maxMastery !== "" ? Number(maxMastery) : 5;
    const courseFilter = course ? String(course).trim().toLowerCase() : "";
    const qLower = q ? String(q).trim().toLowerCase() : "";

    const byCourse = Object.create(null);
    let highRiskCount = 0;
    for (const it of items) {
      byCourse[it.course] = (byCourse[it.course] || 0) + 1;
      if (Number(it.mastery) <= 2) highRiskCount++;
    }

    const filtered = items.filter((it) => {
      if (Number.isFinite(maxM) && Number(it.mastery) > maxM) return false;
      if (courseFilter && !String(it.course || "").toLowerCase().includes(courseFilter)) return false;
      if (qLower) {
        const hay = `${it.course} ${it.topic} ${it.question} ${it.myError || ""} ${it.correctKey} ${(it.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    return {
      total: items.length,
      matched: filtered.length,
      stats: { total: items.length, highRiskCount, byCourse },
      items: filtered,
      mistakes: filtered,
    };
  }

  async addMistake(...args) {
    return this._write(() => this._addMistake(...args));
  }

  _addMistake(payload = {}) {
    const course = String(payload.course || "").trim() || "AI 综合";
    const topic = String(payload.topic || "").trim() || "核心考点";
    const question = String(payload.question || "").trim();
    const correctKey = String(payload.correctKey || "").trim();
    if (!question || !correctKey) {
      throw new Error("Mistake requires non-empty 'question' and 'correctKey'.");
    }
    const nowIso = new Date().toISOString();
    const entry = {
      id: randomUUID().slice(0, 8),
      course,
      topic,
      question,
      myError: payload.myError ? String(payload.myError).trim() : "",
      correctKey,
      mastery: clamp(Math.round(Number(payload.mastery) || 1), 1, 5),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (Array.isArray(payload.tags) && payload.tags.length > 0) {
      entry.tags = payload.tags.map((t) => String(t).trim()).filter(Boolean);
    }
    if (payload.source) entry.source = String(payload.source).trim();
    if (payload.cardId) entry.cardId = String(payload.cardId).trim();

    const items = this.loadMistakes();
    items.push(entry);
    this._saveMistakesSync(items);
    const total = items.length;
    if (entry.cardId && this.state.cards[entry.cardId]) {
      this.state.cards[entry.cardId].mistakeId = entry.id;
      this.state.cards[entry.cardId].updatedAt = nowIso;
      this._saveStateSync();
    }

    return { entry, mistake: entry, total };
  }

  async updateMistake(...args) {
    return this._write(() => this._updateMistake(...args));
  }

  _updateMistake(id, patch = {}) {
    const items = this.loadMistakes();
    const found = items.find((it) => it.id === id);
    if (!found) throw new Error(`Mistake ID '${id}' not found.`);

    const prevCardId = found.cardId || null;
    if (patch.course !== undefined) found.course = String(patch.course).trim() || found.course;
    if (patch.topic !== undefined) found.topic = String(patch.topic).trim() || found.topic;
    if (patch.question !== undefined) found.question = String(patch.question).trim() || found.question;
    if (patch.myError !== undefined) found.myError = String(patch.myError).trim();
    if (patch.correctKey !== undefined) found.correctKey = String(patch.correctKey).trim() || found.correctKey;
    if (patch.mastery !== undefined) {
      const m = Number(patch.mastery);
      if (!Number.isFinite(m)) throw new Error("Invalid 'mastery'. Expected 1-5.");
      found.mastery = clamp(Math.round(m), 1, 5);
    }
    if (Array.isArray(patch.tags)) {
      found.tags = patch.tags.map((t) => String(t).trim()).filter(Boolean);
    }
    if (patch.source !== undefined) found.source = String(patch.source).trim();
    if (patch.cardId !== undefined) found.cardId = patch.cardId ? String(patch.cardId).trim() : null;
    found.updatedAt = new Date().toISOString();

    this._saveMistakesSync(items);

    let stateDirty = false;
    if (prevCardId && prevCardId !== found.cardId && this.state.cards[prevCardId]?.mistakeId === id) {
      const fallback = items.find((it) => it.cardId === prevCardId);
      this.state.cards[prevCardId].mistakeId = fallback ? fallback.id : null;
      this.state.cards[prevCardId].updatedAt = found.updatedAt;
      stateDirty = true;
    }
    if (found.cardId && this.state.cards[found.cardId] && this.state.cards[found.cardId].mistakeId !== id) {
      this.state.cards[found.cardId].mistakeId = id;
      this.state.cards[found.cardId].updatedAt = found.updatedAt;
      stateDirty = true;
    }
    if (stateDirty) this._saveStateSync();

    return { entry: found, mistake: found };
  }

  async deleteMistake(...args) {
    return this._write(() => this._deleteMistake(...args));
  }

  _deleteMistake(id) {
    const items = this.loadMistakes();
    const idx = items.findIndex((it) => it.id === id);
    if (idx === -1) throw new Error(`Mistake ID '${id}' not found.`);
    const [removed] = items.splice(idx, 1);
    this._saveMistakesSync(items);
    const total = items.length;

    let stateDirty = false;
    const nowIso = new Date().toISOString();
    for (const card of Object.values(this.state.cards)) {
      if (card.mistakeId === id) {
        const other = items.find((it) => it.cardId === card.id);
        card.mistakeId = other ? other.id : null;
        card.updatedAt = nowIso;
        stateDirty = true;
      }
    }
    if (stateDirty) this._saveStateSync();
    return { deletedId: id, removed, total };
  }

  async convertMistakeToCard(...args) {
    return this._write(() => this._convertMistakeToCard(...args), true);
  }

  _convertMistakeToCard(mistakeId, { deckId = "错题强化牌组" } = {}) {
    const items = this.loadMistakes();
    const mistake = items.find((it) => it.id === mistakeId);
    if (!mistake) throw new Error(`Mistake ID '${mistakeId}' not found.`);

    if (mistake.cardId && this.state.cards[mistake.cardId]) {
      const card = this.state.cards[mistake.cardId];
      return { card, mistake, deckId: card.deckId };
    }
    const courseId = inferCourseId([mistake.topic, ...(mistake.tags || [])], mistake.course, this.state.courses);
    const front = `[${mistake.course} · ${mistake.topic}]\n${mistake.question}`;
    const backParts = [mistake.correctKey];
    if (mistake.myError) {
      backParts.push(`\n**避坑 / 我的原错因**：${mistake.myError}`);
    }
    const back = backParts.join("\n");
    const tags = Array.from(new Set([mistake.course, mistake.topic, "错题强化", ...(mistake.tags || [])])).filter(
      Boolean
    );

    const added = this._addCards({
      deckId,
      deckName: deckId,
      course: mistake.course,
      courseId,
      cardType: "basic",
      front,
      back,
      hint: mistake.myError ? `注意避免：${mistake.myError.slice(0, 80)}` : "",
      tags,
      sourceRef: `mistakes.json#${mistake.id}`,
      mistakeId: mistake.id,
      id: mistake.cardId && this.state.cards[mistake.cardId] ? mistake.cardId : undefined,
    });

    const card = added.card;
    const updatedMistake = this._updateMistake(mistake.id, { cardId: card.id });

    return {
      card,
      mistake: updatedMistake.entry,
      deckId: added.deckId,
    };
  }

  // =========================================================================
  // Mock Exam Generator & Grader
  // =========================================================================

  generateExam({
    courseIds = [],
    deckIds = [],
    tags = [],
    includeMistakes = true,
    count = 10,
    timeLimitMin = 20,
    mode = "mixed",
    title = "",
  } = {}) {
    const targetCount = clamp(Math.round(Number(count) || 10), 1, 60);
    const limitMin = clamp(Math.round(Number(timeLimitMin) || 20), 5, 180);
    const courseSet = new Set((Array.isArray(courseIds) ? courseIds : []).filter(Boolean));
    const deckSet = new Set((Array.isArray(deckIds) ? deckIds : []).filter(Boolean));
    const tagSet = new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase()).filter(Boolean));

    let pool = Object.values(this.state.cards).filter((c) => !c.suspended);
    if (courseSet.size > 0) pool = pool.filter((c) => courseSet.has(c.courseId));
    if (deckSet.size > 0) pool = pool.filter((c) => deckSet.has(c.deckId));
    if (tagSet.size > 0) {
      pool = pool.filter((c) => (c.tags || []).some((t) => tagSet.has(String(t).toLowerCase())));
    }

    // Mode preference filter (with graceful fallback to full pool so exam always fills up)
    let preferred = pool;
    if (mode === "cloze") {
      preferred = pool.filter((c) => c.cardType === "cloze");
    } else if (mode === "formula") {
      preferred = pool.filter((c) => /\$|\\frac|\\sum|\\max|\\arg|\\partial/.test(`${c.front} ${c.back}`));
    }
    const eligible = new Set(pool.map(c => c.id));
    const preferredSet = new Set(preferred);
    const remainder = pool.filter(c => !preferredSet.has(c));

    const shuffle = (arr) => {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    };

    const items = [];
    const usedCardIds = new Set();

    // Optionally include un-converted high-risk mistakes
    if (includeMistakes) {
      const mistakes = this.loadMistakes().filter((m) => Number(m.mastery) <= 3);
      const filteredMistakes = mistakes.filter((m) => {
        if (m.cardId && this.state.cards[m.cardId]) return eligible.has(m.cardId);
        if (deckSet.size || tagSet.size) return false;
        if (courseSet.size === 0) return true;
        const cid = inferCourseId([m.topic, ...(m.tags || [])], m.course, this.state.courses);
        return courseSet.has(cid);
      });
      for (const m of shuffle(filteredMistakes).slice(0, Math.max(1, Math.floor(targetCount * 0.3)))) {
        if (m.cardId && this.state.cards[m.cardId]) {
          const c = this.state.cards[m.cardId];
          if (!usedCardIds.has(c.id)) {
            usedCardIds.add(c.id);
            items.push({
              questionId: `q_${items.length + 1}`,
              cardId: c.id,
              mistakeId: m.id,
              courseId: c.courseId,
              course: m.course,
              topic: m.topic,
              cardType: c.cardType,
              front: c.front,
              back: c.back,
              hint: c.hint,
              steps: c.steps || [],
              tags: c.tags || [],
              fromMistake: true,
            });
          }
        } else {
          const cid = inferCourseId([m.topic, ...(m.tags || [])], m.course, this.state.courses);
          items.push({
            questionId: `q_${items.length + 1}`,
            cardId: null,
            mistakeId: m.id,
            courseId: cid,
            course: m.course,
            topic: m.topic,
            cardType: "basic",
            front: `[错题重测 · ${m.topic}] ${m.question}`,
            back: m.correctKey,
            hint: m.myError ? `易错提示：${m.myError}` : "",
            steps: [],
            tags: m.tags || [m.topic],
            fromMistake: true,
          });
        }
      }
    }

    for (const c of [...shuffle(preferred), ...shuffle(remainder)]) {
      if (items.length >= targetCount) break;
      if (usedCardIds.has(c.id)) continue;
      usedCardIds.add(c.id);
      const courseObj = this.getCourseById(c.courseId);
      items.push({
        questionId: `q_${items.length + 1}`,
        cardId: c.id,
        mistakeId: c.mistakeId || null,
        courseId: c.courseId,
        course: courseObj?.name || this.state.decks[c.deckId]?.course || "AI 综合",
        topic: (c.tags || [])[0] || "核心考点",
        cardType: c.cardType || "basic",
        front: c.front,
        back: c.back,
        hint: c.hint || "",
        steps: c.steps || [],
        tags: c.tags || [],
        fromMistake: Boolean(c.mistakeId),
      });
    }

    const courseNames =
      courseSet.size > 0
        ? [...courseSet].map((id) => this.getCourseById(id)?.name || id).join(" / ")
        : "AI 综合期末";

    return {
      id: `exam_${randomUUID().slice(0, 8)}`,
      title: title.trim() || `${courseNames} ${limitMin} 分钟模拟测试`,
      mode,
      timeLimitMin: limitMin,
      courseIds: [...courseSet],
      totalQuestions: items.length,
      questions: items,
      createdAt: new Date().toISOString(),
    };
  }

  async submitExam(...args) {
    return this._write(() => this._submitExam(...args));
  }

  _submitExam(
    {
      title = "AI 期末模拟考",
      courseIds = [],
      durationSec = 0,
      answers = [],
      exportWrongToMistakes = true,
      updateFsrs = true,
    } = {},
    now = new Date()
  ) {
    if (!Array.isArray(answers) || answers.length === 0) {
      throw new Error("Exam submission requires a non-empty 'answers' array.");
    }

    if (answers.length > 60 || answers.some(a => !a || ![0, 0.5, 1].includes(a.score ?? 0))) {
      throw new Error("Invalid exam answers or scores.");
    }
    let correctCount = 0;
    let partialCount = 0;
    let wrongCount = 0;
    let scorePoints = 0;
    const createdMistakes = [];

    for (const ans of answers) {
      const sc = Number(ans?.score ?? 0);
      if (sc >= 1) {
        correctCount++;
        scorePoints += 1;
      } else if (sc > 0) {
        partialCount++;
        scorePoints += 0.5;
      } else {
        wrongCount++;
      }

      const card = ans?.cardId ? this.state.cards[ans.cardId] : null;

      if (updateFsrs && card && !card.suspended && !(Date.parse(card.buriedUntil) > now.getTime()) && (card.fsrs.state !== CardState.New || this._newAllowance(now))) {
        const fsrsRating = sc >= 1 ? Rating.Good : sc > 0 ? Rating.Hard : Rating.Again;
        this._reviewCard(
          {
            cardId: card.id,
            rating: fsrsRating,
            durationMs: Math.round((Number(durationSec) * 1000) / Math.max(1, answers.length)),
            mode: "fsrs",
            affectFsrs: true,
          },
          now, false
        );
      }

      if (exportWrongToMistakes && sc < 1) {
        const courseName =
          ans.course ||
          (card ? this.getCourseById(card.courseId)?.name || this.state.decks[card.deckId]?.course : "") ||
          "AI 综合";
        const topic = ans.topic || (card?.tags?.[0] ?? "模拟考薄弱点");
        const question = ans.front || card?.front || "模拟考题";
        const correctKey = ans.back || card?.back || "";
        if (question && correctKey) {
          const myError =
            String(ans.myError || "").trim() ||
            (ans.userAnswer ? `模拟考作答：${String(ans.userAnswer).trim()}` : sc > 0 ? "模拟考部分遗漏/不完整" : "模拟考未掌握");
          const linked = ans.mistakeId && this.loadMistakes().find(m => m.id === ans.mistakeId);
          if (linked) {
            const updated = this._updateMistake(linked.id, { myError, mastery: sc > 0 ? 2 : 1 });
            createdMistakes.push(updated.entry);
            continue;
          }
          const added = this._addMistake({
            course: courseName,
            topic,
            question,
            myError,
            correctKey,
            mastery: sc > 0 ? 2 : 1,
            tags: card?.tags || [topic],
            source: "mock_exam",
            cardId: card?.id || undefined,
          });
          createdMistakes.push(added.entry);
        }
      }
    }

    const totalQuestions = answers.length;
    const pctScore = Math.round((scorePoints / totalQuestions) * 100);
    const examRecord = {
      id: `exam_${randomUUID().slice(0, 8)}`,
      title: String(title || "AI 期末模拟考").trim(),
      courseIds: Array.isArray(courseIds) ? courseIds : [],
      totalQuestions,
      correctCount,
      partialCount,
      wrongCount,
      score: pctScore,
      durationSec: Math.max(0, Math.round(Number(durationSec) || 0)),
      exportedMistakes: createdMistakes.length,
      finishedAt: now.toISOString(),
    };

    this.state.examHistory.unshift(examRecord);
    if (this.state.examHistory.length > 100) {
      this.state.examHistory = this.state.examHistory.slice(0, 100);
    }
    this._saveStateSync();

    return {
      examRecord,
      exportedMistakes: createdMistakes.length,
      createdMistakes,
    };
  }

  // =========================================================================
  // Pomodoro / Focus Sessions
  // =========================================================================

  async addSession(...args) {
    return this._write(() => this._addSession(...args));
  }

  _addSession(payload = {}, now = new Date()) {
    const minutes = clamp(Math.round(Number(payload.minutes) || 25), 1, 300);
    const endedAt = payload.endedAt ? new Date(payload.endedAt) : now;
    const startedAt = payload.startedAt ? new Date(payload.startedAt) : new Date(endedAt.getTime() - minutes * 60_000);
    if (!Number.isFinite(endedAt.getTime()) || !Number.isFinite(startedAt.getTime()) || startedAt > endedAt) {
      throw new Error("Invalid focus session dates.");
    }
    const midnight = new Date(endedAt.getFullYear(), endedAt.getMonth(), endedAt.getDate());
    const afterMidnight = Math.min(minutes, Math.round((endedAt - midnight) / 60_000));
    const session = {
      id: `pomo_${randomUUID().slice(0, 8)}`,
      type: String(payload.type || "pomodoro").trim(),
      courseId: payload.courseId || null,
      label: String(payload.label || "专注复习").trim(),
      minutes,
      completed: payload.completed !== false,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      dayKey: getDayKey(endedAt),
    };
    // Persist both local dates. Paused time does not count towards active minutes.
    if (startedAt < midnight && afterMidnight < minutes) {
      session.minutesByDay = {
        [getDayKey(addLocalDays(midnight, -1))]: minutes - afterMidnight,
        [session.dayKey]: afterMidnight,
      };
    }
    this.state.studySessions.unshift(session);
    if (this.state.studySessions.length > 500) {
      this.state.studySessions = this.state.studySessions.slice(0, 500);
    }
    this._saveStateSync();

    const todayFocusMinutes = this.buildHeatmap(now).days.at(-1).focusMinutes;
    return { session, todayFocusMinutes };
  }

  // =========================================================================
  // Analytics: Heatmap (168d + 14d forecast), Streaks, Retention Distribution
  // =========================================================================

  buildHeatmap(now = new Date()) {
    const reviewCounts = new Map();
    const focusMins = new Map();
    const activeDays = new Set();

    for (const log of this.state.reviewLogs) {
      const key = log.dayKey || getDayKey(log.reviewedAt);
      reviewCounts.set(key, (reviewCounts.get(key) || 0) + 1);
      activeDays.add(key);
    }
    for (const s of this.state.studySessions) {
      if (s.completed === false) continue;
      const key = s.dayKey || getDayKey(s.endedAt || s.startedAt);
      for (const [day, minutes] of Object.entries(s.minutesByDay ?? { [key]: s.minutes })) {
        if (!(Number(minutes) > 0)) continue;
        focusMins.set(day, (focusMins.get(day) || 0) + Number(minutes));
        activeDays.add(day);
      }
    }

    // Past 168 days (24 weeks), oldest -> today
    const days = [];
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    for (let offset = 167; offset >= 0; offset--) {
      const d = addLocalDays(todayStart, -offset);
      const date = getDayKey(d);
      const reviews = reviewCounts.get(date) || 0;
      const focusMinutes = focusMins.get(date) || 0;
      const activity = reviews + Math.round(focusMinutes / 5);
      let level = 0;
      if (activity >= 25) level = 4;
      else if (activity >= 12) level = 3;
      else if (activity >= 5) level = 2;
      else if (activity >= 1) level = 1;
      days.push({ date, reviews, focusMinutes, count: reviews, activity, level });
    }

    // Current & longest streak
    let currentStreak = 0;
    const todayKey = getDayKey(todayStart);
    const yesterdayKey = getDayKey(addLocalDays(todayStart, -1));
    let cursor = activeDays.has(todayKey)
      ? new Date(todayStart.getTime())
      : activeDays.has(yesterdayKey)
        ? addLocalDays(todayStart, -1)
        : null;
    while (cursor && activeDays.has(getDayKey(cursor))) {
      currentStreak++;
      cursor = addLocalDays(cursor, -1);
    }

    let longestStreak = 0;
    let run = 0;
    const sortedActive = [...activeDays].sort();
    let prevMs = null;
    for (const key of sortedActive) {
      const [y, m, d] = key.split("-").map(Number);
      const ms = Date.UTC(y, m - 1, d);
      if (prevMs !== null && ms - prevMs === MS_PER_DAY) {
        run++;
      } else {
        run = 1;
      }
      if (run > longestStreak) longestStreak = run;
      prevMs = ms;
    }

    // Next 14 days FSRS due workload forecast
    const forecastCounts = new Array(14).fill(0);
    const nowEndOfDayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();

    for (const card of Object.values(this.state.cards)) {
      if (card.suspended) continue;
      if (!card.fsrs || card.fsrs.state === CardState.New) continue;
      const dueMs = availableAt(card);
      if (!Number.isFinite(dueMs)) continue;
      if (dueMs <= nowEndOfDayMs) {
        forecastCounts[0]++;
      } else {
        const diffDays = localDayNumber(new Date(dueMs)) - localDayNumber(now);
        if (diffDays >= 1 && diffDays < 14) {
          forecastCounts[diffDays]++;
        }
      }
    }

    const forecast = forecastCounts.map((dueCount, dayOffset) => {
      const d = addLocalDays(todayStart, dayOffset);
      return { date: getDayKey(d), dayOffset, dueCount };
    });

    return { days, forecast, currentStreak, longestStreak };
  }

  buildRetentionDist(now = new Date()) {
    const buckets = [
      { label: "<50%", min: 0, max: 0.5, count: 0 },
      { label: "50-70%", min: 0.5, max: 0.7, count: 0 },
      { label: "70-85%", min: 0.7, max: 0.85, count: 0 },
      { label: "85-95%", min: 0.85, max: 0.95, count: 0 },
      { label: "95-100%", min: 0.95, max: 1.01, count: 0 },
    ];
    const states = { new: 0, learning: 0, review: 0, relearning: 0, leech: 0, suspended: 0 };

    for (const card of Object.values(this.state.cards)) {
      if (card.suspended) {
        states.suspended++;
        continue;
      }
      const st = card.fsrs?.state ?? CardState.New;
      if (card.fsrs?.leech) states.leech++;
      if (st === CardState.New) states.new++;
      else if (st === CardState.Learning) states.learning++;
      else if (st === CardState.Review) states.review++;
      else if (st === CardState.Relearning) states.relearning++;

      const r = currentRetrievability(card, now);
      if (r !== null) {
        const b = buckets.find((x) => r >= x.min && r < x.max) || buckets[buckets.length - 1];
        b.count++;
      }
    }

    return { buckets, states };
  }

  getSummary(now = new Date(), hm = this.buildHeatmap(now)) {
    const nowMs = now.getTime();
    const cards = Object.values(this.state.cards);

    let dueCount = 0;
    let newCount = 0;
    let visibleNew = 0;
    let learningCount = 0;
    let reviewCount = 0;
    let relearningCount = 0;
    let leechCount = 0;
    let suspendedCount = 0;
    let retSum = 0;
    let retCount = 0;

    for (const c of cards) {
      if (c.suspended) {
        suspendedCount++;
        continue;
      }
      const st = c.fsrs?.state ?? CardState.New;
      if (c.fsrs?.leech) leechCount++;
      if (st === CardState.New) {
        newCount++;
        if (!(Date.parse(c.buriedUntil) > nowMs)) visibleNew++;
      } else {
        if (st === CardState.Learning) learningCount++;
        else if (st === CardState.Review) reviewCount++;
        else if (st === CardState.Relearning) relearningCount++;
        if (availableAt(c) <= nowMs) dueCount++;
        const r = currentRetrievability(c, now);
        if (r !== null) {
          retSum += r;
          retCount++;
        }
      }
    }

    const todayReviews = hm.days.at(-1).reviews;
    const todayFocusMinutes = hm.days.at(-1).focusMinutes;

    const mistakes = this.loadMistakes();
    const highRiskMistakes = mistakes.filter((m) => Number(m.mastery) <= 2).length;

    return {
      totalCards: cards.length,
      dueCount,
      newCount,
      availableNewCount: Math.min(visibleNew, this._newAllowance(now)),
      learningCount,
      reviewCount,
      relearningCount,
      leechCount,
      suspendedCount,
      todayReviews,
      todayFocusMinutes,
      totalMistakes: mistakes.length,
      highRiskMistakes,
      currentStreak: hm.currentStreak,
      longestStreak: hm.longestStreak,
      avgRetrievability: retCount > 0 ? Math.round((retSum / retCount) * 1000) / 1000 : null,
      undoAvailable: this.undoStack.length > 0,
      undoToken: this.undoStack.at(-1)?.undoToken ?? null,
    };
  }

  // =========================================================================
  // Library Scanner, Read-Only Memory Graph, Backup Export/Import
  // =========================================================================

  scanLibrary() {
    const categories = ["courses", "papers", "visuals"];
    const result = { courses: [], papers: [], visuals: [] };

    const walk = (baseDir, relPrefix, list, depth = 0) => {
      if (depth > 4 || !existsSync(baseDir) || !safeResolveInside(this.studyRoot, baseDir)) return;
      for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
        if (ent.name.startsWith(".")) continue;
        const abs = path.join(baseDir, ent.name);
        const rel = `${relPrefix}/${ent.name}`;
        if (ent.isDirectory()) {
          walk(abs, rel, list, depth + 1);
        } else if (ent.isFile()) {
          const st = statSync(abs);
          list.push({
            name: ent.name,
            relPath: rel,
            ext: path.extname(ent.name).toLowerCase(),
            size: st.size,
            updatedAt: st.mtime.toISOString(),
          });
        }
      }
    };

    for (const cat of categories) {
      walk(path.join(this.studyRoot, cat), cat, result[cat]);
      result[cat].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    return {
      ...result,
      counts: {
        courses: result.courses.length,
        papers: result.papers.length,
        visuals: result.visuals.length,
        total: result.courses.length + result.papers.length + result.visuals.length,
      },
    };
  }

  /**
   * STRICTLY READ-ONLY reader for ai-study-memory.jsonl (AI_STUDY_MEMORY_PATH).
   * Never creates or opens write handles on memoryPath.
   */
  readMemoryGraph() {
    if (!existsSync(this.memoryPath)) {
      return {
        exists: false,
        bytes: 0,
        entities: [],
        relations: [],
        skippedLines: 0,
      };
    }

    const st = statSync(this.memoryPath);
    if (st.size === 0) {
      return {
        exists: true,
        bytes: 0,
        entities: [],
        relations: [],
        skippedLines: 0,
      };
    }

    const raw = readFileSync(this.memoryPath, "utf8");
    const entities = [];
    const relations = [];
    let skippedLines = 0;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.type === "entity" && obj.name) {
          entities.push({
            name: String(obj.name),
            entityType: String(obj.entityType || "concept"),
            observations: Array.isArray(obj.observations) ? obj.observations.map(String) : [],
          });
        } else if (obj?.type === "relation" && obj.from && obj.to) {
          relations.push({
            from: String(obj.from),
            to: String(obj.to),
            relationType: String(obj.relationType || "relates_to"),
          });
        } else {
          skippedLines++;
        }
      } catch {
        skippedLines++;
      }
    }

    return {
      exists: true,
      bytes: st.size,
      entities,
      relations,
      skippedLines,
    };
  }

  exportBackup() {
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      state: structuredClone(this.state),
      mistakes: this.loadMistakes(),
    };
  }

  async importBackup(...args) {
    return this._write(() => this._importBackup(...args));
  }

  _importBackup(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || !snapshot.state || typeof snapshot.state !== "object") {
      throw new Error("Invalid backup JSON: missing 'state' object.");
    }
    const defaults = this._createFreshState();
    const incomingState = snapshot.state;
    const restoredState = {
      schemaVersion: 1,
      settings: {
        ...defaults.settings,
        ...(incomingState.settings || {}),
        pomodoro: {
          ...defaults.settings.pomodoro,
          ...(incomingState.settings?.pomodoro || {}),
        },
      },
      courses:
        Array.isArray(incomingState.courses) && incomingState.courses.length > 0
          ? incomingState.courses
          : defaults.courses,
      decks: records(incomingState.decks),
      cards: records(incomingState.cards),
      reviewLogs: Array.isArray(incomingState.reviewLogs) ? incomingState.reviewLogs : [],
      studySessions: Array.isArray(incomingState.studySessions) ? incomingState.studySessions : [],
      examHistory: Array.isArray(incomingState.examHistory) ? incomingState.examHistory : [],
    };
    for (const [id, deck] of Object.entries(restoredState.decks)) {
      if (!deck || deck.id !== id || sanitizeSlug(id) !== id) throw new Error("Invalid backup deck.");
    }
    for (const [id, card] of Object.entries(restoredState.cards)) {
      if (!card || card.id !== id || !restoredState.decks[card.deckId] || !card.front || !card.back ||
          !Number.isInteger(card.fsrs?.state) || !Number.isFinite(Date.parse(card.fsrs.due))) {
        throw new Error("Invalid backup card or scheduling data.");
      }
    }
    if (snapshot.mistakes !== undefined && (!Array.isArray(snapshot.mistakes) ||
        snapshot.mistakes.some(m => !m || typeof m !== "object" || Array.isArray(m)))) {
      throw new Error("Invalid backup mistakes.");
    }
    const restoredMistakes = snapshot.mistakes ?? null;

    this.state = restoredState;
    this.state.undoStack = [];
    // Refresh the restored sidecars too, so a later sync cannot undo the restore.
    for (const deckId of Object.keys(this.state.decks)) this.persistDeckFiles(deckId);
    this._saveStateSync();
    if (restoredMistakes !== null) {
      this._saveMistakesSync(restoredMistakes);
    }

    return {
      restoredCards: Object.keys(this.state.cards).length,
      restoredDecks: Object.keys(this.state.decks).length,
      restoredMistakes: restoredMistakes !== null ? restoredMistakes.length : this.loadMistakes().length,
    };
  }

  getBootstrap(now = new Date()) {
    const heatmap = this.buildHeatmap(now);
    const retentionDist = this.buildRetentionDist(now);
    const library = this.scanLibrary();
    return {
      settings: this.state.settings,
      courses: this.getCoursesWithStats(now),
      decks: this.getDecksWithStats(now),
      summary: this.getSummary(now, heatmap),
      heatmap,
      retentionDist,
      libraryCounts: library.counts,
      examHistory: this.state.examHistory.slice(0, 20),
    };
  }
}
