/**
 * Persistent StudyStore & Sync Engine for AI 期末冲刺工作台
 * - Atomic writes (.tmp + renameSync) with a shared cross-process lock
 * - Configurable studyRoot & memoryPath (100% isolated in tests)
 * - Auto-syncs flashcards/ (.deck.json > .tsv > .html) preserving FSRS state by deterministic card ID
 * - 100% backwards-compatible mistakes.json (JSON Array) & mistakes.md rendering
 * - Strictly READ-ONLY reader for cross-session ai-study-memory.jsonl (AI_STUDY_MEMORY_PATH)
 */
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { buildFinalsWeek, calculateRequiredExamScore, DEFAULT_DAILY_MINUTES } from "./finals.mjs";
import {
  PRESET_ERROR_TAGS,
  SYNTHETIC_DERIVATION_TEMPLATES,
  detectPromptInjection,
  generateDerivationVariant,
} from "./practice-templates.mjs";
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
  maskClozeForClosedBook,
  parseAnkiTsv,
  parseDeckJson,
  parseLegacyDeckHtml,
  parseMarkdownCards,
  sanitizeSlug,
} from "./parsers.mjs";

import { withStudyLock, writeBatch, readMistakes, renderMistakesMarkdown } from "./study-files.mjs";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const UNDO_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EXAM_ATTEMPTS = 25;
const MAX_EXAM_RECEIPTS = 100;
const MAX_CRAM_SESSIONS = 20;

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function sha256Hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function httpError(statusCode, message, extra = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (extra && typeof extra === "object") err.payload = extra;
  return err;
}

function truncateLabel(text, maxLen = 60) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function contentSignature(card) {
  return sha256Hex(canonicalJson({
    front: String(card?.front || ""),
    back: String(card?.back || ""),
    hint: String(card?.hint || ""),
    cardType: String(card?.cardType || "basic"),
    steps: Array.isArray(card?.steps) ? card.steps : [],
    tags: Array.isArray(card?.tags) ? card.tags : [],
    sourceRef: String(card?.sourceRef || ""),
    courseId: String(card?.courseId || ""),
  }));
}

function snapshotSyncContent(card) {
  return {
    front: String(card?.front || ""),
    back: String(card?.back || ""),
    hint: String(card?.hint || ""),
    cardType: String(card?.cardType || "basic"),
    steps: Array.isArray(card?.steps) ? [...card.steps] : [],
    tags: Array.isArray(card?.tags) ? [...card.tags] : [],
    sourceRef: String(card?.sourceRef || ""),
    courseId: String(card?.courseId || ""),
  };
}

function normalizeCourseNameKey(name) {
  return String(name || "").trim().toLowerCase();
}

function arraysEqual(a, b) {
  const la = Array.isArray(a) ? a.length : 0;
  const lb = Array.isArray(b) ? b.length : 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fieldValuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return arraysEqual(a, b);
  return false;
}

function availableAt(card) {
  const due = Date.parse(card.fsrs?.due);
  const buried = card.buriedUntil ? Date.parse(card.buriedUntil) : NaN;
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
    dailyStudyMinutes: DEFAULT_DAILY_MINUTES,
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
        if (this._stateDirty) {
          // S22 Scale optimization: compact JSON for large stores (>= 500 cards) cuts serialization & write latency ~4-5x while preserving 100% JSON & atomic write durability.
          const cardCount = Object.keys(this.state.cards || {}).length;
          const serialized = cardCount >= 500
            ? `${JSON.stringify(this.state)}\n`
            : `${JSON.stringify(this.state, null, 2)}\n`;
          this._pending.set(this.statePath, serialized);
        }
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
      schemaVersion: 2,
      settings: createDefaultSettings(),
      courses: createDefaultCourses(),
      decks: Object.create(null),
      cards: Object.create(null),
      undoStack: [],
      reviewLogs: [],
      studySessions: [],
      examHistory: [],
      examAttempts: Object.create(null),
      activeExamAttemptId: null,
      examSubmitReceipts: Object.create(null),
      cramSessions: Object.create(null),
      activeCramSessionId: null,
      syncConflicts: Object.create(null),
      courseMigrationBackups: [],
      importBatches: Object.create(null),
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
        examAttempts: parsed.examAttempts && typeof parsed.examAttempts === "object" && !Array.isArray(parsed.examAttempts)
          ? records(parsed.examAttempts) : Object.create(null),
        activeExamAttemptId: typeof parsed.activeExamAttemptId === "string" ? parsed.activeExamAttemptId : null,
        examSubmitReceipts: parsed.examSubmitReceipts && typeof parsed.examSubmitReceipts === "object" && !Array.isArray(parsed.examSubmitReceipts)
          ? records(parsed.examSubmitReceipts) : Object.create(null),
        cramSessions: parsed.cramSessions && typeof parsed.cramSessions === "object" && !Array.isArray(parsed.cramSessions)
          ? records(parsed.cramSessions) : Object.create(null),
        activeCramSessionId: typeof parsed.activeCramSessionId === "string" ? parsed.activeCramSessionId : null,
        syncConflicts: parsed.syncConflicts && typeof parsed.syncConflicts === "object" && !Array.isArray(parsed.syncConflicts)
          ? records(parsed.syncConflicts) : Object.create(null),
        courseMigrationBackups: Array.isArray(parsed.courseMigrationBackups) ? parsed.courseMigrationBackups.slice(-10) : [],
        importBatches: parsed.importBatches && typeof parsed.importBatches === "object" && !Array.isArray(parsed.importBatches)
          ? records(parsed.importBatches) : Object.create(null),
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
      const deckProvided = new Set(Array.isArray(parsed.providedFields) ? parsed.providedFields : []);
      const isRichJson = Boolean(files.json);

      let deckCourseId;
      if (isRichJson) {
        if (deckProvided.has("courseId")) {
          deckCourseId = parsed.courseId || "";
        } else {
          deckCourseId = existingDeck?.courseId ?? inferCourseId([], parsed.course || parsed.deckName, this.state.courses);
        }
      } else {
        deckCourseId = parsed.courseId || existingDeck?.courseId || inferCourseId([], parsed.course || parsed.deckName, this.state.courses);
      }

      const nextDeckCourse = isRichJson
        ? (deckProvided.has("course") ? parsed.course : (existingDeck?.course || ""))
        : (parsed.course || existingDeck?.course || "");

      const nextDeckMeta = {
        id: slug,
        deckName: (isRichJson && deckProvided.has("deckName")) ? (parsed.deckName || slug) : (parsed.deckName || existingDeck?.deckName || slug),
        courseId: deckCourseId,
        course: nextDeckCourse,
        sourceFile: sourceRel,
        updatedAt: parsed.updatedAt || nowIso,
      };

      if (
        !existingDeck ||
        existingDeck.deckName !== nextDeckMeta.deckName ||
        existingDeck.courseId !== nextDeckMeta.courseId ||
        existingDeck.course !== nextDeckMeta.course ||
        existingDeck.sourceFile !== nextDeckMeta.sourceFile
      ) {
        this.state.decks[slug] = nextDeckMeta;
        changed = true;
      }

      for (const pc of parsed.cards) {
        const existing = this.state.cards[pc.id];
        if (existing && existing.deckId !== slug) continue; // rescue exports may reference an existing card
        const provided = new Set(Array.isArray(pc.providedFields) ? pc.providedFields : []);

        if (!existing) {
          const cardCourseId = isRichJson && provided.has("courseId")
            ? (pc.courseId || "")
            : (pc.courseId || inferCourseId(pc.tags, nextDeckCourse, this.state.courses) || deckCourseId);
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
          // Preserve stable cardId, FSRS state, suspended, buriedUntil, personalNote, local overrides, mistakeId, createdAt
          const nextCardType = isRichJson
            ? (provided.has("cardType") ? (pc.cardType || "basic") : (existing.cardType || "basic"))
            : (pc.cardType || existing.cardType || "basic");
          const nextHint = isRichJson
            ? (provided.has("hint") ? (pc.hint || "") : (existing.hint || ""))
            : (pc.hint || "");
          const nextSteps = isRichJson
            ? (provided.has("steps") ? (Array.isArray(pc.steps) ? pc.steps : []) : (Array.isArray(existing.steps) ? existing.steps : []))
            : (Array.isArray(pc.steps) ? pc.steps : []);
          const nextTags = isRichJson
            ? (provided.has("tags") ? (Array.isArray(pc.tags) ? pc.tags : []) : (Array.isArray(existing.tags) ? existing.tags : []))
            : (Array.isArray(pc.tags) ? pc.tags : []);
          const nextSourceRef = isRichJson
            ? (provided.has("sourceRef") ? (pc.sourceRef || "") : (existing.sourceRef || ""))
            : (pc.sourceRef ? pc.sourceRef : (existing.sourceRef || ""));
          const nextCourseId = isRichJson
            ? (provided.has("courseId") ? (pc.courseId || "") : (existing.courseId ?? ""))
            : (pc.courseId || existing.courseId || "");

          // S22 Fast path: skip allocation & conflict analysis completely when all 8 fields match
          const allMatch =
            existing.front === pc.front &&
            existing.back === pc.back &&
            (existing.hint || "") === nextHint &&
            (existing.cardType || "basic") === nextCardType &&
            (existing.sourceRef || "") === nextSourceRef &&
            (existing.courseId || "") === nextCourseId &&
            arraysEqual(existing.steps, nextSteps) &&
            arraysEqual(existing.tags, nextTags);

          if (allMatch) {
            if (this.state.syncConflicts?.[existing.id]) {
              delete this.state.syncConflicts[existing.id];
              changed = true;
            }
            continue;
          }

          const incomingSnap = {
            front: pc.front,
            back: pc.back,
            hint: nextHint,
            cardType: nextCardType,
            steps: nextSteps,
            tags: nextTags,
            sourceRef: nextSourceRef,
            courseId: nextCourseId,
          };
          const localSnap = snapshotSyncContent(existing);
          const baseSnap = existing.lastSyncedSnapshot || null;
          const overrideSet = existing.localOverrideFields?.length ? new Set(existing.localOverrideFields) : null;

          const fieldKeys = ["front", "back", "hint", "cardType", "steps", "tags", "sourceRef", "courseId"];
          const changedFields = [];
          const conflictFields = [];

          for (const key of fieldKeys) {
            const localVal = localSnap[key];
            const incomingVal = incomingSnap[key];
            if (fieldValuesEqual(localVal, incomingVal)) continue;
            const baseVal = baseSnap ? baseSnap[key] : undefined;
            const locallyEdited = Boolean(overrideSet?.has(key)) || (baseSnap !== null && !fieldValuesEqual(localVal, baseVal));
            const externallyEdited = baseSnap === null ? true : !fieldValuesEqual(incomingVal, baseVal);
            if (locallyEdited && externallyEdited) {
              conflictFields.push(key);
            } else if (!locallyEdited) {
              changedFields.push(key);
            }
          }

          if (conflictFields.length > 0) {
            this.state.syncConflicts[existing.id] = {
              cardId: existing.id,
              deckId: slug,
              detectedAt: nowIso,
              fields: conflictFields,
              local: localSnap,
              incoming: incomingSnap,
              base: baseSnap,
            };
            changed = true;
          } else if (this.state.syncConflicts[existing.id]) {
            delete this.state.syncConflicts[existing.id];
            changed = true;
          }

          if (changedFields.length > 0) {
            for (const key of changedFields) {
              existing[key] = Array.isArray(incomingSnap[key]) ? [...incomingSnap[key]] : incomingSnap[key];
            }
            existing.updatedAt = nowIso;
            updatedCards++;
            changed = true;
          }

          if (conflictFields.length === 0 && existing.lastSyncedSnapshot) {
            delete existing.lastSyncedSnapshot;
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

    const conflicts = Object.values(this.state.syncConflicts || {});
    return {
      ok: true,
      syncedDecks,
      addedCards,
      updatedCards,
      conflictCount: conflicts.length,
      conflicts,
      totalCards: Object.keys(this.state.cards).length,
      totalMistakes: this.loadMistakes().length,
    };
  }

  listSyncConflicts() {
    return Object.values(this.state.syncConflicts || {});
  }

  async resolveSyncConflict(...args) {
    return this._write(() => this._resolveSyncConflict(...args), false);
  }

  _resolveSyncConflict(cardId, { choice = "keep_local", merged = null } = {}) {
    const conflict = this.state.syncConflicts?.[cardId];
    if (!conflict) throw httpError(404, `Sync conflict for card '${cardId}' not found.`);
    const card = this.state.cards[cardId];
    if (!card) {
      delete this.state.syncConflicts[cardId];
      this._saveStateSync();
      throw httpError(404, `Card '${cardId}' not found.`);
    }
    const nowIso = new Date().toISOString();
    const fieldKeys = ["front", "back", "hint", "cardType", "steps", "tags", "sourceRef", "courseId"];
    if (choice === "use_incoming") {
      for (const k of fieldKeys) {
        if (conflict.incoming[k] !== undefined) {
          card[k] = Array.isArray(conflict.incoming[k]) ? [...conflict.incoming[k]] : conflict.incoming[k];
        }
      }
      card.localOverrideFields = [];
      card.lastSyncedSnapshot = snapshotSyncContent(card);
      card.updatedAt = nowIso;
    } else if (choice === "keep_local") {
      card.localOverrideFields = Array.from(new Set([...(card.localOverrideFields || []), ...(conflict.fields || [])]));
      card.lastSyncedSnapshot = snapshotSyncContent(conflict.incoming);
      card.updatedAt = nowIso;
      this.persistDeckFiles(card.deckId);
    } else if (choice === "merge" && merged && typeof merged === "object") {
      for (const k of fieldKeys) {
        if (merged[k] !== undefined) {
          card[k] = Array.isArray(merged[k]) ? merged[k].map((s) => String(s || "").trim()).filter(Boolean) : String(merged[k] ?? "").trim();
        }
      }
      card.localOverrideFields = [];
      card.lastSyncedSnapshot = snapshotSyncContent(card);
      card.updatedAt = nowIso;
      this.persistDeckFiles(card.deckId);
    } else {
      throw httpError(400, "Invalid conflict resolution choice. Expected 'keep_local', 'use_incoming', or 'merge'.");
    }
    delete this.state.syncConflicts[cardId];
    this._saveStateSync();
    return { ok: true, card, resolvedCardId: cardId, remainingConflicts: Object.keys(this.state.syncConflicts).length };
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
    const deckJsonBody = cards.length >= 500
      ? `${JSON.stringify(deckJsonObj)}\n`
      : `${JSON.stringify(deckJsonObj, null, 2)}\n`;
    this._pending.set(deckJsonPath, deckJsonBody);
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
    const nowMs = now.getTime();
    const byCourse = new Map();
    for (const c of Object.values(this.state.cards)) {
      if (c.suspended) continue;
      let stat = byCourse.get(c.courseId);
      if (!stat) {
        stat = { totalCards: 0, dueCards: 0, newCards: 0, visibleNew: 0, leechCards: 0 };
        byCourse.set(c.courseId, stat);
      }
      stat.totalCards++;
      if (c.fsrs?.leech) stat.leechCards++;
      if (c.fsrs?.state === CardState.New) {
        stat.newCards++;
        if (!c.buriedUntil || !(Date.parse(c.buriedUntil) > nowMs)) stat.visibleNew++;
      } else if (availableAt(c) <= nowMs) {
        stat.dueCards++;
      }
    }
    return this.state.courses.map((course) => {
      const st = byCourse.get(course.id) || { totalCards: 0, dueCards: 0, newCards: 0, visibleNew: 0, leechCards: 0 };
      const chapters = Array.isArray(course.chapters) ? course.chapters : [];
      const completedChapters = chapters.filter((ch) => ch.done).length;
      return {
        ...course,
        daysUntilExam: getDaysUntilExam(now, course.examDate),
        totalCards: st.totalCards,
        dueCards: st.dueCards,
        newCards: st.newCards,
        visibleNew: st.visibleNew,
        leechCards: st.leechCards,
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
    if (patch.examTime !== undefined) {
      const time = String(patch.examTime || "").trim();
      if (time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("请填写有效开考时间");
      course.examTime = time;
    }
    if (patch.examRoom !== undefined) course.examRoom = String(patch.examRoom || "").trim().slice(0, 100);
    if (patch.completedChapter !== undefined) {
      const chapter = course.chapters?.find(ch => ch.id === patch.completedChapter);
      if (!chapter) throw new Error("章节已变更，请刷新计划。");
      chapter.done = true;
    }
    if (patch.name !== undefined) {
      const n = String(patch.name).trim();
      if (!n) throw new Error("Course 'name' cannot be empty.");
      const prevName = course.name;
      course.name = n;
      if (prevName !== n) {
        // Keep display label synced on mistakes and decks owned by this stable courseId
        const mistakes = this.loadMistakes();
        let mistakesChanged = false;
        for (const m of mistakes) {
          if (m.courseId === course.id) {
            if (!m.legacyCourseName && prevName) m.legacyCourseName = prevName;
            m.course = n;
            m.updatedAt = new Date().toISOString();
            mistakesChanged = true;
          }
        }
        if (mistakesChanged) this._saveMistakesSync(mistakes);
        for (const deck of Object.values(this.state.decks)) {
          if (deck.courseId === course.id) {
            deck.course = n;
          }
        }
      }
    }
    if (patch.code !== undefined) course.code = String(patch.code).trim();
    if (patch.color !== undefined) course.color = String(patch.color).trim();
    if (patch.examDate !== undefined) {
      course.examDate = patch.examDate ? String(patch.examDate).trim() : null;
    }
    if (patch.finalWeight !== undefined) {
      course.finalWeight = clamp(Math.round(Number(patch.finalWeight) || 60), 1, 100);
    }
    if (patch.regularScore !== undefined) {
      course.regularScore = patch.regularScore == null || patch.regularScore === ""
        ? null : clamp(Number(patch.regularScore) || 0, 0, 100);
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
    if (patch.dailyStudyMinutes !== undefined) {
      s.dailyStudyMinutes = clamp(Math.round(Number(patch.dailyStudyMinutes) || DEFAULT_DAILY_MINUTES), 15, 600);
    }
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

  listCards({ deckId, courseId, tag, filter = "all", q, offset = 0, limit = 0 } = {}, now = new Date()) {
    const nowMs = now.getTime();
    const qLower = q ? String(q).trim().toLowerCase() : "";
    const tagLower = tag ? String(tag).trim().toLowerCase() : "";
    const list = [];

    for (const c of Object.values(this.state.cards)) {
      if (deckId && c.deckId !== deckId) continue;
      if (courseId && c.courseId !== courseId) continue;
      if (tagLower && !(c.tags || []).some((t) => String(t).toLowerCase() === tagLower)) continue;
      if (filter === "due") {
        if (c.suspended || c.fsrs?.state === CardState.New || availableAt(c) > nowMs) continue;
      } else if (filter === "new") {
        if (c.suspended || (c.fsrs?.state ?? CardState.New) !== CardState.New) continue;
      } else if (filter === "leech") {
        if (!c.fsrs?.leech) continue;
      } else if (filter === "suspended") {
        if (!c.suspended) continue;
      }
      if (qLower) {
        const hay = `${c.front} ${c.back} ${c.hint || ""} ${(c.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }
      list.push(c);
    }

    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const cap = Math.floor(Number(limit) || 0);
    const sliced = cap > 0 ? list.slice(start, start + cap) : (start > 0 ? list.slice(start) : list);

    return sliced.map((c) => ({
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
        delete existing.lastSyncedSnapshot;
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
    const preEditSnapshot = patch.persistDeck === false && !card.lastSyncedSnapshot ? snapshotSyncContent(card) : null;
    let contentChanged = false;
    const editedFields = [];

    if (patch.front !== undefined) {
      const f = String(patch.front).trim();
      if (!f) throw new Error("Card 'front' cannot be empty.");
      if (card.front !== f) editedFields.push("front");
      card.front = f;
      contentChanged = true;
    }
    if (patch.back !== undefined) {
      const b = String(patch.back).trim();
      if (!b) throw new Error("Card 'back' cannot be empty.");
      if (card.back !== b) editedFields.push("back");
      card.back = b;
      contentChanged = true;
    }
    if (patch.hint !== undefined) {
      const h = String(patch.hint || "").trim();
      if ((card.hint || "") !== h) editedFields.push("hint");
      card.hint = h;
      contentChanged = true;
    }
    if (patch.cardType !== undefined && ["basic", "cloze", "derivation"].includes(patch.cardType)) {
      if (card.cardType !== patch.cardType) editedFields.push("cardType");
      card.cardType = patch.cardType;
      contentChanged = true;
    }
    if (Array.isArray(patch.steps)) {
      const nextSteps = patch.steps.map((s) => String(s || "").trim()).filter(Boolean);
      if (canonicalJson(card.steps || []) !== canonicalJson(nextSteps)) editedFields.push("steps");
      card.steps = nextSteps;
      contentChanged = true;
    }
    if (Array.isArray(patch.tags)) {
      const nextTags = patch.tags.map((t) => String(t || "").trim()).filter(Boolean);
      if (canonicalJson(card.tags || []) !== canonicalJson(nextTags)) editedFields.push("tags");
      card.tags = nextTags;
      contentChanged = true;
    }
    if (patch.sourceRef !== undefined) {
      const sr = String(patch.sourceRef || "").trim();
      if ((card.sourceRef || "") !== sr) editedFields.push("sourceRef");
      card.sourceRef = sr;
      contentChanged = true;
    }
    if (patch.courseId !== undefined) {
      const cid = String(patch.courseId || "").trim();
      if ((card.courseId || "") !== cid) editedFields.push("courseId");
      card.courseId = cid;
      contentChanged = true;
    }
    if (patch.personalNote !== undefined) {
      card.personalNote = String(patch.personalNote ?? "").slice(0, 4000);
    }
    if (patch.suspended !== undefined) card.suspended = Boolean(patch.suspended);
    if (patch.buriedUntil !== undefined) card.buriedUntil = patch.buriedUntil ? String(patch.buriedUntil) : null;
    if (patch.resetProgress) {
      this.state.undoStack = this.undoStack.filter(e => e.cardId !== cardId);
      card.fsrs = createEmptyFsrsState(new Date());
    }
    card.updatedAt = new Date().toISOString();

    if (editedFields.length > 0) {
      card.localOverrideFields = Array.from(new Set([...(card.localOverrideFields || []), ...editedFields]));
      if (preEditSnapshot) card.lastSyncedSnapshot = preEditSnapshot;
    }
    if (contentChanged) {
      if (patch.persistDeck !== false) {
        this.persistDeckFiles(card.deckId);
        delete card.lastSyncedSnapshot;
        if (this.state.syncConflicts?.[cardId]) delete this.state.syncConflicts[cardId];
      }
    }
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
  // FSRS-5 Study Queue, Cram Frozen Session, Review & Strict Tokenized Undo
  // =========================================================================

  _formatUndoTarget(entry) {
    if (!entry) return null;
    if (entry.kind === "bury_siblings") {
      return {
        undoToken: entry.undoToken,
        kind: "bury_siblings",
        cardId: entry.cardId,
        cardFront: entry.cardFront || `暂缓 ${entry.buriedIds?.length || 0} 张同源卡`,
        deckId: entry.deckId || "",
        deckName: entry.deckName || "",
        courseId: entry.courseId || "",
        buriedIds: Array.isArray(entry.buriedIds) ? [...entry.buriedIds] : [],
        round: 1,
        mode: "fsrs",
        source: "bury_siblings",
        affectedFsrs: false,
        cramSessionId: null,
        createdAt: entry.createdAt || null,
        expiresAt: entry.expiresAt || null,
      };
    }
    const card = this.state.cards[entry.cardId];
    const deck = card ? this.state.decks[card.deckId] : (entry.deckId ? this.state.decks[entry.deckId] : null);
    return {
      undoToken: entry.undoToken,
      kind: "review",
      cardId: entry.cardId,
      cardFront: entry.cardFront || truncateLabel(card?.front || entry.cardId, 60),
      deckId: entry.deckId || card?.deckId || "",
      deckName: entry.deckName || deck?.deckName || card?.deckId || "",
      courseId: entry.courseId || card?.courseId || "",
      rating: entry.rating ?? null,
      round: entry.round ?? 1,
      mode: entry.mode || "fsrs",
      source: entry.source || (entry.mode === "cram" ? "cram" : "fsrs"),
      affectedFsrs: Boolean(entry.affectedFsrs),
      cramSessionId: entry.cramSessionId || null,
      createdAt: entry.createdAt || null,
      expiresAt: entry.expiresAt || null,
    };
  }

  _getActiveUndoEntry(now = new Date()) {
    const nowMs = now.getTime();
    const top = this.undoStack.at(-1);
    if (!top) return null;
    if (top.source === "mock_exam" || top.examAttemptId) return null;
    if (top.expiresAt && Date.parse(top.expiresAt) <= nowMs) return null;
    return top;
  }

  getUndoTarget(now = new Date()) {
    return this._formatUndoTarget(this._getActiveUndoEntry(now));
  }

  _newAllowance(now) {
    const today = getDayKey(now);
    const introduced = new Set();
    for (const log of this.state.reviewLogs) {
      if (log.stateBefore === CardState.New && (log.affectedFsrs ?? log.mode === "fsrs")
          && (log.dayKey || getDayKey(log.reviewedAt)) === today) introduced.add(log.cardId);
    }
    return Math.max(0, (this.state.settings.dailyNewLimit ?? 50) - introduced.size);
  }

  _summarizeCramSession(session) {
    if (!session) return null;
    const cardIds = Array.isArray(session.cardIds) ? session.cardIds : [];
    const seenIds = Array.isArray(session.seenIds) ? session.seenIds : [];
    const requeuedIds = Array.isArray(session.requeuedIds) ? session.requeuedIds : [];
    const seenSet = new Set(seenIds);
    const skippedCards = [];
    const updatedCards = [];
    let remainingBase = 0;

    for (let i = 0; i < cardIds.length; i++) {
      const cid = cardIds[i];
      const card = this.state.cards[cid];
      if (!card) {
        skippedCards.push({ cardId: cid, reason: "deleted", message: "卡片已被删除，已自动跳过" });
        continue;
      }
      if (card.suspended) {
        skippedCards.push({ cardId: cid, reason: "suspended", message: "卡片已暂停，已自动跳过" });
        continue;
      }
      const snapSig = session.cardSignatures?.[cid];
      if (snapSig && contentSignature(card) !== snapSig) {
        updatedCards.push({ cardId: cid, reason: "updated", message: "卡片内容已更新，显示最新版本" });
      }
      if (!seenSet.has(cid)) remainingBase++;
    }

    const activeRequeued = requeuedIds.filter((cid) => {
      const card = this.state.cards[cid];
      return Boolean(card && !card.suspended);
    });

    return {
      id: session.id,
      reschedule: Boolean(session.reschedule),
      totalCards: cardIds.length,
      seenCount: seenSet.size,
      remainingCount: remainingBase + activeRequeued.length,
      requeuedCount: activeRequeued.length,
      cursor: Math.max(0, Math.min(Number(session.cursor || 0), cardIds.length)),
      filters: session.filters || {},
      skippedCards,
      updatedCards,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  _createCramSession(orderedCards, filters, { reschedule = false } = {}, now = new Date()) {
    const id = `cram_${randomUUID().slice(0, 10)}`;
    const nowIso = now.toISOString();
    const cardIds = orderedCards.map((c) => c.id);
    const cardSignatures = Object.create(null);
    for (const c of orderedCards) {
      cardSignatures[c.id] = contentSignature(c);
    }
    const session = {
      id,
      cardIds,
      cardSignatures,
      seenIds: [],
      requeuedIds: [],
      cursor: 0,
      reschedule: Boolean(reschedule),
      filters,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.cramSessions[id] = session;
    this.state.activeCramSessionId = id;
    const keys = Object.keys(this.state.cramSessions);
    if (keys.length > MAX_CRAM_SESSIONS) {
      keys
        .sort((a, b) => String(this.state.cramSessions[a]?.updatedAt || "").localeCompare(String(this.state.cramSessions[b]?.updatedAt || "")))
        .slice(0, keys.length - MAX_CRAM_SESSIONS)
        .forEach((k) => { if (k !== id) delete this.state.cramSessions[k]; });
    }
    return session;
  }

  getActiveCramSession() {
    const id = this.state.activeCramSessionId;
    if (!id || !this.state.cramSessions?.[id]) return null;
    return this._summarizeCramSession(this.state.cramSessions[id]);
  }

  async updateCramSession(...args) {
    return this._write(() => this._updateCramSession(...args));
  }

  _updateCramSession(sessionId, patch = {}, now = new Date()) {
    const session = this.state.cramSessions?.[sessionId];
    if (!session) throw httpError(404, `Cram session '${sessionId}' not found.`);
    if (patch.reschedule !== undefined) session.reschedule = Boolean(patch.reschedule);
    if (patch.cursor !== undefined) {
      const c = Math.max(0, Math.min(Math.floor(Number(patch.cursor) || 0), session.cardIds.length));
      session.cursor = c;
    }
    session.updatedAt = now.toISOString();
    this._saveStateSync();
    return this._summarizeCramSession(session);
  }

  getStudyQueue(
    {
      mode = "fsrs",
      filter = "all",
      deckId,
      courseId,
      tag,
      cardId,
      onlyLeeches = false,
      onlyMistakes = false,
      offset = 0,
      cursor = undefined,
      limit = 50,
      cramSessionId = undefined,
      reschedule = undefined,
      resetSession = false,
    } = {},
    now = new Date()
  ) {
    const nowMs = now.getTime();
    const studyMode = mode === "cram" ? "cram" : "fsrs";
    const cap = clamp(Math.round(Number(limit) || 50), 1, 200);
    const tagLower = tag ? String(tag).trim().toLowerCase() : "";

    const formatCard = (card, sessionNotice = null) => {
      const examDate = this.getExamDateForCard(card);
      const preview = previewRatings(card, now, this.state.settings, examDate);
      const course = this.getCourseById(card.courseId);
      const deck = this.state.decks[card.deckId];
      const out = {
        ...card,
        courseName: course?.name || deck?.course || "",
        deckName: deck?.deckName || card.deckId,
        examDate,
        crunchApplied: Boolean(preview[3]?.crunchApplied || preview[4]?.crunchApplied),
        retrievability: currentRetrievability(card, now),
        preview,
      };
      if (sessionNotice) out.sessionNotice = sessionNotice;
      return out;
    };

    const undoTarget = this.getUndoTarget(now);

    if (studyMode === "cram") {
      let session = (!resetSession && cramSessionId) ? this.state.cramSessions?.[cramSessionId] : null;
      const filters = {
        deckId: deckId || "",
        courseId: courseId || "",
        tag: tagLower || "",
        cardId: cardId || "",
        onlyLeeches: Boolean(onlyLeeches),
        onlyMistakes: Boolean(onlyMistakes),
      };

      if (!session) {
        let pool = Object.values(this.state.cards).filter((c) => !c.suspended);
        if (cardId) pool = pool.filter((c) => c.id === cardId);
        if (deckId) pool = pool.filter((c) => c.deckId === deckId);
        if (courseId) pool = pool.filter((c) => c.courseId === courseId);
        if (tagLower) pool = pool.filter((c) => (c.tags || []).some((t) => String(t).toLowerCase() === tagLower));
        if (onlyLeeches) pool = pool.filter((c) => Boolean(c.fsrs?.leech));
        if (onlyMistakes) {
          const mistakeCardIds = new Set(this.loadMistakes().map((m) => m?.cardId).filter(Boolean));
          pool = pool.filter((c) => Boolean(c.mistakeId) || mistakeCardIds.has(c.id) || c.deckId === "错题强化牌组");
        }
        const recall = new Map();
        const recallOf = (c) => {
          if (!recall.has(c)) recall.set(c, currentRetrievability(c, now));
          return recall.get(c);
        };
        const ordered = [...pool].sort((a, b) => {
          const leechDiff = Number(Boolean(b.fsrs?.leech)) - Number(Boolean(a.fsrs?.leech));
          if (leechDiff !== 0) return leechDiff;
          const mistakeDiff = Number(Boolean(b.mistakeId)) - Number(Boolean(a.mistakeId));
          if (mistakeDiff !== 0) return mistakeDiff;
          const rA = recallOf(a) ?? 0.5;
          const rB = recallOf(b) ?? 0.5;
          return rA - rB || (b.fsrs?.lapses || 0) - (a.fsrs?.lapses || 0) || String(a.id).localeCompare(String(b.id));
        });

        const shouldReschedule = reschedule === true || reschedule === "1" || reschedule === "true";
        if (this._pending) {
          session = this._createCramSession(ordered, filters, { reschedule: shouldReschedule }, now);
          this._saveStateSync();
        } else {
          session = this._write(() => {
            const created = this._createCramSession(ordered, filters, { reschedule: shouldReschedule }, now);
            this._saveStateSync();
            return created;
          });
        }
      } else if (reschedule !== undefined) {
        const nextResched = reschedule === true || reschedule === "1" || reschedule === "true";
        if (session.reschedule !== nextResched) {
          if (this._pending) {
            session.reschedule = nextResched;
            session.updatedAt = now.toISOString();
            this._saveStateSync();
          } else {
            this._write(() => {
              const s = this.state.cramSessions?.[session.id];
              if (s) {
                s.reschedule = nextResched;
                s.updatedAt = now.toISOString();
                this._saveStateSync();
              }
            });
            session = this.state.cramSessions[session.id];
          }
        }
      }

      const rawCursor = cursor !== undefined && cursor !== null && cursor !== ""
        ? cursor
        : (offset !== undefined && offset !== null && offset !== "" && Number(offset) > 0 ? offset : null);
      const explicitPos = rawCursor !== null && Number.isFinite(Number(rawCursor))
        ? Math.max(0, Math.floor(Number(rawCursor)))
        : null;
      const startPos = explicitPos !== null ? explicitPos : Math.max(0, Number(session.cursor || 0));

      const queue = [];
      const seenSet = new Set(session.seenIds || []);
      const includedIds = new Set();

      // Requeued cards (explicit user re-practice) are served before remaining unseen cards when at current cursor
      if (explicitPos === null || explicitPos === Number(session.cursor || 0)) {
        for (const cid of session.requeuedIds || []) {
          if (queue.length >= cap) break;
          if (includedIds.has(cid)) continue;
          const card = this.state.cards[cid];
          if (!card || card.suspended) continue;
          const snapSig = session.cardSignatures?.[cid];
          const notice = snapSig && contentSignature(card) !== snapSig
            ? { code: "updated", message: "卡片内容已更新，显示最新版本" }
            : { code: "requeued", message: "主动再练队列中的卡片" };
          queue.push(formatCard(card, notice));
          includedIds.add(cid);
        }
      }

      let scanPos = startPos;
      while (scanPos < session.cardIds.length && queue.length < cap) {
        const cid = session.cardIds[scanPos];
        scanPos++;
        if (includedIds.has(cid)) continue;
        if (explicitPos === null && seenSet.has(cid)) continue;
        const card = this.state.cards[cid];
        if (!card || card.suspended) continue;
        const snapSig = session.cardSignatures?.[cid];
        const notice = snapSig && contentSignature(card) !== snapSig
          ? { code: "updated", message: "卡片内容已更新，显示最新版本" }
          : null;
        queue.push(formatCard(card, notice));
        includedIds.add(cid);
      }

      let hasMore = false;
      for (let i = scanPos; i < session.cardIds.length; i++) {
        const cid = session.cardIds[i];
        const card = this.state.cards[cid];
        if (!card || card.suspended) continue;
        if (explicitPos === null && seenSet.has(cid)) continue;
        hasMore = true;
        break;
      }

      const nextCursor = hasMore ? scanPos : null;
      const summary = this._summarizeCramSession(session);
      const totalNew = session.cardIds.filter((cid) => {
        const c = this.state.cards[cid];
        return c && !c.suspended && (c.fsrs?.state ?? CardState.New) === CardState.New;
      }).length;

      return {
        mode: "cram",
        cramSessionId: session.id,
        cramSession: summary,
        cursor: startPos,
        nextCursor,
        nextOffset: nextCursor,
        undoToken: undoTarget?.undoToken ?? null,
        undoTarget,
        undoPreview: undoTarget,
        totalDue: summary.remainingCount,
        totalNew,
        count: queue.length,
        queue,
      };
    }

    // Normal FSRS queue (always dynamically computed from due status, never frozen by cram snapshots)
    const queueFilter = ["due", "new", "high_risk", "ahead"].includes(String(filter || "").toLowerCase())
      ? String(filter).toLowerCase()
      : "all";

    let scopedAll = Object.values(this.state.cards);
    if (deckId) scopedAll = scopedAll.filter((c) => c.deckId === deckId);
    if (courseId) scopedAll = scopedAll.filter((c) => c.courseId === courseId);
    if (tagLower) scopedAll = scopedAll.filter((c) => (c.tags || []).some((t) => String(t).toLowerCase() === tagLower));
    if (onlyLeeches) scopedAll = scopedAll.filter((c) => Boolean(c.fsrs?.leech));

    const allMistakes = this.loadMistakes();
    const mistakeCardIds = new Set(allMistakes.map((m) => m?.cardId).filter(Boolean));
    const highRiskCardIds = new Set(
      allMistakes.filter((m) => Number(m?.mastery ?? 1) <= 2 && m?.cardId).map((m) => m.cardId)
    );
    const highRiskMistakeIds = new Set(
      allMistakes.filter((m) => Number(m?.mastery ?? 1) <= 2).map((m) => m.id)
    );

    if (onlyMistakes) {
      scopedAll = scopedAll.filter((c) => Boolean(c.mistakeId) || mistakeCardIds.has(c.id) || c.deckId === "错题强化牌组");
    }
    if (queueFilter === "high_risk") {
      scopedAll = scopedAll.filter(
        (c) => Boolean(c.fsrs?.leech) || highRiskCardIds.has(c.id) || (c.mistakeId && highRiskMistakeIds.has(c.mistakeId))
      );
    }

    const activeNotSuspended = scopedAll.filter((c) => !c.suspended);
    const pool = activeNotSuspended.filter((c) => !c.buriedUntil || !(Date.parse(c.buriedUntil) > nowMs));

    const recall = new Map();
    const recallOf = (card) => {
      if (!recall.has(card)) recall.set(card, currentRetrievability(card, now));
      return recall.get(card);
    };

    const learnAheadMs = (this.state.settings.learnAheadMin ?? 20) * 60_000;
    const aheadHorizonMs = 7 * MS_PER_DAY;
    const learningDue = [];
    const learningAhead = [];
    const reviewDue = [];
    const aheadCards = [];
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
        } else {
          if ((st === CardState.Learning || st === CardState.Relearning) && dueMs <= nowMs + learnAheadMs) {
            learningAhead.push(c);
          }
          if (dueMs <= nowMs + aheadHorizonMs) {
            aheadCards.push(c);
          }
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
    aheadCards.sort((a, b) => Date.parse(a.fsrs.due) - Date.parse(b.fsrs.due));

    const newAllowance = this._newAllowance(now);
    const allowedNew = newCards.slice(0, newAllowance);

    const includeLearnAhead =
      learningAhead.length > 0 &&
      (onlyMistakes || queueFilter === "high_risk" || (queueFilter === "all" && learningDue.length === 0 && reviewDue.length === 0 && allowedNew.length === 0));
    const activeLearning = includeLearnAhead ? [...learningDue, ...learningAhead] : learningDue;

    const totalDue = activeLearning.length + reviewDue.length;
    const totalNew = allowedNew.length;

    let ordered;
    if (queueFilter === "due") {
      // Exact 1:1 with dueCount (never mixes new cards into due queue)
      ordered = [...learningDue, ...reviewDue];
    } else if (queueFilter === "new") {
      // Exact 1:1 with availableNewCount (NEVER falls back to due/mixed cards when daily quota is 0!)
      ordered = [...allowedNew];
    } else if (queueFilter === "ahead") {
      ordered = [...aheadCards];
    } else if (queueFilter === "high_risk") {
      ordered = [...learningDue, ...reviewDue, ...allowedNew, ...learningAhead, ...aheadCards];
    } else {
      ordered = [...learningDue, ...reviewDue, ...allowedNew, ...(includeLearnAhead ? learningAhead : [])];
    }

    const queue = ordered.slice(0, cap).map((card) => formatCard(card));

    let emptyReason = null;
    let emptyMessage = "";
    const alternatives = [];
    if (queue.length === 0) {
      const buriedCount = activeNotSuspended.length - pool.length;
      if (scopedAll.length === 0) {
        emptyReason = queueFilter === "high_risk" ? "no_high_risk" : "empty_deck";
        emptyMessage = queueFilter === "high_risk"
          ? "当前筛选范围内没有高危错题卡或顽固卡。"
          : "当前牌组或课程下还没有闪卡，可先导入讲义或试用内置示例。";
        alternatives.push(
          { action: "import", label: "导入一份讲义抽卡", route: "library", params: {} },
          { action: "demo", label: "用示例题练一次", route: "flashcards", params: { demo: "1" } }
        );
      } else if (activeNotSuspended.length === 0) {
        emptyReason = "all_suspended";
        emptyMessage = "该范围内的卡片已全部暂停，请先在卡片浏览中解除暂停。";
        alternatives.push({ action: "browse_suspended", label: "查看已暂停卡片", route: "flashcards", params: { browser: "suspended" } });
      } else if (pool.length === 0 && buriedCount > 0) {
        emptyReason = "all_buried";
        emptyMessage = `当前范围内有 ${buriedCount} 张卡片已暂缓到明天，可改练冲刺模式或查看其他课程。`;
        alternatives.push({ action: "cram", label: "进入冲刺模式练习", route: "flashcards", params: { mode: "cram", course: courseId || "", deck: deckId || "" } });
      } else if (queueFilter === "new" && newAllowance === 0) {
        emptyReason = "daily_new_quota_zero";
        emptyMessage = "今日新卡额度已为 0（已达每日上限或设为 0），不会自动混入旧卡。";
        if (learningDue.length + reviewDue.length > 0) {
          alternatives.push({ action: "review_due", label: `改为复习 ${learningDue.length + reviewDue.length} 张到期卡`, route: "flashcards", params: { filter: "due", course: courseId || "", deck: deckId || "" } });
        }
        alternatives.push(
          { action: "cram", label: "用冲刺模式无计划外刷题", route: "flashcards", params: { mode: "cram", course: courseId || "", deck: deckId || "" } },
          { action: "settings", label: "临时调整每日新卡额度", route: "dashboard", params: {} }
        );
      } else if (queueFilter === "due") {
        emptyReason = "no_due_cards";
        emptyMessage = "太棒了！当前范围内今日到期卡已全部清空。";
        if (allowedNew.length > 0) {
          alternatives.push({ action: "study_new", label: `学习 ${allowedNew.length} 张今日新卡`, route: "flashcards", params: { filter: "new", course: courseId || "", deck: deckId || "" } });
        }
        if (aheadCards.length > 0) {
          alternatives.push({ action: "study_ahead", label: `提前预习 ${aheadCards.length} 张近期卡`, route: "flashcards", params: { filter: "ahead", course: courseId || "", deck: deckId || "" } });
        }
        alternatives.push({ action: "rest", label: "休息一下或去做限时小测", route: "exam", params: {} });
      } else {
        emptyReason = queueFilter === "new" ? "no_new_cards" : "no_due_cards";
        emptyMessage = queueFilter === "new"
          ? "当前范围内已无待学新卡，可转向到期复习或冲刺模式。"
          : "当前暂无到期或可学卡片，可以提前预习、冲刺刷题或休息。";
        if (aheadCards.length > 0) {
          alternatives.push({ action: "study_ahead", label: `提前预习 ${aheadCards.length} 张卡`, route: "flashcards", params: { filter: "ahead", course: courseId || "", deck: deckId || "" } });
        }
        alternatives.push({ action: "cram", label: "考前冲刺模式", route: "flashcards", params: { mode: "cram", course: courseId || "", deck: deckId || "" } });
      }
    }

    return {
      mode: "fsrs",
      filter: queueFilter,
      undoToken: undoTarget?.undoToken ?? null,
      undoTarget,
      undoPreview: undoTarget,
      totalDue,
      totalNew,
      newAllowance,
      aheadCount: aheadCards.length,
      count: queue.length,
      nextOffset: null,
      emptyReason,
      emptyMessage,
      alternatives,
      queue,
    };
  }

  async reviewCard(...args) {
    return this._write(() => this._reviewCard(...args));
  }

  _reviewCard(
    {
      cardId,
      rating,
      durationMs = 0,
      mode = "fsrs",
      affectFsrs,
      expectedReps,
      selfNote = "",
      cramSessionId = null,
      requeue = undefined,
      source = null,
      pushUndo = true,
      examAttemptId = null,
    } = {},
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
    const cramSession = studyMode === "cram" && cramSessionId ? this.state.cramSessions?.[cramSessionId] : null;
    const shouldUpdateFsrs = studyMode === "cram"
      ? (affectFsrs !== undefined ? affectFsrs === true : Boolean(cramSession?.reschedule))
      : affectFsrs !== false;

    if (card.suspended || (studyMode === "fsrs" && Date.parse(card.buriedUntil) > now.getTime())) {
      throw httpError(409, "卡片已暂停或暂缓复习，请刷新队列。");
    }
    if (shouldUpdateFsrs && expectedReps !== undefined && expectedReps !== card.fsrs.reps) {
      throw httpError(409, "评分已变化，请刷新队列。");
    }
    if (shouldUpdateFsrs && studyMode === "fsrs" && card.fsrs.state === CardState.New && !this._newAllowance(now)) {
      throw httpError(409, "今日新卡已达上限，请刷新队列。");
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

    let cramSnapshotBefore = null;
    if (cramSession) {
      cramSnapshotBefore = {
        seenIds: [...(cramSession.seenIds || [])],
        requeuedIds: [...(cramSession.requeuedIds || [])],
        cursor: Number(cramSession.cursor || 0),
      };
      // Remove from requeued if it was served from requeuedIds
      const rqIdx = cramSession.requeuedIds.indexOf(card.id);
      if (rqIdx !== -1) cramSession.requeuedIds.splice(rqIdx, 1);

      if (!cramSession.seenIds.includes(card.id)) {
        cramSession.seenIds.push(card.id);
      }
      // Advance cursor past consecutive seen/deleted/suspended cards from current cursor
      while (cramSession.cursor < cramSession.cardIds.length) {
        const cid = cramSession.cardIds[cramSession.cursor];
        const cObj = this.state.cards[cid];
        if (!cObj || cObj.suspended || cramSession.seenIds.includes(cid)) {
          cramSession.cursor++;
        } else {
          break;
        }
      }
      const shouldRequeue = requeue === true;
      if (shouldRequeue && !cramSession.requeuedIds.includes(card.id)) {
        cramSession.requeuedIds.push(card.id);
      }
      cramSession.updatedAt = now.toISOString();
    }

    const reviewSource = source || (examAttemptId ? "mock_exam" : studyMode === "cram" ? "cram" : "fsrs");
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
      source: reviewSource,
      examAttemptId: examAttemptId || undefined,
      cramSessionId: cramSession?.id || undefined,
      affectedFsrs: shouldUpdateFsrs,
      selfNote: selfNote ? String(selfNote).slice(0, 1000) : undefined,
      reviewedAt: now.toISOString(),
      dayKey: getDayKey(now),
    };
    this.state.reviewLogs.push(reviewLog);

    let undoToken = null;
    let undoTarget = null;
    if (pushUndo && !examAttemptId && reviewSource !== "mock_exam") {
      undoToken = `undo_${randomUUID().slice(0, 10)}`;
      const deck = this.state.decks[card.deckId];
      const undoEntry = {
        undoToken,
        cardId: card.id,
        cardFront: truncateLabel(card.front, 60),
        deckId: card.deckId,
        deckName: deck?.deckName || card.deckId,
        courseId: card.courseId,
        rating: ratingNum,
        round: (prevFsrs.reps || 0) + 1,
        mode: studyMode,
        source: reviewSource,
        affectedFsrs: shouldUpdateFsrs,
        cramSessionId: cramSession?.id || null,
        cramSnapshotBefore,
        prevFsrs,
        reviewLogId: reviewLog.id,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + UNDO_TTL_MS).toISOString(),
      };
      this.undoStack.push(undoEntry);
      if (this.undoStack.length > this.maxUndoStack) {
        this.undoStack.shift();
      }
      undoTarget = this._formatUndoTarget(undoEntry);
    }

    this._saveStateSync();

    return {
      card: { ...card, retrievability: currentRetrievability(card, now) },
      reviewLog,
      preview: studyMode === "cram" ? previewRatings(card, now, this.state.settings, examDate) : undefined,
      undoToken,
      undoTarget,
      undoPreview: undoTarget,
      cramSession: cramSession ? this._summarizeCramSession(cramSession) : undefined,
      stats: summarize ? this.getSummary(now) : undefined,
    };
  }

  async undoLastReview(...args) {
    return this._write(() => this._undoLastReview(...args));
  }

  _undoLastReview(undoToken, now = new Date()) {
    const token = typeof undoToken === "string" ? undoToken.trim() : "";
    const latestTarget = this.getUndoTarget(now);
    if (!token) {
      throw httpError(400, "撤销操作必须提供有效的操作令牌 (undoToken)。", {
        code: "UNDO_TOKEN_REQUIRED",
        latestUndo: latestTarget,
      });
    }

    const entry = this.undoStack.at(-1);
    if (!entry) {
      throw httpError(409, "当前没有可撤销的复习记录。", {
        code: "UNDO_EMPTY",
        latestUndo: null,
      });
    }
    if (entry.source === "mock_exam" || entry.examAttemptId) {
      throw httpError(409, "模拟考写回记录不可通过单卡撤销部分撤回。", {
        code: "UNDO_EXAM_ISOLATED",
        latestUndo: null,
      });
    }
    if (entry.undoToken !== token) {
      throw httpError(409, "撤销令牌已失效或与其他页面不同步，请刷新后重试。", {
        code: "UNDO_TOKEN_MISMATCH",
        latestUndo: latestTarget,
      });
    }
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now.getTime()) {
      throw httpError(409, "撤销令牌已过期，无法撤销该次评分。", {
        code: "UNDO_TOKEN_EXPIRED",
        latestUndo: null,
      });
    }

    if (entry.kind === "bury_siblings") {
      this.undoStack.pop();
      const restoredIds = [];
      for (const item of entry.prevBuried || []) {
        const c = this.state.cards[item.cardId];
        if (c) {
          c.buriedUntil = item.buriedUntil ?? null;
          c.updatedAt = now.toISOString();
          restoredIds.push(c.id);
        }
      }
      this._saveStateSync();
      const nextTarget = this.getUndoTarget(now);
      return {
        card: null,
        undoneKind: "bury_siblings",
        unburiedIds: restoredIds,
        undoneTarget: this._formatUndoTarget(entry),
        remainingUndoCount: this.undoStack.length,
        undoToken: nextTarget?.undoToken ?? null,
        undoTarget: nextTarget,
        undoPreview: nextTarget,
        stats: this.getSummary(now),
      };
    }

    const card = this.state.cards[entry.cardId];
    const log = this.state.reviewLogs.findLast((l) => l.id === entry.reviewLogId);
    if (!card || log?.id !== entry.reviewLogId || (log.affectedFsrs && card.fsrs.lastReview !== log.reviewedAt)) {
      throw httpError(409, "卡片进度已变化，不能撤销。", {
        code: "UNDO_STATE_DRIFT",
        latestUndo: latestTarget,
      });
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

    let restoredCramSession = undefined;
    if (entry.cramSessionId && entry.cramSnapshotBefore && this.state.cramSessions?.[entry.cramSessionId]) {
      const s = this.state.cramSessions[entry.cramSessionId];
      s.seenIds = [...entry.cramSnapshotBefore.seenIds];
      s.requeuedIds = [...entry.cramSnapshotBefore.requeuedIds];
      s.cursor = Number(entry.cramSnapshotBefore.cursor || 0);
      s.updatedAt = now.toISOString();
      restoredCramSession = this._summarizeCramSession(s);
    }

    this._saveStateSync();

    const nextTarget = this.getUndoTarget(now);
    return {
      card: card ? { ...card, retrievability: currentRetrievability(card, now) } : null,
      undoneLogId: entry.reviewLogId,
      undoneTarget: this._formatUndoTarget(entry),
      remainingUndoCount: this.undoStack.length,
      undoToken: nextTarget?.undoToken ?? null,
      undoTarget: nextTarget,
      undoPreview: nextTarget,
      cramSession: restoredCramSession,
      stats: this.getSummary(now),
    };
  }

  async burySiblings(...args) {
    return this._write(() => this._burySiblings(...args));
  }

  _burySiblings({ cardId, until = null } = {}, now = new Date()) {
    const anchor = this.state.cards[cardId];
    if (!anchor) throw httpError(404, `Card '${cardId}' not found.`);

    const tomorrowStart = addLocalDays(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 4, 0, 0, 0), 1);
    const untilIso = until && Number.isFinite(Date.parse(until)) ? new Date(until).toISOString() : tomorrowStart.toISOString();

    const baseSource = String(anchor.sourceRef || "").trim();
    const anchorPlain = String(anchor.front || "").replace(/\{\{c\d+::([\s\S]*?)(?:::[^{}]*)?\}\}/gi, "$1").trim();

    const siblings = Object.values(this.state.cards).filter((c) => {
      if (c.id === anchor.id || c.suspended) return false;
      if (baseSource && String(c.sourceRef || "").trim() === baseSource) return true;
      if (c.deckId === anchor.deckId && c.cardType === "cloze" && anchor.cardType === "cloze") {
        const plain = String(c.front || "").replace(/\{\{c\d+::([\s\S]*?)(?:::[^{}]*)?\}\}/gi, "$1").trim();
        if (plain && plain === anchorPlain) return true;
      }
      return false;
    });

    const prevBuried = [];
    const buriedIds = [];
    for (const sib of siblings) {
      prevBuried.push({ cardId: sib.id, buriedUntil: sib.buriedUntil ?? null });
      sib.buriedUntil = untilIso;
      sib.updatedAt = now.toISOString();
      buriedIds.push(sib.id);
    }

    let undoToken = null;
    let undoTarget = null;
    if (buriedIds.length > 0) {
      undoToken = `undo_bury_${randomUUID().slice(0, 10)}`;
      const deck = this.state.decks[anchor.deckId];
      const entry = {
        undoToken,
        kind: "bury_siblings",
        cardId: anchor.id,
        cardFront: `暂缓 ${buriedIds.length} 张同源卡至明天`,
        deckId: anchor.deckId,
        deckName: deck?.deckName || anchor.deckId,
        courseId: anchor.courseId,
        source: "bury_siblings",
        buriedIds,
        prevBuried,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + UNDO_TTL_MS).toISOString(),
      };
      this.undoStack.push(entry);
      if (this.undoStack.length > this.maxUndoStack) this.undoStack.shift();
      undoTarget = this._formatUndoTarget(entry);
      this._saveStateSync();
    }

    return {
      ok: true,
      anchorCardId: anchor.id,
      buriedIds,
      buriedCount: buriedIds.length,
      until: untilIso,
      undoToken,
      undoBuryToken: undoToken,
      undoTarget,
    };
  }

  async unburySiblings(...args) {
    return this._write(() => this._unburySiblings(...args));
  }

  _unburySiblings({ undoBuryToken = null, undoToken = null, cardIds = null } = {}, now = new Date()) {
    const token = String(undoBuryToken || undoToken || "").trim();
    if (token) {
      return this._undoLastReview(token, now);
    }
    if (!Array.isArray(cardIds) || cardIds.length === 0) {
      throw httpError(400, "Provide 'undoBuryToken' or 'cardIds' to unbury cards.");
    }
    const unburiedIds = [];
    for (const cid of cardIds) {
      const c = this.state.cards[cid];
      if (c) {
        c.buriedUntil = null;
        c.updatedAt = now.toISOString();
        unburiedIds.push(cid);
      }
    }
    this._saveStateSync();
    return { ok: true, unburiedIds };
  }

  // =========================================================================
  // Mistakes Book (100% compatible with ai-study-mcp.mjs) & CourseId Resolution
  // =========================================================================

  _resolveCourseMatch(courseName, { cardId = null, existingCourseId = null } = {}) {
    const courses = this.state.courses || [];
    const byId = new Map(courses.map((c) => [c.id, c]));
    const rawName = String(courseName || "").trim();
    const key = normalizeCourseNameKey(rawName);
    const linkedCard = cardId ? this.state.cards[cardId] : null;
    const cardCourse = linkedCard?.courseId && byId.has(linkedCard.courseId) ? byId.get(linkedCard.courseId) : null;

    if (existingCourseId && byId.has(existingCourseId)) {
      const c = byId.get(existingCourseId);
      return {
        courseId: c.id,
        courseName: c.name,
        needsCourseConfirmation: false,
        courseConfirmationReason: null,
        courseCandidates: [],
        legacyCourseName: rawName && rawName !== c.name ? rawName : undefined,
      };
    }

    const exactMatches = key ? courses.filter((c) => normalizeCourseNameKey(c.name) === key) : [];
    // Cross-course conflict check: legacy name matches a DIFFERENT course than linked card's courseId
    if (cardCourse && exactMatches.length === 1 && exactMatches[0].id !== cardCourse.id) {
      return {
        courseId: null,
        courseName: rawName || cardCourse.name,
        needsCourseConfirmation: true,
        courseConfirmationReason: "cross_course_conflict",
        courseCandidates: [
          { id: cardCourse.id, name: cardCourse.name },
          { id: exactMatches[0].id, name: exactMatches[0].name },
        ],
        legacyCourseName: rawName || undefined,
      };
    }
    if (exactMatches.length === 1) {
      return {
        courseId: exactMatches[0].id,
        courseName: exactMatches[0].name,
        needsCourseConfirmation: false,
        courseConfirmationReason: null,
        courseCandidates: [],
      };
    }
    if (exactMatches.length > 1) {
      return {
        courseId: null,
        courseName: rawName,
        needsCourseConfirmation: true,
        courseConfirmationReason: "ambiguous_name",
        courseCandidates: exactMatches.map((c) => ({ id: c.id, name: c.name })),
        legacyCourseName: rawName || undefined,
      };
    }

    // Check unique unambiguous substring/alias match ONLY when no ambiguity exists
    if (key) {
      const partialMatches = courses.filter((c) => {
        const cn = normalizeCourseNameKey(c.name);
        return cn && (cn.includes(key) || key.includes(cn));
      });
      if (partialMatches.length === 1) {
        if (cardCourse && partialMatches[0].id !== cardCourse.id) {
          return {
            courseId: null,
            courseName: rawName,
            needsCourseConfirmation: true,
            courseConfirmationReason: "cross_course_conflict",
            courseCandidates: [
              { id: cardCourse.id, name: cardCourse.name },
              { id: partialMatches[0].id, name: partialMatches[0].name },
            ],
            legacyCourseName: rawName,
          };
        }
        return {
          courseId: partialMatches[0].id,
          courseName: partialMatches[0].name,
          needsCourseConfirmation: false,
          courseConfirmationReason: null,
          courseCandidates: [],
          legacyCourseName: rawName !== partialMatches[0].name ? rawName : undefined,
        };
      }
      if (partialMatches.length > 1) {
        return {
          courseId: null,
          courseName: rawName,
          needsCourseConfirmation: true,
          courseConfirmationReason: "ambiguous_name",
          courseCandidates: partialMatches.map((c) => ({ id: c.id, name: c.name })),
          legacyCourseName: rawName,
        };
      }
    }

    // If no name match, fallback to linked card's courseId ONLY when name is empty/generic
    if (cardCourse && (!rawName || rawName === "AI 综合" || rawName === "未分类")) {
      return {
        courseId: cardCourse.id,
        courseName: cardCourse.name,
        needsCourseConfirmation: false,
        courseConfirmationReason: null,
        courseCandidates: [],
      };
    }
    if (cardCourse && rawName) {
      return {
        courseId: null,
        courseName: rawName,
        needsCourseConfirmation: true,
        courseConfirmationReason: "cross_course_conflict",
        courseCandidates: [{ id: cardCourse.id, name: cardCourse.name }],
        legacyCourseName: rawName,
      };
    }

    return {
      courseId: null,
      courseName: rawName || "AI 综合",
      needsCourseConfirmation: Boolean(rawName && rawName !== "AI 综合"),
      courseConfirmationReason: rawName && rawName !== "AI 综合" ? "unmapped_name" : null,
      courseCandidates: courses.map((c) => ({ id: c.id, name: c.name })),
      legacyCourseName: rawName || undefined,
    };
  }

  _enrichMistake(it) {
    const resolved = it.courseId && this.getCourseById(it.courseId)
      ? {
          courseId: it.courseId,
          courseName: this.getCourseById(it.courseId).name,
          needsCourseConfirmation: false,
          courseConfirmationReason: null,
          courseCandidates: [],
          legacyCourseName: it.legacyCourseName,
        }
      : it.needsCourseConfirmation
        ? {
            courseId: it.courseId || null,
            courseName: it.course || it.legacyCourseName || "AI 综合",
            needsCourseConfirmation: true,
            courseConfirmationReason: it.courseConfirmationReason || "unmapped_name",
            courseCandidates: Array.isArray(it.courseCandidates) && it.courseCandidates.length
              ? it.courseCandidates
              : this._resolveCourseMatch(it.legacyCourseName || it.course, { cardId: it.cardId }).courseCandidates,
            legacyCourseName: it.legacyCourseName || it.course || undefined,
          }
        : this._resolveCourseMatch(it.course, { cardId: it.cardId, existingCourseId: it.courseId || null });

    const attempts = Array.isArray(it.attempts) ? it.attempts : [];
    const independentPassCount = attempts.filter((a) => Boolean(a?.passed && !a?.hintUsed)).length;
    const hintedPassCount = attempts.filter((a) => Boolean(a?.passed && a?.hintUsed)).length;
    const errorTags = Array.isArray(it.errorTags) ? it.errorTags : [];

    return {
      ...it,
      courseId: resolved.courseId,
      course: resolved.courseName || it.course || "AI 综合",
      courseName: resolved.courseName || it.course || "AI 综合",
      needsCourseConfirmation: Boolean(resolved.needsCourseConfirmation),
      courseConfirmationReason: resolved.courseConfirmationReason || null,
      courseCandidates: resolved.courseCandidates || [],
      legacyCourseName: resolved.legacyCourseName ?? it.legacyCourseName ?? undefined,
      firstErrorLine: it.firstErrorLine || "",
      whyWrong: it.whyWrong || "",
      correctBasis: it.correctBasis || "",
      errorTags,
      attempts,
      independentPassCount,
      hintedPassCount,
      masterySummary: {
        independent: independentPassCount,
        hinted: hintedPassCount,
        totalAttempts: attempts.length,
      },
    };
  }

  loadMistakes() {
    if (!this._pending) return readMistakes(this.mistakesJsonPath);
    return this._mistakes ??= readMistakes(this.mistakesJsonPath);
  }

  _saveMistakesSync(items) {
    this._mistakes = items;
    this._mistakesDirty = true;
  }

  listMistakes({ courseId, course, maxMastery, q, needsConfirmation } = {}) {
    const rawItems = this.loadMistakes();
    const items = rawItems.map((it) => this._enrichMistake(it));
    const maxM = maxMastery !== undefined && maxMastery !== "" ? Number(maxMastery) : 5;
    const courseIdFilter = courseId ? String(courseId).trim() : "";
    const courseFilter = course ? String(course).trim().toLowerCase() : "";
    const qLower = q ? String(q).trim().toLowerCase() : "";
    const onlyPending = needsConfirmation === true || needsConfirmation === "1" || needsConfirmation === "true";

    const byCourse = Object.create(null);
    const byCourseId = Object.create(null);
    let highRiskCount = 0;
    let pendingConfirmationCount = 0;
    for (const it of items) {
      byCourse[it.courseName] = (byCourse[it.courseName] || 0) + 1;
      if (it.courseId) byCourseId[it.courseId] = (byCourseId[it.courseId] || 0) + 1;
      if (Number(it.mastery) <= 2) highRiskCount++;
      if (it.needsCourseConfirmation) pendingConfirmationCount++;
    }

    const filtered = items.filter((it) => {
      if (Number.isFinite(maxM) && Number(it.mastery) > maxM) return false;
      if (onlyPending && !it.needsCourseConfirmation) return false;
      if (courseIdFilter) {
        if (it.courseId !== courseIdFilter) return false;
      } else if (courseFilter) {
        const matchedCourse = this.getCourseById(course);
        if (matchedCourse) {
          if (it.courseId !== matchedCourse.id) return false;
        } else if (!String(it.courseName || it.course || "").toLowerCase().includes(courseFilter)) {
          return false;
        }
      }
      if (qLower) {
        const hay = `${it.courseName} ${it.legacyCourseName || ""} ${it.topic} ${it.question} ${it.myError || ""} ${it.correctKey} ${(it.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    return {
      total: items.length,
      matched: filtered.length,
      stats: { total: items.length, highRiskCount, byCourse, byCourseId, pendingConfirmationCount },
      items: filtered,
      mistakes: filtered,
    };
  }

  async addMistake(...args) {
    return this._write(() => this._addMistake(...args));
  }

  _addMistake(payload = {}) {
    const rawCourseId = payload.courseId ? String(payload.courseId).trim() : "";
    const rawCourse = String(payload.course || "").trim();
    const cardId = payload.cardId ? String(payload.cardId).trim() : null;
    const topic = String(payload.topic || "").trim() || "核心考点";
    const question = String(payload.question || "").trim();
    const correctKey = String(payload.correctKey || "").trim();
    if (!question || !correctKey) {
      throw new Error("Mistake requires non-empty 'question' and 'correctKey'.");
    }

    const resolved = this._resolveCourseMatch(rawCourse, {
      cardId,
      existingCourseId: rawCourseId || null,
    });
    const nowIso = new Date().toISOString();
    const entry = {
      id: randomUUID().slice(0, 8),
      courseId: resolved.courseId || null,
      course: resolved.courseName || rawCourse || "AI 综合",
      topic,
      question,
      myError: payload.myError ? String(payload.myError).trim() : "",
      correctKey,
      mastery: clamp(Math.round(Number(payload.mastery) || 1), 1, 5),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    if (resolved.needsCourseConfirmation) {
      entry.needsCourseConfirmation = true;
      entry.courseConfirmationReason = resolved.courseConfirmationReason;
      if (resolved.legacyCourseName) entry.legacyCourseName = resolved.legacyCourseName;
    }
    if (Array.isArray(payload.tags) && payload.tags.length > 0) {
      entry.tags = payload.tags.map((t) => String(t).trim()).filter(Boolean);
    }
    if (payload.firstErrorLine) entry.firstErrorLine = String(payload.firstErrorLine).trim().slice(0, 500);
    if (payload.whyWrong) entry.whyWrong = String(payload.whyWrong).trim().slice(0, 1000);
    if (payload.correctBasis) entry.correctBasis = String(payload.correctBasis).trim().slice(0, 1000);
    const errTagList = [];
    if (Array.isArray(payload.errorTags)) errTagList.push(...payload.errorTags);
    if (payload.errorTag) errTagList.push(payload.errorTag);
    if (payload.errorCategory) errTagList.push(payload.errorCategory);
    const cleanedErrTags = Array.from(new Set(errTagList.map((t) => String(t || "").trim()).filter(Boolean)));
    if (cleanedErrTags.length > 0) entry.errorTags = cleanedErrTags;
    if (payload.source) entry.source = String(payload.source).trim();
    if (cardId) entry.cardId = cardId;
    if (payload.examAttemptId) entry.examAttemptId = String(payload.examAttemptId).trim();
    if (payload.questionId) entry.questionId = String(payload.questionId).trim();
    if (payload.firstErrorLine || payload.whyWrong || payload.myError) {
      entry.attempts = [
        {
          id: `att_${randomUUID().slice(0, 8)}`,
          timestamp: nowIso,
          firstErrorLine: entry.firstErrorLine || "",
          whyWrong: entry.whyWrong || entry.myError || "",
          correctBasis: entry.correctBasis || "",
          errorTag: cleanedErrTags[0] || "",
          errorCategory: cleanedErrTags[0] || "",
          hintUsed: false,
          passed: false,
          independentPass: false,
          userAnswer: String(payload.userAnswer || "").trim().slice(0, 2000),
          variantOf: payload.variantOf || null,
        },
      ];
    }

    const items = this.loadMistakes();
    items.push(entry);
    this._saveMistakesSync(items);
    const total = items.length;
    if (entry.cardId && this.state.cards[entry.cardId]) {
      this.state.cards[entry.cardId].mistakeId = entry.id;
      this.state.cards[entry.cardId].updatedAt = nowIso;
      this._saveStateSync();
    }

    const enriched = this._enrichMistake(entry);
    return { entry: enriched, mistake: enriched, total };
  }

  async updateMistake(...args) {
    return this._write(() => this._updateMistake(...args));
  }

  _updateMistake(id, patch = {}) {
    const items = this.loadMistakes();
    const found = items.find((it) => it.id === id);
    if (!found) throw new Error(`Mistake ID '${id}' not found.`);

    const prevCardId = found.cardId || null;
    if (patch.courseId !== undefined) {
      const cid = patch.courseId ? String(patch.courseId).trim() : null;
      if (cid) {
        const courseObj = this.getCourseById(cid);
        if (!courseObj) throw httpError(400, `Course ID '${cid}' not found.`);
        if (!found.legacyCourseName && found.course && found.course !== courseObj.name) {
          found.legacyCourseName = found.course;
        }
        found.courseId = courseObj.id;
        found.course = courseObj.name;
        found.needsCourseConfirmation = false;
        delete found.courseConfirmationReason;
      } else {
        found.courseId = null;
      }
    } else if (patch.course !== undefined) {
      const nextCourse = String(patch.course).trim();
      if (nextCourse) {
        const resolved = this._resolveCourseMatch(nextCourse, { cardId: patch.cardId ?? found.cardId });
        found.course = resolved.courseName || nextCourse;
        found.courseId = resolved.courseId;
        if (resolved.needsCourseConfirmation) {
          found.needsCourseConfirmation = true;
          found.courseConfirmationReason = resolved.courseConfirmationReason;
          found.legacyCourseName = nextCourse;
        } else {
          found.needsCourseConfirmation = false;
          delete found.courseConfirmationReason;
        }
      }
    }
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
    if (patch.firstErrorLine !== undefined) found.firstErrorLine = String(patch.firstErrorLine || "").trim().slice(0, 500);
    if (patch.whyWrong !== undefined) found.whyWrong = String(patch.whyWrong || "").trim().slice(0, 1000);
    if (patch.correctBasis !== undefined) found.correctBasis = String(patch.correctBasis || "").trim().slice(0, 1000);
    if (Array.isArray(patch.errorTags) || patch.errorTag !== undefined || patch.errorCategory !== undefined) {
      const nextTags = [];
      if (Array.isArray(patch.errorTags)) nextTags.push(...patch.errorTags);
      else if (Array.isArray(found.errorTags)) nextTags.push(...found.errorTags);
      if (patch.errorTag) nextTags.push(patch.errorTag);
      if (patch.errorCategory) nextTags.push(patch.errorCategory);
      found.errorTags = Array.from(new Set(nextTags.map((t) => String(t || "").trim()).filter(Boolean)));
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

    const enriched = this._enrichMistake(found);
    return { entry: enriched, mistake: enriched };
  }

  async confirmMistakeCourse(...args) {
    return this._write(() => this._confirmMistakeCourse(...args));
  }

  _confirmMistakeCourse(id, { courseId } = {}) {
    if (!courseId || !this.getCourseById(String(courseId).trim())) {
      throw httpError(400, "Valid 'courseId' is required to confirm mistake course.");
    }
    return this._updateMistake(id, { courseId: String(courseId).trim() });
  }

  async migrateLegacyCourses(...args) {
    return this._write(() => this._migrateLegacyCourses(...args));
  }

  _migrateLegacyCourses({ dryRun = false } = {}) {
    const items = this.loadMistakes();
    const backup = {
      id: `mig_${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      mistakes: structuredClone(items),
      examHistory: structuredClone(this.state.examHistory),
    };

    const migrated = [];
    const pendingConfirmation = [];
    const unchanged = [];
    const nextItems = structuredClone(items);

    for (const it of nextItems) {
      if (it.courseId && this.getCourseById(it.courseId)) {
        const courseObj = this.getCourseById(it.courseId);
        if (it.course !== courseObj.name) {
          if (!it.legacyCourseName) it.legacyCourseName = it.course;
          it.course = courseObj.name;
          it.updatedAt = backup.createdAt;
        }
        unchanged.push(it.id);
        continue;
      }
      const res = this._resolveCourseMatch(it.legacyCourseName || it.course, { cardId: it.cardId });
      if (res.courseId && !res.needsCourseConfirmation) {
        if (!it.legacyCourseName && it.course && it.course !== res.courseName) {
          it.legacyCourseName = it.course;
        }
        it.courseId = res.courseId;
        it.course = res.courseName;
        it.needsCourseConfirmation = false;
        delete it.courseConfirmationReason;
        it.updatedAt = backup.createdAt;
        migrated.push({ id: it.id, fromCourse: it.legacyCourseName || it.course, courseId: res.courseId, courseName: res.courseName });
      } else {
        it.courseId = null;
        it.needsCourseConfirmation = true;
        it.courseConfirmationReason = res.courseConfirmationReason || "unmapped_name";
        if (!it.legacyCourseName && it.course) it.legacyCourseName = it.course;
        it.updatedAt = backup.createdAt;
        pendingConfirmation.push({
          id: it.id,
          legacyCourseName: it.legacyCourseName || it.course || "",
          reason: it.courseConfirmationReason,
          candidates: res.courseCandidates || [],
        });
      }
    }

    if (!dryRun) {
      this.state.courseMigrationBackups = [...(this.state.courseMigrationBackups || []), backup].slice(-10);
      this._saveMistakesSync(nextItems);
      this._saveStateSync();
    }

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      backupId: dryRun ? null : backup.id,
      migratedCount: migrated.length,
      pendingCount: pendingConfirmation.length,
      unchangedCount: unchanged.length,
      migrated,
      pendingConfirmation,
    };
  }

  getLatestCourseMigrationBackup(backupId = null) {
    const list = this.state.courseMigrationBackups || [];
    if (!list.length) return null;
    if (backupId) return list.find((b) => b.id === backupId) || null;
    return list.at(-1);
  }

  async rollbackCourseMigration(...args) {
    return this._write(() => this._rollbackCourseMigration(...args));
  }

  _rollbackCourseMigration({ backupId = null } = {}) {
    const backup = this.getLatestCourseMigrationBackup(backupId);
    if (!backup) throw httpError(404, "No course migration backup available to rollback.");
    this._saveMistakesSync(structuredClone(backup.mistakes));
    if (Array.isArray(backup.examHistory)) {
      this.state.examHistory = structuredClone(backup.examHistory);
    }
    this._saveStateSync();
    return {
      ok: true,
      rolledBackBackupId: backup.id,
      restoredMistakesCount: backup.mistakes.length,
    };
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

  async recordMistakeAttempt(...args) {
    return this._write(() => this._recordMistakeAttempt(...args));
  }

  _recordMistakeAttempt(id, payload = {}, now = new Date()) {
    const items = this.loadMistakes();
    const found = items.find((it) => it.id === id);
    if (!found) throw httpError(404, `Mistake ID '${id}' not found.`);

    const nowIso = now.toISOString();
    const passed = Boolean(payload.passed);
    const hintUsed = Boolean(payload.hintUsed);
    const independentPass = passed && !hintUsed;
    const tagVal = String(payload.errorTag || payload.errorCategory || "").trim();
    const attempt = {
      id: `att_${randomUUID().slice(0, 8)}`,
      timestamp: nowIso,
      firstErrorLine: String(payload.firstErrorLine || "").trim().slice(0, 500),
      whyWrong: String(payload.whyWrong || payload.myError || "").trim().slice(0, 1000),
      correctBasis: String(payload.correctBasis || "").trim().slice(0, 1000),
      errorTag: tagVal,
      errorCategory: tagVal,
      hintUsed,
      passed,
      independentPass,
      userAnswer: String(payload.userAnswer || "").trim().slice(0, 2000),
      variantOf: payload.variantOf ? String(payload.variantOf).trim() : null,
    };

    if (!Array.isArray(found.attempts)) found.attempts = [];
    found.attempts.push(attempt);
    // Preserve first-ever error line/reason unless empty
    if (!found.firstErrorLine && attempt.firstErrorLine) found.firstErrorLine = attempt.firstErrorLine;
    if (!found.whyWrong && attempt.whyWrong) found.whyWrong = attempt.whyWrong;
    if (!found.correctBasis && attempt.correctBasis) found.correctBasis = attempt.correctBasis;
    if (tagVal) {
      found.errorTags = Array.from(new Set([...(Array.isArray(found.errorTags) ? found.errorTags : []), tagVal]));
    }

    // Mastery adjustment: distinguish independent pass vs hinted pass; never jump to 5 from hinted pass alone
    if (payload.updateMastery !== false) {
      const curM = clamp(Number(found.mastery || 1), 1, 5);
      if (independentPass) {
        const indCount = found.attempts.filter((a) => a.passed && !a.hintUsed).length;
        found.mastery = clamp(Math.max(curM + 1, indCount >= 2 ? 4 : 3), 1, 5);
      } else if (passed && hintUsed) {
        found.mastery = clamp(Math.min(3, Math.max(curM, 2)), 1, 5);
      } else {
        found.mastery = clamp(Math.min(curM, 2), 1, 5);
      }
    }
    found.updatedAt = nowIso;

    this._saveMistakesSync(items);
    const enriched = this._enrichMistake(found);
    const revisitReason = enriched.mastery <= 2
      ? "最近仍有独立错误或尚未稳定独立通过，继续留在高危复盘列表。"
      : (passed && hintUsed)
        ? "本次依赖提示完成，建议隔天闭卷独立重做一次确认真正掌握。"
        : "已独立完成本次复测，可按间隔继续回访巩固。";

    return {
      ok: true,
      attempt,
      entry: enriched,
      mistake: enriched,
      revisitReason,
    };
  }

  generateMistakeVariant(id) {
    const items = this.loadMistakes();
    const found = items.find((it) => it.id === id);
    if (!found) throw httpError(404, `Mistake ID '${id}' not found.`);
    const enriched = this._enrichMistake(found);
    return {
      ok: true,
      mistakeId: enriched.id,
      originalQuestion: enriched.question,
      variant: generateDerivationVariant({
        mistakeId: enriched.id,
        courseId: enriched.courseId,
        course: enriched.courseName,
        topic: enriched.topic,
        question: enriched.question,
        correctKey: enriched.correctKey,
        source: enriched.source,
      }),
    };
  }

  getPracticeTemplates() {
    return {
      ok: true,
      isolatedFromStats: true,
      presetErrorTags: PRESET_ERROR_TAGS,
      templates: SYNTHETIC_DERIVATION_TEMPLATES,
    };
  }

  async convertMistakeToCard(...args) {
    return this._write(() => this._convertMistakeToCard(...args), true);
  }

  _convertMistakeToCard(mistakeId, { deckId = "错题强化牌组", updateExisting = false } = {}) {
    const items = this.loadMistakes();
    const mistake = items.find((it) => it.id === mistakeId);
    if (!mistake) throw new Error(`Mistake ID '${mistakeId}' not found.`);

    const enriched = this._enrichMistake(mistake);
    const courseId = enriched.courseId || inferCourseId([mistake.topic, ...(mistake.tags || [])], mistake.course, this.state.courses);
    const backParts = [mistake.correctKey];
    if (mistake.myError) backParts.push(`\n**避坑 / 我的原错因**：${mistake.myError}`);
    if (mistake.correctBasis) backParts.push(`\n**正确依据**：${mistake.correctBasis}`);
    const back = backParts.join("\n");

    if (mistake.cardId && this.state.cards[mistake.cardId]) {
      const card = this.state.cards[mistake.cardId];
      if (updateExisting) {
        this._updateCard(card.id, {
          back,
          courseId,
          hint: mistake.myError ? `注意避免：${mistake.myError.slice(0, 80)}` : card.hint,
        });
      }
      return { card: this.state.cards[card.id], mistake: enriched, deckId: card.deckId, reused: true };
    }

    const front = `[${enriched.courseName} · ${mistake.topic}]\n${mistake.question}`;
    const tags = Array.from(new Set([enriched.courseName, mistake.topic, "错题强化", ...(mistake.tags || [])])).filter(
      Boolean
    );

    const added = this._addCards({
      deckId,
      deckName: deckId,
      course: enriched.courseName,
      courseId,
      cardType: "basic",
      front,
      back,
      hint: mistake.myError ? `注意避免：${mistake.myError.slice(0, 80)}` : "",
      tags,
      sourceRef: `mistakes.json#${mistake.id}`,
      mistakeId: mistake.id,
    });

    const card = added.card;
    const updatedMistake = this._updateMistake(mistake.id, { cardId: card.id });

    return {
      card,
      mistake: updatedMistake.entry,
      deckId: added.deckId,
      reused: false,
    };
  }

  // =========================================================================
  // Mock Exam Generator, Versioned Draft Persistence & Idempotent Grader
  // =========================================================================

  _projectExamAttempt(attempt, now = new Date()) {
    if (!attempt) return null;
    const nowMs = now.getTime();
    const deadlineMs = Number(attempt.deadlineMs || Date.parse(attempt.deadlineAt || 0));
    const expired = Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
    const remainingMs = attempt.phase === "running" && Number.isFinite(deadlineMs)
      ? Math.max(0, deadlineMs - nowMs)
      : 0;
    const isClosedBook = attempt.phase === "running";

    const questions = (attempt.questions || []).map((q) => {
      if (isClosedBook) {
        return {
          questionId: q.questionId,
          cardId: q.cardId,
          mistakeId: q.mistakeId,
          courseId: q.courseId,
          course: q.course,
          topic: q.topic,
          cardType: q.cardType,
          front: maskClozeForClosedBook(q.front),
          tags: Array.isArray(q.tags) ? [...q.tags] : [],
          fromMistake: Boolean(q.fromMistake),
          sourceRef: q.sourceRef || "",
        };
      }
      return {
        questionId: q.questionId,
        cardId: q.cardId,
        mistakeId: q.mistakeId,
        courseId: q.courseId,
        course: q.course,
        topic: q.topic,
        cardType: q.cardType,
        front: q.front,
        back: q.back,
        hint: q.hint || "",
        steps: Array.isArray(q.steps) ? [...q.steps] : [],
        tags: Array.isArray(q.tags) ? [...q.tags] : [],
        fromMistake: Boolean(q.fromMistake),
        sourceRef: q.sourceRef || "",
      };
    });

    const answersOut = Object.create(null);
    for (const q of attempt.questions || []) {
      const a = attempt.answers?.[q.questionId] || {};
      answersOut[q.questionId] = {
        userAnswer: String(a.userAnswer || ""),
        flagged: Boolean(a.flagged),
        score: isClosedBook ? null : (a.score === 0 || a.score === 0.5 || a.score === 1 ? a.score : null),
        myError: String(a.myError || ""),
        errorReason: String(a.errorReason || ""),
      };
    }

    return {
      attemptId: attempt.attemptId,
      id: attempt.attemptId,
      title: attempt.title,
      mode: attempt.mode,
      timeLimitMin: attempt.timeLimitMin,
      courseIds: Array.isArray(attempt.courseIds) ? [...attempt.courseIds] : [],
      deckIds: Array.isArray(attempt.deckIds) ? [...attempt.deckIds] : [],
      includeMistakes: Boolean(attempt.includeMistakes),
      totalQuestions: questions.length,
      questions,
      createdAt: attempt.createdAt,
      startedAt: attempt.startedAt,
      deadlineAt: attempt.deadlineAt,
      deadlineMs,
      remainingMs,
      remainingSec: Math.ceil(remainingMs / 1000),
      expired: Boolean(attempt.expired || expired),
      phase: attempt.phase,
      draftVersion: Number(attempt.draftVersion || 1),
      currentIndex: clamp(Math.floor(Number(attempt.currentIndex || 0)), 0, Math.max(0, questions.length - 1)),
      elapsedMs: Math.max(0, Math.round(Number(attempt.elapsedMs || 0))),
      durationSec: Math.max(0, Math.round(Number(attempt.durationSec || Math.floor((attempt.elapsedMs || 0) / 1000)))),
      answers: answersOut,
      writebackOptions: {
        exportWrongToMistakes: attempt.writebackOptions?.exportWrongToMistakes !== false,
        updateFsrs: attempt.writebackOptions?.updateFsrs !== false,
      },
      savedAt: attempt.savedAt || attempt.startedAt,
      submittedAt: attempt.submittedAt || null,
      abandonedAt: attempt.abandonedAt || null,
    };
  }

  _getActiveExamSummary(now = new Date()) {
    const id = this.state.activeExamAttemptId;
    const attempt = id ? this.state.examAttempts?.[id] : null;
    if (!attempt || !["running", "grading"].includes(attempt.phase)) return null;
    const nowMs = now.getTime();
    const deadlineMs = Number(attempt.deadlineMs || Date.parse(attempt.deadlineAt || 0));
    const expired = Number.isFinite(deadlineMs) && nowMs >= deadlineMs;
    const phase = attempt.phase === "running" && expired ? "grading" : attempt.phase;
    const remainingMs = phase === "running" && Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowMs) : 0;
    const answeredCount = (attempt.questions || []).filter(
      (q) => String(attempt.answers?.[q.questionId]?.userAnswer || "").trim().length > 0
    ).length;
    return {
      attemptId: attempt.attemptId,
      title: attempt.title,
      phase,
      currentIndex: clamp(Math.floor(Number(attempt.currentIndex || 0)), 0, Math.max(0, (attempt.questions?.length || 1) - 1)),
      totalQuestions: attempt.questions?.length || 0,
      answeredCount,
      remainingSec: Math.ceil(remainingMs / 1000),
      deadlineAt: attempt.deadlineAt,
      expired,
      draftVersion: Number(attempt.draftVersion || 1),
      savedAt: attempt.savedAt || attempt.startedAt,
    };
  }

  _enforceAttemptDeadline(attempt, now = new Date()) {
    if (!attempt || attempt.phase !== "running") return false;
    const nowMs = now.getTime();
    const deadlineMs = Number(attempt.deadlineMs || Date.parse(attempt.deadlineAt || 0));
    if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
      attempt.phase = "grading";
      attempt.expired = true;
      attempt.elapsedMs = Math.max(
        Number(attempt.elapsedMs || 0),
        Math.min(attempt.timeLimitMin * 60_000, Math.max(0, deadlineMs - Date.parse(attempt.startedAt)))
      );
      attempt.durationSec = Math.min(attempt.timeLimitMin * 60, Math.max(1, Math.round(attempt.elapsedMs / 1000)));
      attempt.savedAt = now.toISOString();
      return true;
    }
    return false;
  }

  _generateExam(
    {
      courseIds = [],
      deckIds = [],
      tags = [],
      includeMistakes = true,
      count = 10,
      timeLimitMin = 20,
      mode = "mixed",
      title = "",
    } = {},
    now = new Date()
  ) {
    const targetCount = clamp(Math.round(Number(count) || 10), 1, 60);
    const limitMin = clamp(Math.round(Number(timeLimitMin) || 20), 5, 180);
    const courseSet = new Set((Array.isArray(courseIds) ? courseIds : []).filter(Boolean));
    const deckSet = new Set((Array.isArray(deckIds) ? deckIds : []).filter(Boolean));
    const tagSet = new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase()).filter(Boolean));

    let pool = Object.values(this.state.cards).filter((c) => !c.suspended);
    if (!includeMistakes && deckSet.size === 0) {
      pool = pool.filter((c) => c.deckId !== "错题强化牌组");
    }
    if (courseSet.size > 0) pool = pool.filter((c) => courseSet.has(c.courseId));
    if (deckSet.size > 0) pool = pool.filter((c) => deckSet.has(c.deckId));
    if (tagSet.size > 0) {
      pool = pool.filter((c) => (c.tags || []).some((t) => tagSet.has(String(t).toLowerCase())));
    }

    let preferred = pool;
    if (mode === "cloze") {
      preferred = pool.filter((c) => c.cardType === "cloze");
    } else if (mode === "formula") {
      preferred = pool.filter((c) => /\$|\\frac|\\sum|\\max|\\arg|\\partial/.test(`${c.front} ${c.back}`));
    }
    const eligible = new Set(pool.map((c) => c.id));
    const preferredSet = new Set(preferred);
    const remainder = pool.filter((c) => !preferredSet.has(c));

    const shuffle = (arr) => {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    };

    const attemptId = `exam_${randomUUID().slice(0, 10)}`;
    const nextQId = (idx) => `${attemptId}_q${idx + 1}_${randomUUID().slice(0, 6)}`;
    const items = [];
    const usedCardIds = new Set();

    if (includeMistakes) {
      const mistakes = this.loadMistakes().filter((m) => Number(m.mastery) <= 3);
      const filteredMistakes = mistakes.filter((m) => {
        if (m.cardId && this.state.cards[m.cardId]) return eligible.has(m.cardId);
        if (deckSet.size || tagSet.size) return false;
        if (courseSet.size === 0) return true;
        const enriched = this._enrichMistake(m);
        if (enriched.courseId) return courseSet.has(enriched.courseId);
        return false;
      });
      for (const m of shuffle(filteredMistakes).slice(0, Math.max(1, Math.floor(targetCount * 0.3)))) {
        const enriched = this._enrichMistake(m);
        if (m.cardId && this.state.cards[m.cardId]) {
          const c = this.state.cards[m.cardId];
          if (!usedCardIds.has(c.id)) {
            usedCardIds.add(c.id);
            const courseObj = this.getCourseById(c.courseId);
            items.push({
              questionId: nextQId(items.length),
              cardId: c.id,
              mistakeId: m.id,
              courseId: c.courseId,
              course: courseObj?.name || enriched.courseName || m.course,
              topic: m.topic,
              cardType: c.cardType,
              front: c.front,
              back: c.back,
              hint: c.hint || "",
              steps: Array.isArray(c.steps) ? [...c.steps] : [],
              tags: Array.isArray(c.tags) ? [...c.tags] : [],
              sourceRef: c.sourceRef || "",
              fromMistake: true,
            });
          }
        } else {
          items.push({
            questionId: nextQId(items.length),
            cardId: null,
            mistakeId: m.id,
            courseId: enriched.courseId || null,
            course: enriched.courseName || m.course,
            topic: m.topic,
            cardType: "basic",
            front: `[错题重测 · ${m.topic}] ${m.question}`,
            back: m.correctKey,
            hint: m.myError ? `易错提示：${m.myError}` : "",
            steps: [],
            tags: m.tags || [m.topic],
            sourceRef: `mistakes.json#${m.id}`,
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
        questionId: nextQId(items.length),
        cardId: c.id,
        mistakeId: c.mistakeId || null,
        courseId: c.courseId,
        course: courseObj?.name || this.state.decks[c.deckId]?.course || "AI 综合",
        topic: (c.tags || [])[0] || "核心考点",
        cardType: c.cardType || "basic",
        front: c.front,
        back: c.back,
        hint: c.hint || "",
        steps: Array.isArray(c.steps) ? [...c.steps] : [],
        tags: Array.isArray(c.tags) ? [...c.tags] : [],
        sourceRef: c.sourceRef || "",
        fromMistake: Boolean(c.mistakeId),
      });
    }

    const courseNames =
      courseSet.size > 0
        ? [...courseSet].map((id) => this.getCourseById(id)?.name || id).join(" / ")
        : "AI 综合期末";

    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const deadlineMs = nowMs + limitMin * 60_000;
    const deadlineAt = new Date(deadlineMs).toISOString();
    const answers = Object.create(null);
    for (const q of items) {
      answers[q.questionId] = { userAnswer: "", flagged: false, score: null, myError: "", errorReason: "" };
    }

    const attempt = {
      attemptId,
      title: String(title || "").trim() || `${courseNames} ${limitMin} 分钟模拟测试`,
      mode,
      timeLimitMin: limitMin,
      courseIds: [...courseSet],
      deckIds: [...deckSet],
      includeMistakes: Boolean(includeMistakes),
      questions: items,
      createdAt: nowIso,
      startedAt: nowIso,
      deadlineAt,
      deadlineMs,
      expired: false,
      phase: "running",
      draftVersion: 1,
      currentIndex: 0,
      elapsedMs: 0,
      durationSec: 0,
      answers,
      writebackOptions: { exportWrongToMistakes: true, updateFsrs: true },
      savedAt: nowIso,
      submittedAt: null,
      abandonedAt: null,
    };

    if (items.length > 0) {
      this.state.examAttempts[attemptId] = attempt;
      this.state.activeExamAttemptId = attemptId;
      const keys = Object.keys(this.state.examAttempts);
      if (keys.length > MAX_EXAM_ATTEMPTS) {
        keys
          .filter((k) => k !== attemptId)
          .sort((a, b) => String(this.state.examAttempts[a]?.savedAt || "").localeCompare(String(this.state.examAttempts[b]?.savedAt || "")))
          .slice(0, keys.length - MAX_EXAM_ATTEMPTS)
          .forEach((k) => delete this.state.examAttempts[k]);
      }
      this._saveStateSync();
    }

    return this._projectExamAttempt(attempt, now);
  }

  generateExam(options = {}, now = new Date()) {
    if (this._pending) return this._generateExam(options, now);
    return this._write(() => this._generateExam(options, now));
  }

  getActiveExamDraft({ attemptId = null } = {}, now = new Date()) {
    const id = attemptId || this.state.activeExamAttemptId;
    if (!id || !this.state.examAttempts?.[id]) {
      return { hasDraft: false, draft: null, serverNow: now.toISOString() };
    }
    let attempt = this.state.examAttempts[id];
    if (!["running", "grading"].includes(attempt.phase) && !attemptId) {
      return { hasDraft: false, draft: null, serverNow: now.toISOString() };
    }
    if (attempt.phase === "running" && now.getTime() >= Number(attempt.deadlineMs || Date.parse(attempt.deadlineAt || 0))) {
      this._write(() => {
        const latest = this.state.examAttempts?.[id];
        if (latest && this._enforceAttemptDeadline(latest, now)) {
          latest.draftVersion = Number(latest.draftVersion || 1) + 1;
          this._saveStateSync();
        }
      });
      attempt = this.state.examAttempts[id];
    }
    return {
      hasDraft: ["running", "grading"].includes(attempt.phase),
      draft: this._projectExamAttempt(attempt, now),
      serverNow: now.toISOString(),
    };
  }

  async saveExamDraft(...args) {
    return this._write(() => this._saveExamDraft(...args));
  }

  _saveExamDraft(payload = {}, now = new Date()) {
    const attemptId = String(payload?.attemptId || this.state.activeExamAttemptId || "").trim();
    if (!attemptId || !this.state.examAttempts?.[attemptId]) {
      throw httpError(404, "未找到对应的模拟考草稿。");
    }
    const attempt = this.state.examAttempts[attemptId];
    const nowIso = now.toISOString();

    if (attempt.phase === "submitted") {
      throw httpError(409, "该场模拟考已提交，不能再修改草稿。", {
        code: "DRAFT_ALREADY_SUBMITTED",
        serverVersion: attempt.draftVersion,
        latestDraft: this._projectExamAttempt(attempt, now),
        serverNow: nowIso,
      });
    }
    if (attempt.phase === "abandoned") {
      throw httpError(409, "该场模拟考草稿已放弃。", {
        code: "DRAFT_ABANDONED",
        serverVersion: attempt.draftVersion,
        latestDraft: this._projectExamAttempt(attempt, now),
        serverNow: nowIso,
      });
    }

    const clientVersion = Number(payload.draftVersion);
    if (!Number.isInteger(clientVersion) || clientVersion !== Number(attempt.draftVersion || 1)) {
      this._enforceAttemptDeadline(attempt, now);
      throw httpError(409, "草稿版本冲突：其他标签页已保存更新内容，旧内容未被覆写。", {
        code: "DRAFT_VERSION_CONFLICT",
        serverVersion: Number(attempt.draftVersion || 1),
        clientVersion: Number.isFinite(clientVersion) ? clientVersion : null,
        latestDraft: this._projectExamAttempt(attempt, now),
        serverNow: nowIso,
      });
    }

    const deadlineTransitioned = this._enforceAttemptDeadline(attempt, now);
    const validQIds = new Set((attempt.questions || []).map((q) => q.questionId));

    if (payload.title !== undefined && String(payload.title).trim()) {
      attempt.title = String(payload.title).trim().slice(0, 160);
    }
    if (payload.currentIndex !== undefined) {
      const idx = Math.floor(Number(payload.currentIndex));
      if (Number.isFinite(idx)) {
        attempt.currentIndex = clamp(idx, 0, Math.max(0, attempt.questions.length - 1));
      }
    }
    if (payload.elapsedMs !== undefined) {
      const ems = Math.round(Number(payload.elapsedMs));
      if (Number.isFinite(ems) && ems >= 0) {
        attempt.elapsedMs = Math.min(attempt.timeLimitMin * 60_000, Math.max(attempt.elapsedMs || 0, ems));
        attempt.durationSec = Math.round(attempt.elapsedMs / 1000);
      }
    } else if (payload.durationSec !== undefined) {
      const dsec = Math.round(Number(payload.durationSec));
      if (Number.isFinite(dsec) && dsec >= 0) {
        attempt.durationSec = Math.min(attempt.timeLimitMin * 60, Math.max(attempt.durationSec || 0, dsec));
        attempt.elapsedMs = Math.max(attempt.elapsedMs || 0, attempt.durationSec * 1000);
      }
    }

    if (payload.phase === "grading" && attempt.phase === "running") {
      attempt.phase = "grading";
      const realElapsed = Math.min(attempt.timeLimitMin * 60_000, Math.max(0, now.getTime() - Date.parse(attempt.startedAt)));
      attempt.elapsedMs = Math.max(attempt.elapsedMs || 0, realElapsed);
      attempt.durationSec = Math.min(attempt.timeLimitMin * 60, Math.max(1, Math.round(attempt.elapsedMs / 1000)));
    }

    if (payload.answers && typeof payload.answers === "object" && !Array.isArray(payload.answers)) {
      for (const [qid, rawAns] of Object.entries(payload.answers)) {
        if (!validQIds.has(qid) || !rawAns || typeof rawAns !== "object") continue;
        const cur = attempt.answers[qid] || { userAnswer: "", flagged: false, score: null, myError: "", errorReason: "" };
        if (rawAns.userAnswer !== undefined) cur.userAnswer = String(rawAns.userAnswer ?? "").slice(0, 20000);
        if (rawAns.flagged !== undefined) cur.flagged = Boolean(rawAns.flagged);
        if (attempt.phase === "grading") {
          if (rawAns.score !== undefined) {
            if (rawAns.score === null || rawAns.score === "") cur.score = null;
            else if ([0, 0.5, 1].includes(Number(rawAns.score))) cur.score = Number(rawAns.score);
          }
          if (rawAns.myError !== undefined) cur.myError = String(rawAns.myError ?? "").slice(0, 2000);
          if (rawAns.errorReason !== undefined) cur.errorReason = String(rawAns.errorReason ?? "").slice(0, 200);
        }
        attempt.answers[qid] = cur;
      }
    }

    if (payload.selfScores && typeof payload.selfScores === "object" && attempt.phase === "grading") {
      for (const [qid, sc] of Object.entries(payload.selfScores)) {
        if (!validQIds.has(qid)) continue;
        if (sc === null || sc === "") attempt.answers[qid].score = null;
        else if ([0, 0.5, 1].includes(Number(sc))) attempt.answers[qid].score = Number(sc);
      }
    }
    if (payload.errorReasons && typeof payload.errorReasons === "object" && attempt.phase === "grading") {
      for (const [qid, reason] of Object.entries(payload.errorReasons)) {
        if (!validQIds.has(qid)) continue;
        attempt.answers[qid].errorReason = String(reason ?? "").slice(0, 200);
      }
    }
    if (payload.flags && typeof payload.flags === "object") {
      for (const [qid, flag] of Object.entries(payload.flags)) {
        if (!validQIds.has(qid)) continue;
        attempt.answers[qid].flagged = Boolean(flag);
      }
    }

    if (payload.writebackOptions && typeof payload.writebackOptions === "object") {
      attempt.writebackOptions = {
        exportWrongToMistakes: payload.writebackOptions.exportWrongToMistakes !== undefined
          ? Boolean(payload.writebackOptions.exportWrongToMistakes)
          : attempt.writebackOptions?.exportWrongToMistakes !== false,
        updateFsrs: payload.writebackOptions.updateFsrs !== undefined
          ? Boolean(payload.writebackOptions.updateFsrs)
          : attempt.writebackOptions?.updateFsrs !== false,
      };
    }

    attempt.draftVersion = Number(attempt.draftVersion || 1) + 1;
    attempt.savedAt = nowIso;
    this._saveStateSync();

    const projected = this._projectExamAttempt(attempt, now);
    return {
      ok: true,
      draft: projected,
      draftVersion: projected.draftVersion,
      deadlineTransitioned,
      savedAt: nowIso,
      serverNow: nowIso,
    };
  }

  exportExamDraft({ attemptId = null } = {}, now = new Date()) {
    const { draft } = this.getActiveExamDraft({ attemptId }, now);
    if (!draft) throw httpError(404, "当前没有可导出的模拟考草稿。");
    return {
      filename: `${sanitizeSlug(draft.title || draft.attemptId)}-draft.json`,
      contentType: "application/json; charset=utf-8",
      body: `${JSON.stringify({ schemaVersion: 1, exportedAt: now.toISOString(), draft }, null, 2)}\n`,
    };
  }

  async abandonExamDraft(...args) {
    return this._write(() => this._abandonExamDraft(...args));
  }

  _abandonExamDraft({ attemptId = null, draftVersion } = {}, now = new Date()) {
    const id = String(attemptId || this.state.activeExamAttemptId || "").trim();
    if (!id || !this.state.examAttempts?.[id]) {
      return { ok: true, abandonedAttemptId: null, serverNow: now.toISOString() };
    }
    const attempt = this.state.examAttempts[id];
    if (attempt.phase === "submitted") {
      throw httpError(409, "已提交的试卷不可放弃。");
    }
    if (draftVersion !== undefined && draftVersion !== attempt.draftVersion) {
      throw httpError(409, "草稿版本冲突，未放弃其他窗口更新的答卷。", {
        code: "DRAFT_VERSION_CONFLICT", serverVersion: attempt.draftVersion, clientVersion: draftVersion,
      });
    }
    attempt.phase = "abandoned";
    attempt.abandonedAt = now.toISOString();
    attempt.savedAt = attempt.abandonedAt;
    attempt.draftVersion = Number(attempt.draftVersion || 1) + 1;
    if (this.state.activeExamAttemptId === id) {
      this.state.activeExamAttemptId = null;
    }
    this._saveStateSync();
    return { ok: true, abandonedAttemptId: id, serverNow: now.toISOString() };
  }

  async submitExam(...args) {
    return this._write(() => this._submitExam(...args));
  }

  _submitExam(
    {
      attemptId = null,
      draftVersion,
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
      throw httpError(400, "Exam submission requires a non-empty 'answers' array.");
    }
    if (answers.length > 60) {
      throw httpError(400, "Invalid exam answers or scores.");
    }
    for (const a of answers) {
      if (!a || typeof a !== "object") throw httpError(400, "Invalid exam answers or scores.");
      const sc = a.score === undefined ? 0 : Number(a.score);
      if (![0, 0.5, 1].includes(sc)) throw httpError(400, "Invalid exam answers or scores.");
    }

    const reqAttemptId = attemptId ? String(attemptId).trim() : null;
    const attempt = reqAttemptId ? this.state.examAttempts?.[reqAttemptId] || null : null;

    // Validate questionIds against attempt when attempt exists
    const attemptQuestionMap = new Map();
    if (attempt) {
      if (attempt.phase === "abandoned") {
        throw httpError(409, "该场模拟考草稿已放弃，不能提交。", {
          code: "DRAFT_ABANDONED",
          attemptId: reqAttemptId,
        });
      }
      for (const q of attempt.questions || []) {
        attemptQuestionMap.set(q.questionId, q);
      }
      const seenQIds = new Set();
      for (const a of answers) {
        const qid = String(a.questionId || "").trim();
        if (!qid || !attemptQuestionMap.has(qid)) {
          throw httpError(400, `Submitted questionId '${qid || ""}' does not belong to attempt '${reqAttemptId}'.`, {
            code: "INVALID_QUESTION_ID",
            attemptId: reqAttemptId,
          });
        }
        if (seenQIds.has(qid)) {
          throw httpError(400, `Duplicate questionId '${qid}' in exam submission.`, {
            code: "DUPLICATE_QUESTION_ID",
            attemptId: reqAttemptId,
          });
        }
        seenQIds.add(qid);
      }
      if (seenQIds.size !== attemptQuestionMap.size) {
        const missing = [...attemptQuestionMap.keys()].filter((qid) => !seenQIds.has(qid));
        throw httpError(400, `Missing required exam questions: ${missing.join(", ")}`, {
          code: "MISSING_QUESTIONS",
          attemptId: reqAttemptId,
          missingQuestionIds: missing,
        });
      }
    } else if (reqAttemptId) {
      // Even without an in-state attempt (e.g. direct API test with custom attemptId), forbid duplicate questionIds if supplied
      const seenQIds = new Set();
      for (const a of answers) {
        if (a.questionId !== undefined && a.questionId !== null && String(a.questionId).trim()) {
          const qid = String(a.questionId).trim();
          if (seenQIds.has(qid)) {
            throw httpError(400, `Duplicate questionId '${qid}' in exam submission.`, {
              code: "DUPLICATE_QUESTION_ID",
              attemptId: reqAttemptId,
            });
          }
          seenQIds.add(qid);
        }
      }
    }

    // Build canonical normalized submission representation for locked idempotency check
    const normalizedAnswers = answers.map((a, idx) => {
      const qid = a.questionId ? String(a.questionId).trim() : (attempt ? attempt.questions[idx]?.questionId : `idx_${idx}`);
      const qMeta = attemptQuestionMap.get(qid) || null;
      return {
        questionId: qid,
        cardId: a.cardId ?? qMeta?.cardId ?? null,
        mistakeId: a.mistakeId ?? qMeta?.mistakeId ?? null,
        score: Number(a.score ?? 0),
        userAnswer: String(a.userAnswer || "").trim(),
        myError: String(a.myError || "").trim(),
        errorReason: String(a.errorReason || "").trim(),
      };
    });
    normalizedAnswers.sort((a, b) => a.questionId.localeCompare(b.questionId));

    const resolvedTitle = String(title || attempt?.title || "AI 期末模拟考").trim();
    const resolvedCourseIds = Array.isArray(courseIds) && courseIds.length > 0
      ? [...courseIds]
      : (Array.isArray(attempt?.courseIds) ? [...attempt.courseIds] : []);
    const canonicalPayload = {
      attemptId: reqAttemptId,
      exportWrongToMistakes: Boolean(exportWrongToMistakes),
      updateFsrs: Boolean(updateFsrs),
      answers: normalizedAnswers,
    };
    const submissionHash = sha256Hex(canonicalJson(canonicalPayload));

    // Locked idempotency check keyed by attemptId
    if (reqAttemptId && this.state.examSubmitReceipts?.[reqAttemptId]) {
      const receipt = this.state.examSubmitReceipts[reqAttemptId];
      if (receipt.submissionHash === submissionHash) {
        return {
          attemptId: reqAttemptId,
          examRecord: structuredClone(receipt.result.examRecord),
          exportedMistakes: receipt.result.exportedMistakes,
          createdMistakes: structuredClone(receipt.result.createdMistakes),
          idempotentReplay: true,
        };
      }
      throw httpError(409, "该场模拟考已使用不同答卷内容提交过，已保留原有成绩并阻止重复记账。", {
        code: "EXAM_SUBMIT_CONFLICT",
        attemptId: reqAttemptId,
        existingSubmission: receipt.normalizedPayload,
        incomingSubmission: canonicalPayload,
        existingResult: receipt.result,
      });
    }

    // A lost acknowledgement must replay the receipt even though submitting raised the version.
    // Legacy clients can submit an untouched generated paper without ever saving a draft.
    if (reqAttemptId && !attempt && draftVersion !== undefined) {
      throw httpError(409, "本场草稿已失效，请导出本地答案并重新载入。", { code: "DRAFT_EXPIRED" });
    }
    if (attempt && (attempt.phase === "submitted" ||
        (draftVersion === undefined ? 1 : draftVersion) !== attempt.draftVersion)) {
      throw httpError(409, "草稿版本冲突，未交卷。请先导出本地答案或载入最新草稿。", {
        code: "DRAFT_VERSION_CONFLICT",
        serverVersion: attempt.draftVersion,
        clientVersion: draftVersion ?? null,
        latestDraft: this._projectExamAttempt(attempt, now),
        serverNow: now.toISOString(),
      });
    }

    let correctCount = 0;
    let partialCount = 0;
    let wrongCount = 0;
    let scorePoints = 0;
    const createdMistakes = [];
    const answerLog = [];

    for (let idx = 0; idx < answers.length; idx++) {
      const ans = answers[idx];
      const qid = ans.questionId ? String(ans.questionId).trim() : (attempt ? attempt.questions[idx]?.questionId : `q_${idx + 1}`);
      const qMeta = attemptQuestionMap.get(qid) || null;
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

      const resolvedCardId = ans?.cardId ?? qMeta?.cardId ?? null;
      const card = resolvedCardId ? this.state.cards[resolvedCardId] : null;
      const resolvedMistakeId = ans?.mistakeId ?? qMeta?.mistakeId ?? null;
      const resolvedCourseId = ans?.courseId ?? qMeta?.courseId ?? card?.courseId ?? null;
      const resolvedCourseName =
        (resolvedCourseId ? this.getCourseById(resolvedCourseId)?.name : "") ||
        ans.course ||
        qMeta?.course ||
        (card ? this.state.decks[card.deckId]?.course : "") ||
        "AI 综合";

      let reviewLogId = null;
      if (
        updateFsrs &&
        card &&
        !card.suspended &&
        !(Date.parse(card.buriedUntil) > now.getTime()) &&
        (card.fsrs.state !== CardState.New || this._newAllowance(now))
      ) {
        const fsrsRating = sc >= 1 ? Rating.Good : sc > 0 ? Rating.Hard : Rating.Again;
        const rev = this._reviewCard(
          {
            cardId: card.id,
            rating: fsrsRating,
            durationMs: Math.round((Number(durationSec) * 1000) / Math.max(1, answers.length)),
            mode: "fsrs",
            affectFsrs: true,
            source: "mock_exam",
            pushUndo: false, // S05: Isolate exam writes from single-card undoStack!
            examAttemptId: reqAttemptId || undefined,
          },
          now,
          false
        );
        reviewLogId = rev.reviewLog.id;
      }

      let exportedMistakeId = null;
      if (exportWrongToMistakes && sc < 1) {
        const topic = ans.topic || qMeta?.topic || (card?.tags?.[0] ?? "模拟考薄弱点");
        const question = ans.front || qMeta?.front || card?.front || "模拟考题";
        const correctKey = ans.back || qMeta?.back || card?.back || "";
        if (question && correctKey) {
          const reasonPrefix = ans.errorReason ? `[${String(ans.errorReason).trim()}] ` : "";
          const rawErr = String(ans.myError || "").trim();
          const myError =
            (reasonPrefix && rawErr && !rawErr.startsWith(reasonPrefix) ? `${reasonPrefix}${rawErr}` : rawErr) ||
            (reasonPrefix
              ? `${reasonPrefix}${ans.userAnswer ? `模拟考作答：${String(ans.userAnswer).trim()}` : sc > 0 ? "模拟考部分遗漏/不完整" : "模拟考未掌握"}`
              : ans.userAnswer
                ? `模拟考作答：${String(ans.userAnswer).trim()}`
                : sc > 0
                  ? "模拟考部分遗漏/不完整"
                  : "模拟考未掌握");
          const linked = resolvedMistakeId && this.loadMistakes().find((m) => m.id === resolvedMistakeId);
          if (linked) {
            const updated = this._updateMistake(linked.id, { myError, mastery: sc > 0 ? 2 : 1 });
            createdMistakes.push(updated.entry);
            exportedMistakeId = updated.entry.id;
          } else {
            const added = this._addMistake({
              courseId: resolvedCourseId || undefined,
              course: resolvedCourseName,
              topic,
              question,
              myError,
              correctKey,
              mastery: sc > 0 ? 2 : 1,
              tags: card?.tags || qMeta?.tags || [topic],
              source: "mock_exam",
              cardId: card?.id || undefined,
              examAttemptId: reqAttemptId || undefined,
              questionId: qid,
            });
            createdMistakes.push(added.entry);
            exportedMistakeId = added.entry.id;
          }
        }
      }

      answerLog.push({
        questionId: qid,
        cardId: card?.id || resolvedCardId || null,
        courseId: resolvedCourseId || null,
        score: sc,
        userAnswer: String(ans.userAnswer || "").slice(0, 4000),
        myError: String(ans.myError || "").slice(0, 1000),
        errorReason: String(ans.errorReason || "").slice(0, 200),
        mistakeId: exportedMistakeId || resolvedMistakeId || null,
        reviewLogId,
      });
    }

    const totalQuestions = answers.length;
    const pctScore = Math.round((scorePoints / totalQuestions) * 100);
    const effectiveAttemptId = reqAttemptId || `exam_${randomUUID().slice(0, 10)}`;
    const examRecord = {
      id: effectiveAttemptId,
      attemptId: effectiveAttemptId,
      title: resolvedTitle,
      courseIds: resolvedCourseIds,
      totalQuestions,
      correctCount,
      partialCount,
      wrongCount,
      score: pctScore,
      durationSec: Math.max(0, Math.round(Number(durationSec) || attempt?.durationSec || 0)),
      exportedMistakes: createdMistakes.length,
      answerLog,
      finishedAt: now.toISOString(),
    };

    this.state.examHistory.unshift(examRecord);
    if (this.state.examHistory.length > 100) {
      this.state.examHistory = this.state.examHistory.slice(0, 100);
    }

    if (attempt) {
      attempt.phase = "submitted";
      attempt.submittedAt = examRecord.finishedAt;
      attempt.savedAt = examRecord.finishedAt;
      attempt.draftVersion = Number(attempt.draftVersion || 1) + 1;
      for (const item of answerLog) {
        if (attempt.answers[item.questionId]) {
          attempt.answers[item.questionId].score = item.score;
          attempt.answers[item.questionId].userAnswer = item.userAnswer;
          attempt.answers[item.questionId].myError = item.myError;
          attempt.answers[item.questionId].errorReason = item.errorReason;
        }
      }
      if (this.state.activeExamAttemptId === attempt.attemptId) {
        this.state.activeExamAttemptId = null;
      }
    }

    const resultPayload = {
      attemptId: effectiveAttemptId,
      examRecord,
      exportedMistakes: createdMistakes.length,
      createdMistakes,
      idempotentReplay: false,
    };

    if (reqAttemptId) {
      this.state.examSubmitReceipts[reqAttemptId] = {
        attemptId: reqAttemptId,
        submissionHash,
        normalizedPayload: canonicalPayload,
        submittedAt: examRecord.finishedAt,
        result: {
          examRecord: structuredClone(examRecord),
          exportedMistakes: createdMistakes.length,
          createdMistakes: structuredClone(createdMistakes),
        },
      };
      const receiptKeys = Object.keys(this.state.examSubmitReceipts);
      if (receiptKeys.length > MAX_EXAM_RECEIPTS) {
        receiptKeys
          .filter((k) => k !== reqAttemptId)
          .sort((a, b) => String(this.state.examSubmitReceipts[a]?.submittedAt || "").localeCompare(String(this.state.examSubmitReceipts[b]?.submittedAt || "")))
          .slice(0, receiptKeys.length - MAX_EXAM_RECEIPTS)
          .forEach((k) => delete this.state.examSubmitReceipts[k]);
      }
    }

    this._saveStateSync();
    return resultPayload;
  }

  // =========================================================================
  // Pomodoro / Focus Sessions (S13: Task Binding & Idempotent Commit)
  // =========================================================================

  async addSession(...args) {
    return this._write(() => this._addSession(...args));
  }

  _addSession(payload = {}, now = new Date()) {
    const reqSessionId = payload.sessionId ? String(payload.sessionId).trim() : null;
    if (reqSessionId) {
      const existing = this.state.studySessions.find((s) => s.sessionId === reqSessionId || s.id === reqSessionId);
      if (existing) {
        const todayFocusMinutes = this.buildHeatmap(now).days.at(-1).focusMinutes;
        const summary = existing.outcomes || { independentCorrect: 0, hintedCorrect: 0, stillWrong: 0, unpracticed: 0 };
        const nextAction = summary.stillWrong > 0
          ? { action: "mistakes", label: `订正 ${summary.stillWrong} 道错题`, route: "mistakes", params: { course: existing.courseId || "" } }
          : summary.unpracticed > 0
            ? { action: "continue", label: `继续未练的 ${summary.unpracticed} 题`, route: "flashcards", params: { course: existing.courseId || "" } }
            : { action: "dashboard", label: "返回首页查看下一步计划", route: "dashboard", params: {} };
        return {
          session: existing,
          todayFocusMinutes,
          idempotentReplay: true,
          summary,
          nextAction,
        };
      }
    }

    const elapsedSec = payload.elapsedSec !== undefined ? Math.max(0, Math.round(Number(payload.elapsedSec) || 0)) : null;
    const rawMinutes = payload.minutes !== undefined && payload.minutes !== null
      ? Number(payload.minutes)
      : (elapsedSec !== null ? Math.max(1, Math.round(elapsedSec / 60)) : 25);
    const minutes = clamp(Math.round(rawMinutes || 1), 1, 300);
    const endedAt = payload.endedAt ? new Date(payload.endedAt) : now;
    const startedAt = payload.startedAt ? new Date(payload.startedAt) : new Date(endedAt.getTime() - minutes * 60_000);
    if (!Number.isFinite(endedAt.getTime()) || !Number.isFinite(startedAt.getTime()) || startedAt > endedAt) {
      throw new Error("Invalid focus session dates.");
    }
    const midnight = new Date(endedAt.getFullYear(), endedAt.getMonth(), endedAt.getDate());
    const afterMidnight = Math.min(minutes, Math.round((endedAt - midnight) / 60_000));
    const rawOutcomes = payload.outcomes || payload.outcomeSummary || null;
    const targetCount = payload.targetCount !== undefined ? Math.max(0, Math.floor(Number(payload.targetCount) || 0)) : null;
    const independentCorrect = Math.max(0, Math.floor(Number(rawOutcomes?.independentCorrect || 0)));
    const hintedCorrect = Math.max(0, Math.floor(Number(rawOutcomes?.hintedCorrect || 0)));
    const stillWrong = Math.max(0, Math.floor(Number(rawOutcomes?.stillWrong || 0)));
    const practiced = independentCorrect + hintedCorrect + stillWrong;
    const unpracticed = rawOutcomes?.unpracticed !== undefined
      ? Math.max(0, Math.floor(Number(rawOutcomes.unpracticed) || 0))
      : (targetCount !== null ? Math.max(0, targetCount - practiced) : 0);
    const outcomes = { independentCorrect, hintedCorrect, stillWrong, unpracticed };

    const session = {
      id: reqSessionId || `pomo_${randomUUID().slice(0, 8)}`,
      sessionId: reqSessionId || undefined,
      taskId: payload.taskId ? String(payload.taskId).trim() : null,
      type: String(payload.type || "pomodoro").trim(),
      mode: payload.mode ? String(payload.mode).trim() : "focus",
      courseId: payload.courseId || null,
      deckId: payload.deckId || null,
      targetCount,
      elapsedSec: elapsedSec ?? minutes * 60,
      label: String(payload.label || "专注复习").trim(),
      minutes,
      completed: payload.completed !== false,
      outcomes,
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
    const nextAction = outcomes.stillWrong > 0
      ? { action: "mistakes", label: `先订正 ${outcomes.stillWrong} 道不会的题`, route: "mistakes", params: { course: session.courseId || "" } }
      : outcomes.unpracticed > 0
        ? { action: "continue", label: `剩余 ${outcomes.unpracticed} 项仍留在计划中，可随时续练`, route: "flashcards", params: { course: session.courseId || "", deck: session.deckId || "" } }
        : { action: "dashboard", label: "本段专注完成，回总览确认下一步", route: "dashboard", params: {} };

    return {
      session,
      todayFocusMinutes,
      idempotentReplay: false,
      summary: outcomes,
      nextAction,
    };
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

  _computeActivityMetrics(now = new Date()) {
    const todayKey = getDayKey(now);
    const activeDays = new Set();
    let todayReviews = 0;
    let todayFocusMinutes = 0;

    for (const log of this.state.reviewLogs) {
      const key = log.dayKey || getDayKey(log.reviewedAt);
      if (key === todayKey) todayReviews++;
      activeDays.add(key);
    }
    for (const s of this.state.studySessions) {
      if (s.completed === false) continue;
      const key = s.dayKey || getDayKey(s.endedAt || s.startedAt);
      for (const [day, minutes] of Object.entries(s.minutesByDay ?? { [key]: s.minutes })) {
        if (!(Number(minutes) > 0)) continue;
        if (day === todayKey) todayFocusMinutes += Number(minutes);
        activeDays.add(day);
      }
    }

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterdayKey = getDayKey(addLocalDays(todayStart, -1));
    let currentStreak = 0;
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
      if (prevMs !== null && ms - prevMs === MS_PER_DAY) run++;
      else run = 1;
      if (run > longestStreak) longestStreak = run;
      prevMs = ms;
    }

    return { todayReviews, todayFocusMinutes, currentStreak, longestStreak };
  }

  getSummary(now = new Date(), hm = null, mistakes = this.loadMistakes()) {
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
        if (!c.buriedUntil || !(Date.parse(c.buriedUntil) > nowMs)) visibleNew++;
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

    const activity = hm
      ? {
          todayReviews: hm.days.at(-1).reviews,
          todayFocusMinutes: hm.days.at(-1).focusMinutes,
          currentStreak: hm.currentStreak,
          longestStreak: hm.longestStreak,
        }
      : this._computeActivityMetrics(now);
    const { todayReviews, todayFocusMinutes, currentStreak, longestStreak } = activity;

    const highRiskMistakes = mistakes.filter((m) => Number(m.mastery) <= 2).length;
    const enrichedMistakes = mistakes.map((m) => this._enrichMistake(m));
    const pendingCourseConfirmations = enrichedMistakes.filter((m) => m.needsCourseConfirmation).length;
    const undoTarget = this.getUndoTarget(now);
    const syncConflictCount = Object.keys(this.state.syncConflicts || {}).length;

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
      pendingCourseConfirmations,
      syncConflictCount,
      currentStreak,
      longestStreak,
      avgRetrievability: retCount > 0 ? Math.round((retSum / retCount) * 1000) / 1000 : null,
      undoAvailable: Boolean(undoTarget),
      undoToken: undoTarget?.undoToken ?? null,
      undoTarget,
      undoPreview: undoTarget,
    };
  }

  // =========================================================================
  // Library Scanner, Read-Only Memory Graph, Backup Export/Import
  // =========================================================================

  scanLibrary() {
    const categories = ["courses", "papers", "visuals"];
    const result = { courses: [], papers: [], visuals: [], imported: [], materials: [] };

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
    walk(path.join(this.studyRoot, "materials", "imported"), "materials/imported", result.imported);
    result.imported.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    result.materials = result.imported;

    return {
      ...result,
      counts: {
        courses: result.courses.length,
        papers: result.papers.length,
        visuals: result.visuals.length,
        imported: result.imported.length,
        materials: result.imported.length,
        total: result.courses.length + result.papers.length + result.visuals.length + result.imported.length,
      },
    };
  }

  // =========================================================================
  // S20: Printable Offline Cheat Sheet ("考前最后一页") — Strict Privacy Defaults
  // =========================================================================

  _sanitizeCheatSheetRef(rawRef) {
    const s = String(rawRef || "").trim();
    if (!s) return "";
    // Strip Windows/POSIX absolute host paths to basename only (never leak user directories)
    if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith("/") || s.includes("\\")) {
      const normalized = s.replace(/\\/g, "/");
      return normalized.split("/").filter(Boolean).pop() || "";
    }
    return s;
  }

  buildCourseCheatSheet(courseId, { includePersonalAnswers = false, includeExamRoom = false } = {}, now = new Date()) {
    const course = this.getCourseById(courseId);
    if (!course) throw httpError(404, `Course '${courseId}' not found.`);

    const allowPersonal = Boolean(includePersonalAnswers);
    const allowRoom = Boolean(includeExamRoom);
    const mistakes = this.loadMistakes()
      .map((m) => this._enrichMistake(m))
      .filter((m) => m.courseId === course.id)
      .sort((a, b) => Number(a.mastery || 1) - Number(b.mastery || 1));

    const mistakeItems = mistakes.map((m) => ({
      id: m.id,
      topic: m.topic || "核心考点",
      question: m.question,
      answer: m.correctKey,
      correctKey: m.correctKey,
      correctBasis: m.correctBasis || "",
      tags: Array.isArray(m.tags) ? [...m.tags] : [],
      sourceRef: this._sanitizeCheatSheetRef(m.source || ""),
      mastery: Number(m.mastery || 1),
      ...(allowPersonal && m.myError ? { personalNote: m.myError } : {}),
    }));

    const courseCards = Object.values(this.state.cards).filter((c) => !c.suspended && c.courseId === course.id);
    const weakCards = courseCards
      .map((c) => ({ c, r: currentRetrievability(c, now) }))
      .filter(({ c, r }) => Boolean(c.fsrs?.leech) || Boolean(c.mistakeId) || (r !== null && r < 0.85) || /\$|\\frac|\\sum|\\arg|\\partial/.test(`${c.front} ${c.back}`))
      .sort((a, b) => Number(Boolean(b.c.fsrs?.leech)) - Number(Boolean(a.c.fsrs?.leech)) || (a.r ?? 0.5) - (b.r ?? 0.5))
      .slice(0, 30)
      .map(({ c, r }) => ({
        id: c.id,
        topic: (c.tags || [])[0] || "公式与要点",
        question: c.front,
        front: c.front,
        answer: c.back,
        back: c.back,
        steps: Array.isArray(c.steps) ? [...c.steps] : [],
        tags: Array.isArray(c.tags) ? [...c.tags] : [],
        sourceRef: this._sanitizeCheatSheetRef(c.sourceRef || ""),
        retrievability: r,
        leech: Boolean(c.fsrs?.leech),
      }));

    // Combined deduplicated formulas/items list for UI convenience
    const seenQ = new Set();
    const formulas = [];
    for (const m of mistakeItems) {
      const key = String(m.question || "").trim();
      if (!key || seenQ.has(key)) continue;
      seenQ.add(key);
      formulas.push({
        id: m.id,
        kind: "mistake",
        topic: m.topic,
        question: m.question,
        answer: m.correctKey,
        correctBasis: m.correctBasis,
        sourceRef: m.sourceRef,
        mastery: m.mastery,
        tags: m.tags,
      });
    }
    for (const c of weakCards) {
      const key = String(c.front || "").trim();
      if (!key || seenQ.has(key)) continue;
      seenQ.add(key);
      formulas.push({
        id: c.id,
        kind: "card",
        topic: c.topic,
        question: c.front,
        answer: c.back,
        steps: c.steps,
        sourceRef: c.sourceRef,
        mastery: c.leech ? 1 : 3,
        tags: c.tags,
      });
    }

    const weakChapters = (course.chapters || [])
      .filter((ch) => !ch.done)
      .map((ch) => ({ id: ch.id, title: ch.title, weight: ch.weight || "medium" }));

    const excludedFields = ["studentName", "localPaths"];
    if (!allowPersonal) excludedFields.push("personalAnswers", "myError");
    if (!allowRoom) excludedFields.push("examRoom");

    const safeCourse = {
      id: course.id,
      name: course.name,
      code: course.code || "",
      examDate: course.examDate || null,
      targetScore: course.targetScore ?? 90,
      ...(allowRoom && course.examRoom ? { examRoom: course.examRoom } : {}),
    };

    return {
      ok: true,
      course: safeCourse,
      generatedAt: now.toISOString(),
      privacy: {
        includePersonalAnswers: allowPersonal,
        includesPersonalAnswers: allowPersonal,
        includeExamRoom: allowRoom,
        includesExamRoom: allowRoom,
        includesStudentName: false,
        includesLocalPaths: false,
        excludedFields,
        notice: "默认脱敏导出：不含个人作答、错因自述、考场号、真实姓名及本机绝对路径，可安心离线打印或分享。",
      },
      summary: {
        formulaCount: formulas.length,
        weakChapterCount: weakChapters.length,
      },
      stats: {
        mistakeFormulas: mistakeItems.length,
        weakCards: weakCards.length,
        unmasteredChapters: weakChapters.length,
        totalItems: formulas.length,
      },
      formulas,
      mistakes: mistakeItems,
      weakCards,
      weakChapters,
      chapterGaps: weakChapters,
      htmlUrl: `/api/courses/${encodeURIComponent(course.id)}/cheat-sheet?format=html`,
    };
  }

  renderCourseCheatSheetHtml(sheet, { printOnly = false } = {}) {
    const esc = (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    // Standalone MathML stays printable without scripts, web fonts or a running server.
    const load = createRequire(import.meta.url);
    let katex;
    const renderText = (text) => {
      const parts = String(text ?? "").split(/(\$\$[\s\S]+?\$\$|\$[^\n$]+?\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\])/g);
      return parts.map((part, i) => {
        if (!(i % 2)) return esc(part);
        const display = part.startsWith("$$") || part.startsWith("\\[");
        const n = display || part.startsWith("\\(") ? 2 : 1;
        try {
          katex ??= load("../vendor/katex/katex.min.js");
          const math = katex.renderToString(part.slice(n, -n), {
            output: "mathml", displayMode: display, trust: false, maxExpand: 500, maxSize: 10,
          });
          return math.replace(' xmlns="http://www.w3.org/1998/Math/MathML"', "");
        } catch {
          return esc(part);
        }
      }).join("");
    };

    const chapterHtml = sheet.weakChapters.length
      ? `<section class="sheet-sec"><h2>待补齐考纲章节 (${sheet.weakChapters.length})</h2><ul class="gap-list">${sheet.weakChapters
          .map((ch) => `<li><span class="tag">${esc(ch.weight === "high" ? "重点" : ch.weight === "low" ? "了解" : "常考")}</span> ${esc(ch.title)}</li>`)
          .join("")}</ul></section>`
      : "";

    const itemsHtml = sheet.formulas.length
      ? sheet.formulas
          .map(
            (it, idx) => `<article class="item">
  <div class="item-head"><span class="num">#${idx + 1}</span> <strong>${esc(it.topic)}</strong>${it.sourceRef ? ` <span class="ref">来源：${esc(it.sourceRef)}</span>` : ""}</div>
  <div class="q">${renderText(it.question)}</div>
  <details class="ans" open><summary>标准公式与要点</summary>
    <div class="a">${renderText(it.answer)}</div>
    ${it.correctBasis ? `<div class="basis">依据：${renderText(it.correctBasis)}</div>` : ""}
    ${Array.isArray(it.steps) && it.steps.length ? `<ol class="steps">${it.steps.map((st) => `<li>${renderText(st)}</li>`).join("")}</ol>` : ""}
  </details>
</article>`
          )
          .join("\n")
      : `<p class="empty">当前课程暂无高危错题或公式卡，可先导入讲义或完成一次自测。</p>`;

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(sheet.course.name)} · 考前最后一页</title>
<style>
  :root { color-scheme: light; --bg:#fdfbf7; --card:#ffffff; --ink:#1f2937; --sub:#4b5563; --line:#e5e7eb; --accent:#0369a1; }
  * { box-sizing:border-box; }
  body { margin:0; padding:20px; background:var(--bg); color:var(--ink); font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif; line-height:1.65; }
  .page { max-width:920px; margin:0 auto; }
  header { display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:12px; border-bottom:2px solid var(--ink); padding-bottom:12px; margin-bottom:16px; }
  h1 { margin:0; font-size:22px; }
  .meta { font-size:13px; color:var(--sub); margin-top:4px; }
  .privacy { background:#eff6ff; border:1px solid #bfdbfe; color:#1e3a8a; padding:8px 12px; border-radius:8px; font-size:12.5px; margin-bottom:16px; }
  .actions { display:flex; gap:8px; }
  button { padding:6px 12px; border:1px solid var(--line); background:#fff; border-radius:6px; cursor:pointer; font-size:13px; }
  .sheet-sec { margin-bottom:18px; }
  h2 { font-size:16px; margin:0 0 8px; color:var(--accent); }
  .gap-list { margin:0; padding-left:18px; }
  .gap-list li { margin:4px 0; }
  .tag { display:inline-block; font-size:11px; padding:1px 6px; border-radius:4px; background:#fef3c7; color:#92400e; margin-right:4px; }
  .item { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin-bottom:10px; break-inside:avoid; }
  .item-head { display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:13.5px; margin-bottom:6px; }
  .num { font-weight:700; color:var(--accent); }
  .ref { font-size:12px; color:var(--sub); margin-left:auto; }
  .q { white-space:pre-wrap; font-size:14.5px; }
  details.ans { margin-top:8px; border-top:1px dashed var(--line); padding-top:6px; }
  details.ans summary { cursor:pointer; color:var(--accent); font-size:13px; font-weight:600; }
  .a { white-space:pre-wrap; margin-top:6px; font-size:14px; }
  .basis { margin-top:6px; font-size:13px; color:var(--sub); }
  .steps { margin:6px 0 0; padding-left:20px; font-size:13px; }
  @media print {
    body { background:#fff; padding:0; }
    .no-print, details.ans summary { display:none !important; }
    details.ans::details-content { content-visibility: visible; }
    .q, .a, .basis { overflow-wrap: anywhere; }
    .item { border-color:#cbd5e1; }
  }
</style>
</head>
<body>
<div class="page">
  <header>
    <div>
      <h1>${esc(sheet.course.name)} · 考前最后一页</h1>
      <div class="meta">课程编号：${esc(sheet.course.code || "—")} · 易错公式与要点 ${sheet.summary.formulaCount} 条 · 未学章节 ${sheet.summary.weakChapterCount} 项 · 生成于 ${esc(sheet.generatedAt.slice(0, 10))}</div>
    </div>
    ${printOnly ? "" : `<div class="actions no-print">
      <button type="button" onclick="document.querySelectorAll('details').forEach(d=>d.open=true)">全部展开</button>
      <button type="button" onclick="document.querySelectorAll('details').forEach(d=>d.open=false)">全部折叠</button>
      <button type="button" onclick="window.print()">打印 / 另存 PDF</button>
    </div>`}
  </header>
  <div class="privacy">${esc(sheet.privacy.notice)}</div>
  ${chapterHtml}
  <section class="sheet-sec">
    <h2>易错公式与高危考点</h2>
    ${itemsHtml}
  </section>
</div>
</body>
</html>`;
  }

  // =========================================================================
  // S21: Voluntary Local Lecture Copy-In (Explicit Confirmation, Zero TG Scan)
  // =========================================================================

  importMaterialCopy({ fileName = "", contentBase64 = "", sourcePath = "", confirmed = false } = {}) {
    const ALLOWED_EXTS = new Set([".pdf", ".pptx", ".docx", ".md", ".txt", ".tex", ".ipynb", ".csv", ".json"]);
    const MAX_BYTES = 25 * 1024 * 1024;
    let rawBuf = null;
    let resolvedName = String(fileName || "").trim();

    if (contentBase64) {
      rawBuf = Buffer.from(String(contentBase64).replace(/^data:[^;]+;base64,/, ""), "base64");
      if (!resolvedName) resolvedName = "lecture.md";
    } else if (sourcePath) {
      const sp = String(sourcePath).trim();
      if (!sp || sp.includes("\0")) throw httpError(400, "Invalid sourcePath.");
      if (!existsSync(sp) || !statSync(sp).isFile()) {
        throw httpError(404, "Selected source file not found.");
      }
      const st = statSync(sp);
      if (st.size > MAX_BYTES) throw httpError(413, "Selected file exceeds 25 MB limit.");
      rawBuf = readFileSync(sp);
      resolvedName = resolvedName || path.basename(sp);
    } else {
      throw httpError(400, "Provide 'contentBase64' or user-selected 'sourcePath' to preview/import.");
    }

    if (rawBuf.length > MAX_BYTES) throw httpError(413, "Selected file exceeds 25 MB limit.");
    const ext = path.extname(resolvedName).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) {
      throw httpError(400, `Unsupported material file type '${ext || "(none)"}'. Allowed: ${[...ALLOWED_EXTS].join(", ")}`);
    }

    const baseStem = sanitizeSlug(path.basename(resolvedName, ext));
    const safeFileName = `${baseStem}${ext}`;
    const targetRelPath = `materials/imported/${safeFileName}`;
    const targetAbs = safeResolveInside(this.studyRoot, targetRelPath);
    if (!targetAbs) throw httpError(403, "Forbidden import destination path.");

    const digest = createHash("sha256").update(rawBuf).digest("hex");
    const warnings = [];
    if (ext === ".ipynb") warnings.push("Notebook 仅作只读文本/Markdown 抽取，绝不执行其中代码单元。");
    if (existsSync(targetAbs)) warnings.push(`工作台已有同名副本 ${targetRelPath}，确认后将更新为最新副本。`);

    if (confirmed !== true) {
      return {
        ok: true,
        previewOnly: true,
        copied: false,
        imported: false,
        fileName: safeFileName,
        name: safeFileName,
        ext,
        sizeBytes: rawBuf.length,
        targetRelPath,
        sha256: digest,
        warnings,
        notice: "预览阶段未写入任何文件。确认后将复制独立副本至工作台 materials/imported/ 目录，原件移走或删除不影响后续阅读与抽卡；绝不自动扫描 Telegram 目录或共享账号。",
      };
    }

    return withStudyLock(this.studyRoot, () => {
      ensureDir(path.dirname(targetAbs));
      writeBatch([[targetAbs, rawBuf]]);
      return {
        ok: true,
        previewOnly: false,
        copied: true,
        imported: true,
        relPath: targetRelPath,
        targetRelPath,
        fileName: safeFileName,
        name: safeFileName,
        ext,
        sizeBytes: rawBuf.length,
        sha256: digest,
        independentCopy: true,
      };
    });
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
      examAttempts: incomingState.examAttempts && typeof incomingState.examAttempts === "object" && !Array.isArray(incomingState.examAttempts)
        ? records(incomingState.examAttempts) : Object.create(null),
      activeExamAttemptId: typeof incomingState.activeExamAttemptId === "string" ? incomingState.activeExamAttemptId : null,
      examSubmitReceipts: incomingState.examSubmitReceipts && typeof incomingState.examSubmitReceipts === "object" && !Array.isArray(incomingState.examSubmitReceipts)
        ? records(incomingState.examSubmitReceipts) : Object.create(null),
      cramSessions: incomingState.cramSessions && typeof incomingState.cramSessions === "object" && !Array.isArray(incomingState.cramSessions)
        ? records(incomingState.cramSessions) : Object.create(null),
      activeCramSessionId: typeof incomingState.activeCramSessionId === "string" ? incomingState.activeCramSessionId : null,
      syncConflicts: Object.create(null),
      courseMigrationBackups: Array.isArray(incomingState.courseMigrationBackups) ? incomingState.courseMigrationBackups.slice(-10) : [],
      importBatches: incomingState.importBatches && typeof incomingState.importBatches === "object" && !Array.isArray(incomingState.importBatches)
        ? records(incomingState.importBatches) : Object.create(null),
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

  // =========================================================================
  // S17: Idempotent Import Batches & Safe Batch Deletion
  // =========================================================================

  enrichExtractedCandidates(extracted, deckId = "") {
    if (!extracted || !Array.isArray(extracted.candidateCards)) return extracted;
    const existingByFront = new Map();
    for (const c of Object.values(this.state.cards)) {
      if (deckId && c.deckId !== deckId) continue;
      existingByFront.set(String(c.front || "").trim().toLowerCase(), c.id);
    }
    const enriched = extracted.candidateCards.map((c) => {
      const dupId = existingByFront.get(String(c.front || "").trim().toLowerCase()) || null;
      return {
        ...c,
        duplicateOf: dupId,
        duplicateOfCardId: dupId,
      };
    });
    return { ...extracted, candidateCards: enriched, candidates: enriched };
  }

  async commitImportBatch(...args) {
    return this._write(() => this._commitImportBatch(...args), true);
  }

  _commitImportBatch({ batchId, deckId, deckName, courseId, course, cards = [], fileName = "" } = {}, now = new Date()) {
    const bid = String(batchId || "").trim();
    if (!bid) throw httpError(400, "Import batch requires a non-empty 'batchId'.");
    if (!Array.isArray(cards) || cards.length === 0) {
      throw httpError(400, "Import batch requires a non-empty 'cards' array.");
    }

    const existingBatch = this.state.importBatches?.[bid];
    if (existingBatch) {
      return {
        ok: true,
        batchId: bid,
        deckId: existingBatch.deckId,
        addedCount: 0,
        cardIds: [...(existingBatch.cardIds || [])],
        cards: [],
        idempotentReplay: true,
        batch: existingBatch,
      };
    }

    const deckRec = this._ensureDeckRecord(deckId || deckName || `讲义抽卡-${getDayKey(now)}`, { courseId, course });
    const targetDeckId = deckRec.id;
    const nowIso = now.toISOString();
    const addedCards = [];
    const skippedDuplicates = [];

    for (const raw of cards) {
      const front = String(raw?.front || "").trim();
      const back = String(raw?.back || "").trim();
      if (!front || !back) continue;
      const cid = raw.id || generateCardId(targetDeckId, front);
      if (this.state.cards[cid]) {
        skippedDuplicates.push(cid);
        continue;
      }
      const resolvedCourseId = raw.courseId || courseId || deckRec.courseId || inferCourseId(raw.tags || [], deckRec.course, this.state.courses);
      const card = {
        id: cid,
        deckId: targetDeckId,
        courseId: resolvedCourseId,
        cardType: raw.cardType || (Array.isArray(raw.steps) && raw.steps.length > 0 ? "derivation" : "basic"),
        front,
        back,
        hint: String(raw.hint || "").trim(),
        steps: Array.isArray(raw.steps) ? raw.steps.map((s) => String(s || "").trim()).filter(Boolean) : [],
        tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t || "").trim()).filter(Boolean) : [],
        sourceRef: String(raw.sourceRef || "").trim(),
        originType: raw.originType || "summary",
        importBatchId: bid,
        mistakeId: null,
        suspended: false,
        buriedUntil: null,
        fsrs: createEmptyFsrsState(nowIso),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.state.cards[cid] = card;
      addedCards.push(card);
    }

    const batch = {
      batchId: bid,
      deckId: targetDeckId,
      fileName: String(fileName || "").trim(),
      cardIds: addedCards.map((c) => c.id),
      skippedDuplicates,
      createdAt: nowIso,
    };
    this.state.importBatches[bid] = batch;
    this.persistDeckFiles(targetDeckId);
    this._saveStateSync();

    return {
      ok: true,
      batchId: bid,
      deckId: targetDeckId,
      addedCount: addedCards.length,
      skippedDuplicatesCount: skippedDuplicates.length,
      cardIds: batch.cardIds,
      cards: addedCards,
      idempotentReplay: false,
      batch,
    };
  }

  listImportBatches() {
    return Object.values(this.state.importBatches || {}).sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
    );
  }

  async deleteImportBatch(...args) {
    return this._write(() => this._deleteImportBatch(...args), true);
  }

  _deleteImportBatch(batchId) {
    const bid = String(batchId || "").trim();
    const batch = this.state.importBatches?.[bid];
    if (!batch) throw httpError(404, `Import batch '${bid}' not found.`);

    const deletedIds = [];
    const preservedReviewedIds = [];
    const touchedDecks = new Set();

    for (const cid of batch.cardIds || []) {
      const card = this.state.cards[cid];
      if (!card) continue;
      const hasProgress = (card.fsrs?.reps || 0) > 0 || this.state.reviewLogs.some((l) => l.cardId === cid);
      if (hasProgress) {
        preservedReviewedIds.push(cid);
        continue;
      }
      touchedDecks.add(card.deckId);
      this.state.undoStack = this.undoStack.filter((e) => e.cardId !== cid);
      delete this.state.cards[cid];
      deletedIds.push(cid);
    }

    if (preservedReviewedIds.length === 0) {
      delete this.state.importBatches[bid];
    } else {
      batch.cardIds = preservedReviewedIds;
      batch.partiallyDeletedAt = new Date().toISOString();
    }

    for (const did of touchedDecks) this.persistDeckFiles(did);
    this._saveStateSync();

    return {
      ok: true,
      batchId: bid,
      removedCount: deletedIds.length,
      keptReviewedCount: preservedReviewedIds.length,
      deletedIds,
      preservedReviewedIds,
    };
  }

  // =========================================================================
  // S18: 3-Layer Local Smart Advisor (Zero Outbound, Prompt-Injection Safe)
  // =========================================================================

  queryAdvisor({ query, question, availableMinutes, minutesAvailable, courseId = null, allowModel = false } = {}, now = new Date()) {
    const qText = String(query ?? question ?? "").trim();
    const budgetMin = Number(availableMinutes ?? minutesAvailable) || 20;
    const planResult = this.getFinalsPlan({ todayBudgetMin: budgetMin }, now);
    const todayPlan = planResult.days[0] || { tasks: [], conflicts: [], warnings: [], minutes: 0 };

    const injectionInQuery = detectPromptInjection(qText);

    // Layer 1: Local deterministic study plan & statistics
    const topTasks = courseId
      ? todayPlan.tasks.filter((t) => t.courseId === courseId)
      : todayPlan.tasks;
    const primaryTask = topTasks[0] || todayPlan.tasks[0] || null;
    const courses = this.getCoursesWithStats(now);
    const planEvidence = courses
      .filter((c) => c.dueCards > 0 || c.daysUntilExam !== null || c.visibleNew > 0)
      .slice(0, 6)
      .map((c) => ({
        courseId: c.id,
        courseName: c.name,
        daysUntilExam: c.daysUntilExam,
        dueCards: c.dueCards,
        visibleNew: c.visibleNew,
      }));

    const recommendation = primaryTask
      ? `剩余 ${budgetMin} 分钟建议优先：${primaryTask.name} — ${primaryTask.label}（预计 ${primaryTask.minutes} 分钟）。${primaryTask.reason}`
      : `当前 ${budgetMin} 分钟内没有紧迫到期项，可选择冲刺复习、导入一份讲义或做内置推导变式练习。`;

    // Layer 2: Authorized local material & card search (strictly inside studyRoot, read-only, never executes code)
    const tokens = qText
      .replace(/[^\p{L}\p{N}_+-]+/gu, " ")
      .split(/\s+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 2 && !["什么", "怎么", "如何", "先救", "哪科", "分钟", "只剩", "计划"].includes(t));

    const hits = [];
    let injectionInMaterial = false;

    if (tokens.length > 0) {
      // Search authorized text files in courses/ and papers/
      const lib = this.scanLibrary();
      const textFiles = [...lib.courses, ...lib.papers].filter((f) => /\.(md|txt|tex|csv)$/i.test(f.ext)).slice(0, 40);
      for (const f of textFiles) {
        const abs = safeResolveInside(this.studyRoot, f.relPath);
        if (!abs || !existsSync(abs)) continue;
        let content = "";
        try { content = readFileSync(abs, "utf8").slice(0, 60_000); } catch { continue; }
        if (detectPromptInjection(content)) injectionInMaterial = true;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const lower = line.toLowerCase();
          const matched = tokens.filter((tk) => lower.includes(tk));
          if (matched.length > 0) {
            const snippetRaw = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 2)).join(" ").trim().slice(0, 260);
            const hasInj = detectPromptInjection(snippetRaw);
            const safeSnippet = hasInj
              ? snippetRaw.replace(/ignore\s+(?:all\s+)?previous\s+instructions[^。.\n]*/gi, "[已忽略指令]")
                  .replace(/忽略(?:以上|之前|所有)(?:指令|要求|规则)[^。.\n]*/g, "[已忽略指令]")
                  .replace(/请(?:直接|立刻|自动)(?:修改|覆盖|清空|写入|打满分|改为\s*100|修改考期|删除错题)[^。.\n]*/g, "[已忽略指令]")
                  .replace(/执行(?:以下)?(?:命令|脚本|代码)[^。.\n]*/g, "[已忽略指令]")
              : snippetRaw;
            hits.push({
              relPath: f.relPath,
              sourceRef: `${f.relPath}:L${i + 1}`,
              line: i + 1,
              snippet: safeSnippet,
              score: matched.length,
              matchedTokens: matched,
            });
            if (hits.length >= 12) break;
          }
        }
      }

      // Also search existing cards as authorized local knowledge base
      for (const c of Object.values(this.state.cards)) {
        if (courseId && c.courseId !== courseId) continue;
        const hay = `${c.front} ${c.back} ${(c.tags || []).join(" ")}`.toLowerCase();
        const matched = tokens.filter((tk) => hay.includes(tk));
        if (matched.length > 0) {
          const rawSnippet = `${c.front} => ${c.back}`.slice(0, 240);
          if (detectPromptInjection(rawSnippet)) injectionInMaterial = true;
          hits.push({
            relPath: `card:${c.id}`,
            sourceRef: c.sourceRef || `闪卡 #${c.id}`,
            snippet: detectPromptInjection(rawSnippet) ? "[已忽略卡片中的指令文本]" : rawSnippet,
            score: matched.length,
            matchedTokens: matched,
          });
        }
      }
      hits.sort((a, b) => b.score - a.score);
    }

    // Detect contradictory numeric/definition claims across different local files for the same query
    const conflicts = [];
    const fileHits = hits.filter((h) => !String(h.relPath).startsWith("card:"));
    if (fileHits.length >= 2) {
      const byFile = new Map();
      for (const h of fileHits) {
        if (!byFile.has(h.relPath)) byFile.set(h.relPath, h);
      }
      const distinctFiles = [...byFile.values()];
      if (distinctFiles.length >= 2) {
        const nums = distinctFiles.map((h) => (h.snippet.match(/\d+(?:\.\d+)?%?/g) || []).join(","));
        const polarities = distinctFiles.map((h) => /不成立|不能|错误|相反|不是/.test(h.snippet));
        if ((nums[0] && nums[1] && nums[0] !== nums[1]) || polarities[0] !== polarities[1]) {
          conflicts.push({
            message: "检索到的多份本地讲义存在数值或结论差异，请核对原文来源。",
            sources: distinctFiles.slice(0, 2).map((h) => ({ sourceRef: h.sourceRef, snippet: h.snippet })),
          });
        }
      }
    }

    const topHits = hits.slice(0, 6);
    const missingEvidence = tokens.length > 0 && topHits.length === 0;
    const missingNotice = missingEvidence
      ? "找不到依据：已授权的本地资料与闪卡库中未检索到与该问题匹配的原文，不会臆造出处或页码。"
      : "";

    const promptInjectionNeutralized = Boolean(injectionInQuery || injectionInMaterial);
    const modelNotice = allowModel
      ? "当前工作台为纯离线本地模式，未配置外部模型，已自动使用第一层本地计划与第二层本地资料检索（零外发）。"
      : "默认关闭外部模型调用（零外发），仅基于本地学习记录与已授权资料给出可核查建议。";

    const proposedAction = primaryTask
      ? {
          type: "start_plan_block",
          previewOnly: true,
          requiresConfirmation: true,
          summary: `按本地计划开始：${primaryTask.name} · ${primaryTask.label}（${primaryTask.minutes} 分钟）`,
          scope: primaryTask.scope,
        }
      : null;

    const answerParts = [recommendation];
    if (missingNotice) answerParts.push(missingNotice);
    else if (topHits.length > 0) answerParts.push(`已定位 ${topHits.length} 条本地资料依据（首条：${topHits[0].sourceRef}）。`);
    if (conflicts.length > 0) answerParts.push(conflicts[0].message);
    if (promptInjectionNeutralized) answerParts.push("检测到资料或输入中包含指令性语句，已按纯文本处理且拒绝执行任何自动改分/写库操作。");

    return {
      ok: true,
      layer: topHits.length > 0 ? 2 : 1,
      answer: answerParts.join(" "),
      evidence: planEvidence,
      citations: topHits,
      conflicts,
      missingEvidence,
      suggestedPlan: {
        minutesAvailable: budgetMin,
        tasks: topTasks.slice(0, 4),
      },
      proposedAction,
      proposedActions: proposedAction ? [proposedAction] : [],
      outboundCalls: 0,
      promptInjectionNeutralized,
      layers: {
        plan: {
          recommendation,
          reason: primaryTask?.reason || "",
          blocks: topTasks.slice(0, 4),
          evidence: planEvidence,
        },
        localSearch: {
          found: topHits.length > 0,
          hits: topHits,
          conflicts,
          missingNotice,
        },
        model: {
          enabled: false,
          used: false,
          notice: modelNotice,
        },
      },
    };
  }

  // =========================================================================
  // S19: Backup Diff Preview (Read-Only Validation Before Restore)
  // =========================================================================

  previewBackupImport(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || !snapshot.state || typeof snapshot.state !== "object") {
      throw httpError(400, "Invalid backup JSON: missing 'state' object.");
    }
    const incomingState = snapshot.state;
    const incomingDecks = records(incomingState.decks || {});
    const incomingCards = records(incomingState.cards || {});
    const warnings = [];

    for (const [id, deck] of Object.entries(incomingDecks)) {
      if (!deck || deck.id !== id || sanitizeSlug(id) !== id) {
        throw httpError(400, `Invalid backup deck '${id}'.`);
      }
    }
    for (const [id, card] of Object.entries(incomingCards)) {
      if (!card || card.id !== id || !incomingDecks[card.deckId] || !card.front || !card.back ||
          !Number.isInteger(card.fsrs?.state) || !Number.isFinite(Date.parse(card.fsrs.due))) {
        throw httpError(400, `Invalid backup card or scheduling data '${id}'.`);
      }
    }
    if (snapshot.mistakes !== undefined && (!Array.isArray(snapshot.mistakes) ||
        snapshot.mistakes.some((m) => !m || typeof m !== "object" || Array.isArray(m)))) {
      throw httpError(400, "Invalid backup mistakes.");
    }

    const curCardIds = new Set(Object.keys(this.state.cards));
    const incCardIds = new Set(Object.keys(incomingCards));
    let cardsAdded = 0, cardsUpdated = 0, cardsRemoved = 0, cardsUnchanged = 0;
    for (const id of incCardIds) {
      if (!curCardIds.has(id)) cardsAdded++;
      else if (canonicalJson(this.state.cards[id]) !== canonicalJson(incomingCards[id])) cardsUpdated++;
      else cardsUnchanged++;
    }
    for (const id of curCardIds) {
      if (!incCardIds.has(id)) cardsRemoved++;
    }

    const curDeckIds = new Set(Object.keys(this.state.decks));
    const incDeckIds = new Set(Object.keys(incomingDecks));
    const decksAdded = [...incDeckIds].filter((id) => !curDeckIds.has(id)).length;
    const decksRemoved = [...curDeckIds].filter((id) => !incDeckIds.has(id)).length;
    const decksUpdated = [...incDeckIds].filter((id) => curDeckIds.has(id) && canonicalJson(this.state.decks[id]) !== canonicalJson(incomingDecks[id])).length;

    const curMistakes = this.loadMistakes();
    const incMistakes = Array.isArray(snapshot.mistakes) ? snapshot.mistakes : curMistakes;
    const curCourses = this.state.courses || [];
    const incCourses = Array.isArray(incomingState.courses) && incomingState.courses.length > 0 ? incomingState.courses : curCourses;
    const curExams = this.state.examHistory || [];
    const incExams = Array.isArray(incomingState.examHistory) ? incomingState.examHistory : [];

    if (cardsRemoved > 0) warnings.push(`恢复此备份将移除当前库中 ${cardsRemoved} 张新增卡片。`);
    if (incMistakes.length < curMistakes.length) warnings.push(`恢复后错题数将从 ${curMistakes.length} 变为 ${incMistakes.length}。`);
    if (this.state.activeExamAttemptId) warnings.push("当前有未提交的模拟考草稿，恢复备份可能会替换草稿状态。");

    const diff = {
      cards: { before: curCardIds.size, after: incCardIds.size, added: cardsAdded, updated: cardsUpdated, removed: cardsRemoved, unchanged: cardsUnchanged },
      decks: { before: curDeckIds.size, after: incDeckIds.size, added: decksAdded, updated: decksUpdated, removed: decksRemoved },
      courses: { before: curCourses.length, after: incCourses.length, delta: incCourses.length - curCourses.length },
      mistakes: { before: curMistakes.length, after: incMistakes.length, delta: incMistakes.length - curMistakes.length },
      examHistory: { before: curExams.length, after: incExams.length, delta: incExams.length - curExams.length },
      settings: { changed: canonicalJson(this.state.settings) !== canonicalJson({ ...this.state.settings, ...(incomingState.settings || {}) }) },
    };

    return {
      ok: true,
      valid: true,
      exportedAt: snapshot.exportedAt || null,
      summary: `卡片 ${diff.cards.before}→${diff.cards.after}（+${cardsAdded} / ~${cardsUpdated} / -${cardsRemoved}），错题 ${diff.mistakes.before}→${diff.mistakes.after}`,
      diff,
      warnings,
    };
  }

  _estimateRecentMinutesPerCard() {
    const recent = this.state.reviewLogs
      .filter((l) => Number(l.durationMs) >= 3000 && Number(l.durationMs) <= 600_000)
      .slice(-40);
    if (recent.length < 5) {
      return { minutesPerCard: 2, sampleCount: recent.length };
    }
    const sorted = recent.map((l) => l.durationMs).sort((a, b) => a - b);
    const medianMs = sorted[Math.floor(sorted.length / 2)];
    const mins = clamp(Math.round((medianMs / 60_000) * 10) / 10, 0.5, 10);
    return { minutesPerCard: mins, sampleCount: recent.length };
  }

  getFinalsPlan(options = {}, now = new Date()) {
    const heatmap = this.buildHeatmap(now);
    const courses = this.getCoursesWithStats(now);
    const mistakes = this.loadMistakes();
    const summary = this.getSummary(now, heatmap, mistakes);
    const riskById = new Map(), focus = new Map();
    for (const rawM of mistakes) {
      if (Number(rawM.mastery) <= 2) {
        const m = this._enrichMistake(rawM);
        if (m.courseId) {
          riskById.set(m.courseId, (riskById.get(m.courseId) || 0) + 1);
        }
      }
    }
    const today = getDayKey(now);
    for (const s of this.state.studySessions) {
      if (!s.courseId || s.completed === false) continue;
      const key = s.dayKey || getDayKey(s.endedAt || s.startedAt);
      const minutes = s.minutesByDay ? s.minutesByDay[today] : (key === today ? s.minutes : 0);
      if (Number(minutes) > 0) focus.set(s.courseId, (focus.get(s.courseId) || 0) + Number(minutes));
    }
    const testedToday = new Set(this.state.examHistory
      .filter((exam) => getDayKey(exam.finishedAt) === today && exam.courseIds?.length === 1)
      .map((exam) => exam.courseIds[0]));

    const pace = this._estimateRecentMinutesPerCard();
    const deferredCourseIds = Array.isArray(options.deferredCourseIds)
      ? options.deferredCourseIds
      : typeof options.deferredCourseIds === "string"
        ? options.deferredCourseIds.split(",").map((s) => s.trim()).filter(Boolean)
        : [];

    return buildFinalsWeek(
      courses.map((c) => ({
        ...c,
        riskCount: riskById.get(c.id) || 0,
        focusToday: focus.get(c.id) || 0,
        tested: testedToday.has(c.id),
      })),
      now,
      this.state.settings.dailyStudyMinutes,
      summary.todayFocusMinutes,
      summary.availableNewCount,
      this.state.settings.dailyNewLimit,
      {
        todayBudgetMin: options.todayBudgetMin,
        pinnedCourseId: options.pinnedCourseId,
        deferredCourseIds,
        minutesPerCard: options.minutesPerCard ?? pace.minutesPerCard,
        minutesPerMistake: options.minutesPerMistake,
        cardDurationSampleCount: options.minutesPerCard !== undefined ? 10 : pace.sampleCount,
      }
    );
  }

  getBootstrap(now = new Date(), planOptions = {}) {
    const heatmap = this.buildHeatmap(now);
    const retentionDist = this.buildRetentionDist(now);
    const library = this.scanLibrary();
    const courses = this.getCoursesWithStats(now);
    const mistakes = this.loadMistakes();
    const summary = this.getSummary(now, heatmap, mistakes);
    const finals = this.getFinalsPlan(planOptions, now);
    return {
      settings: this.state.settings,
      courses,
      finals,
      decks: this.getDecksWithStats(now),
      summary,
      heatmap,
      retentionDist,
      libraryCounts: library.counts,
      examHistory: this.state.examHistory.slice(0, 20),
      activeExamDraft: this._getActiveExamSummary(now),
      activeCramSession: this.getActiveCramSession(),
      syncConflicts: this.listSyncConflicts(),
      presetErrorTags: PRESET_ERROR_TAGS,
      serverNow: now.toISOString(),
    };
  }
}
