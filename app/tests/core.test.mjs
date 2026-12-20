import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CardState,
  DEFAULT_WEIGHTS,
  FSRS5_DECAY,
  FSRS5_FACTOR,
  Rating,
  createEmptyFsrsState,
  getFuzzRange,
  getDaysUntilExam,
  initDifficulty,
  initStability,
  nextDifficulty,
  nextForgetStability,
  nextInterval,
  nextRecallStability,
  previewRatings,
  retrievability,
  scheduleCard,
  shortTermStability,
} from "../lib/fsrs.mjs";
import {
  exportDeckToAnkiTsv,
  exportDeckToJson,
  exportDeckToOfflineHtml,
  extractClozeAnswers,
  extractLectureMaterial,
  generateCardId,
  parseAnkiTsv,
  parseDeckJson,
  parseLegacyDeckHtml,
  parseMarkdownCards,
  revealClozeText,
} from "../lib/parsers.mjs";
import { withStudyLock, writeBatch } from "../lib/study-files.mjs";
import { StudyStore, safeResolveInside, getDayKey, createDefaultCourses, inferCourseId } from "../lib/store.mjs";
import { renderRichContent } from "../public/js/render.js";
import { requiredScore } from "../public/js/views/finals.js";
import { createStudyServer } from "../server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..");
const REAL_STUDY_ROOT = path.resolve(APP_DIR, "..");
const REAL_TSV_PATH = path.join(REAL_STUDY_ROOT, "flashcards", "AI-专业期末核心公式速刷卡.tsv");
const REAL_DECK_JSON_PATH = path.join(REAL_STUDY_ROOT, "flashcards", "AI-专业期末核心公式速刷卡.deck.json");
const REAL_BAT_PATH = path.join(REAL_STUDY_ROOT, "启动AI期末冲刺工作台.bat");
const REAL_ICO_PATH = path.join(APP_DIR, "assets", "study-hub.ico");

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      Host: `127.0.0.1:${port}`,
      ...headers,
    };
    if (payload !== null && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON body
          }
          resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ============================================================================
// 1. FSRS-5 Mathematical & Behavioral Unit Tests
// ============================================================================
describe("FSRS-5 Engine (app/lib/fsrs.mjs)", () => {
  test("constants and forgetting curve exactness R(S, S) = 0.90", () => {
    assert.equal(DEFAULT_WEIGHTS.length, 19);
    assert.equal(FSRS5_DECAY, -0.5);
    assert.ok(Math.abs(FSRS5_FACTOR - 19 / 81) < 1e-15);

    for (const s of [0.5, 3.173, 15.69105, 100]) {
      assert.ok(Math.abs(retrievability(s, s) - 0.9) < 1e-12);
      assert.equal(retrievability(0, s), 1);
    }

    assert.equal(nextInterval(10, 0.9, 365, null, { enableFuzz: false }), 10);
    assert.equal(nextInterval(30, 0.9, 365, null, { enableFuzz: false }), 30);
  });

  test("exact initStability, initDifficulty, nextDifficulty (linear damping + mean reversion)", () => {
    assert.equal(initStability(Rating.Again), DEFAULT_WEIGHTS[0]);
    assert.equal(initStability(Rating.Hard), DEFAULT_WEIGHTS[1]);
    assert.equal(initStability(Rating.Good), DEFAULT_WEIGHTS[2]);
    assert.equal(initStability(Rating.Easy), DEFAULT_WEIGHTS[3]);

    const expectedD0Good = DEFAULT_WEIGHTS[4] - Math.exp(DEFAULT_WEIGHTS[5] * 2) + 1;
    assert.ok(Math.abs(initDifficulty(Rating.Good) - expectedD0Good) < 1e-12);

    const d = 5.5;
    const g = Rating.Again; // deltaD = -w6 * (1 - 3) = +2*w6
    const deltaD = -DEFAULT_WEIGHTS[6] * (g - 3);
    const damped = d + deltaD * ((10 - d) / 9);
    const d0Easy = initDifficulty(Rating.Easy);
    const expectedNextD = DEFAULT_WEIGHTS[7] * d0Easy + (1 - DEFAULT_WEIGHTS[7]) * damped;
    assert.ok(Math.abs(nextDifficulty(d, g) - expectedNextD) < 1e-12);
  });

  test("shortTermStability, nextRecallStability, nextForgetStability match FSRS-5 formulas", () => {
    const s = 10;
    const d = 5;
    const r = 0.85;

    const stGood = shortTermStability(s, Rating.Good);
    assert.ok(Math.abs(stGood - s * Math.exp(DEFAULT_WEIGHTS[17] * DEFAULT_WEIGHTS[18])) < 1e-12);

    const srGood = nextRecallStability(d, s, r, Rating.Good);
    const srHard = nextRecallStability(d, s, r, Rating.Hard);
    const srEasy = nextRecallStability(d, s, r, Rating.Easy);
    assert.ok(srHard < srGood && srGood < srEasy, "Expected Hard < Good < Easy recall stability");
    assert.ok(srGood > s, "Successful recall stability must grow");

    const sf = nextForgetStability(d, s, r);
    assert.ok(sf >= 0.1 && sf < s, "Lapse stability must drop below prior stability");
  });

  test("piecewise fuzzing stays within FSRS-5 bounds and can be disabled", () => {
    const base = nextInterval(30, 0.9, 365, null, { enableFuzz: false });
    assert.equal(base, 30);
    const { min, max } = getFuzzRange(30, 365);
    assert.ok(min < 30 && max > 30);

    for (const rngVal of [0, 0.25, 0.5, 0.99]) {
      const fuzzed = nextInterval(30, 0.9, 365, null, { enableFuzz: true, rng: () => rngVal });
      assert.ok(fuzzed >= min && fuzzed <= max, `Fuzzed ${fuzzed} out of [${min}, ${max}]`);
    }
  });

  test("learning steps, monotonic previewRatings, and Leech detection", () => {
    const t0 = new Date("2026-12-20T08:00:00.000Z");
    const settings = { enableFuzz: false, leechThreshold: 3, examCrunchMode: false };
    let card = { id: "card_test_1", fsrs: createEmptyFsrsState(t0) };

    const pNew = previewRatings(card, t0, settings);
    assert.equal(pNew[1].intervalMinutes, 1);
    assert.equal(pNew[2].intervalMinutes, 5);
    assert.equal(pNew[3].intervalMinutes, 10);
    assert.equal(pNew[4].nextState, CardState.Review);
    assert.ok(pNew[4].intervalDays >= 15);

    // New -> Good (Learning +10 min)
    card = scheduleCard(card, Rating.Good, t0, settings).card;
    assert.equal(card.fsrs.state, CardState.Learning);
    assert.equal(card.fsrs.reps, 1);

    // Learning -> Good (graduates to Review)
    const t1 = new Date(t0.getTime() + 10 * 60 * 1000);
    card = scheduleCard(card, Rating.Good, t1, settings).card;
    assert.equal(card.fsrs.state, CardState.Review);
    assert.ok(card.fsrs.scheduledDays >= 1);

    // Review monotonic previews
    const t2 = new Date(t1.getTime() + card.fsrs.scheduledDays * 86400_000);
    const pRev = previewRatings(card, t2, settings);
    assert.equal(pRev[1].nextState, CardState.Relearning);
    assert.ok(pRev[2].intervalDays <= pRev[3].intervalDays);
    assert.ok(pRev[3].intervalDays < pRev[4].intervalDays);

    // Trigger 3 lapses -> Leech flag becomes true
    let curTime = t2;
    for (let i = 0; i < 3; i++) {
      card = scheduleCard(card, Rating.Again, curTime, settings).card;
      assert.equal(card.fsrs.state, CardState.Relearning);
      curTime = new Date(curTime.getTime() + 5 * 60 * 1000);
      if (i < 2) {
        assert.equal(card.fsrs.leech, false);
        card = scheduleCard(card, Rating.Good, curTime, settings).card;
        curTime = new Date(curTime.getTime() + Math.max(1, card.fsrs.scheduledDays) * 86400_000);
      }
    }
    assert.equal(card.fsrs.lapses, 3);
    assert.equal(card.fsrs.leech, true);
  });

  test("Exam-Date Crunch Cap prevents due date overshooting examDate - 1d", () => {
    const now = new Date("2026-12-20T08:00:00.000Z");
    const highStabilityCard = {
      id: "card_crunch",
      fsrs: {
        state: CardState.Review,
        due: now.toISOString(),
        stability: 45,
        difficulty: 4.0,
        elapsedDays: 20,
        scheduledDays: 20,
        reps: 5,
        lapses: 0,
        lastReview: new Date(now.getTime() - 20 * 86400_000).toISOString(),
        leech: false,
      },
    };

    // Uncapped interval would be >> 45 days
    const uncapped = previewRatings(highStabilityCard, now, { enableFuzz: false, examCrunchMode: false }, "2026-12-25");
    assert.ok(uncapped[3].intervalDays > 45);

    // With exam in 5 days (2026-12-25), cap <= floor(5 * 0.6) = 3 days (due 2026-12-23 <= examDate - 1d = 2026-12-24)
    const capped5 = previewRatings(highStabilityCard, now, { enableFuzz: false, examCrunchMode: true }, "2026-12-25");
    assert.equal(capped5[3].crunchApplied, true);
    assert.ok(capped5[3].intervalDays <= 3, `Expected <= 3d, got ${capped5[3].intervalDays}`);
    assert.ok(capped5[4].intervalDays <= 3, `Expected Easy <= 3d, got ${capped5[4].intervalDays}`);
    assert.ok(capped5[4].due.slice(0, 10) <= "2026-12-24");

    // With exam in 2 days (2026-12-22), cap = 1 day (due 2026-12-21 === examDate - 1d)
    const capped2 = scheduleCard(
      highStabilityCard,
      Rating.Easy,
      now,
      { enableFuzz: false, examCrunchMode: true },
      "2026-12-22"
    );
    assert.equal(capped2.fsrs.scheduledDays, 1);
    assert.equal(capped2.fsrs.due.slice(0, 10), "2026-12-21");
  });
});

// ============================================================================
// 2. Parsers, Exporters & Lecture Material Extractor Tests
// ============================================================================
describe("Parsers, Exporters & Lecture Extractor (app/lib/parsers.mjs)", () => {
  test("deterministic card ID matches sha1(deckId + \\0 + front)", () => {
    const expected = `card_${createHash("sha1").update("ml-deck\0What is SVM?").digest("hex").slice(0, 10)}`;
    assert.equal(generateCardId("ml-deck", "What is SVM?"), expected);
    assert.equal(generateCardId("ml-deck", "  What is SVM?  "), expected);
  });

  test("Anki TSV parser handles 2.1.54+ headers, 2-col TSV, and real 18-card TSV", () => {
    const ankiTsv = [
      "#separator:tab",
      "#html:true",
      "#deck:机器学习::核方法",
      "#tags column:3",
      "SVM 目标函数？\t$\\min \\frac{1}{2}\\|w\\|^2$<br>约束 $y_i(w^Tx_i+b)\\ge 1$\tSVM 凸优化",
      "无标签两列题\t纯答案内容",
    ].join("\n");

    const parsed = parseAnkiTsv(ankiTsv, { deckId: "kernel-methods" });
    assert.equal(parsed.course, "机器学习");
    assert.equal(parsed.deckName, "核方法");
    assert.equal(parsed.cards.length, 2);
    assert.ok(parsed.cards[0].back.includes("\n约束"));
    assert.deepEqual(parsed.cards[0].tags, ["SVM", "凸优化"]);
    assert.equal(parsed.cards[1].front, "无标签两列题");

    if (existsSync(REAL_TSV_PATH)) {
      const realParsed = parseAnkiTsv(readFileSync(REAL_TSV_PATH, "utf8"), {
        deckId: "AI-专业期末核心公式速刷卡",
      });
      assert.ok(realParsed.cards.length >= 18, `Expected >=18 cards from real TSV, got ${realParsed.cards.length}`);
    }
  });

  test("Markdown quick authoring parses Q::A, bidirectional :::, cloze, ---, steps, tags", () => {
    const md = [
      "L1 正则化几何直觉 :: 菱形约束域易在坐标轴产生稀疏解 #机器学习 #正则化",
      "MLE ::: 极大似然估计 $\\arg\\max_\\theta P(D|\\theta)$ #概率统计",
      "---",
      "Transformer 注意力需除以 {{c1::$\\sqrt{d_k}$::方差缩放}} 以避免 ==Softmax 饱和== #深度学习",
      "Hint: 思考点积方差随维度的变化",
      "---",
      "推导 Softmax 交叉熵梯度 :: $\\frac{\\partial L}{\\partial z_i} = p_i - y_i$",
      "Step: 写出 $L = -\\sum_j y_j \\ln p_j$",
      "推导: 对 $z_i$ 求链式偏导并化简 $\\sum_j y_j = 1$",
      "Tags: 深度学习, 反向传播",
    ].join("\n");

    const cards = parseMarkdownCards(md, { deckId: "quick-test" });
    assert.equal(cards.length, 5); // 1 Q::A + 2 bidirectional + 1 cloze + 1 derivation
    assert.equal(cards[0].cardType, "basic");
    assert.deepEqual(cards[0].tags, ["机器学习", "正则化"]);
    assert.equal(cards[1].front, "MLE");
    assert.equal(cards[2].back, "MLE");

    const cloze = cards[3];
    assert.equal(cloze.cardType, "cloze");
    assert.equal(cloze.hint, "思考点积方差随维度的变化");
    assert.ok(cloze.back.includes("$\\sqrt{d_k}$"));

    const deriv = cards[4];
    assert.equal(deriv.cardType, "derivation");
    assert.equal(deriv.steps.length, 2);
    assert.ok(deriv.tags.includes("反向传播"));

    // Balanced-brace Cloze with nested LaTeX braces (`\frac{1}{\sqrt{d_k}}`, `\sqrt{\sum_{i=k+1}^{r}\sigma_i^2}`)
    const nested =
      "误差为 {{c1::$\\sqrt{\\sum_{i=k+1}^{r}\\sigma_i^2}$::截断尾项}} 且缩放 {{c2::\\frac{1}{\\sqrt{d_k}}}}";
    const answers = extractClozeAnswers(nested);
    assert.deepEqual(answers, ["$\\sqrt{\\sum_{i=k+1}^{r}\\sigma_i^2}$", "\\frac{1}{\\sqrt{d_k}}"]);
    assert.ok(revealClozeText(nested).includes("**$\\sqrt{\\sum_{i=k+1}^{r}\\sigma_i^2}$**"));
  });

  test("24-card pre-seeded .deck.json IDs align 100% with deterministic generateCardId", () => {
    if (!existsSync(REAL_DECK_JSON_PATH)) return;
    const parsed = parseDeckJson(readFileSync(REAL_DECK_JSON_PATH, "utf8"), {
      deckId: "AI-专业期末核心公式速刷卡",
    });
    assert.equal(parsed.cards.length, 24);
    for (const c of parsed.cards) {
      assert.equal(c.id, generateCardId("AI-专业期末核心公式速刷卡", c.front));
    }
  });

  test("Legacy HTML parser supports DECK = {...} and CARDS = [...]", () => {
    const legacyCardsHtml = `<title>Test Deck</title><script>const CARDS = [{"front":"Q1","back":"A1","tags":["T1"]}];</script>`;
    const parsed1 = parseLegacyDeckHtml(legacyCardsHtml, { deckId: "legacy-1" });
    assert.equal(parsed1.cards.length, 1);
    assert.equal(parsed1.cards[0].front, "Q1");

    const legacyDeckHtml = `<script>const DECK = {"deckName":"D2","course":"DL","cards":[{"front":"Q2","back":"A2"}]};</script>`;
    const parsed2 = parseLegacyDeckHtml(legacyDeckHtml, { deckId: "legacy-2" });
    assert.equal(parsed2.deckName, "D2");
    assert.equal(parsed2.cards.length, 1);
  });

  test("Deck exporters produce Anki 2.1.54+ TSV, .deck.json, and 0-CDN offline HTML", () => {
    const deck = { id: "dl-core", deckName: "深度学习核心", course: "深度学习" };
    const cards = [
      {
        id: generateCardId("dl-core", "Attention?"),
        cardType: "derivation",
        front: "Attention?",
        back: "$$\\text{Attention}(Q,K,V)$$",
        hint: "Scaled",
        steps: ["Compute $QK^T$", "Divide by $\\sqrt{d_k}$"],
        tags: ["Transformer"],
      },
    ];

    const tsv = exportDeckToAnkiTsv(deck, cards);
    assert.ok(tsv.startsWith("#separator:tab\n#html:true\n#deck:深度学习::深度学习核心\n#tags column:3\n"));

    const jsonObj = exportDeckToJson(deck, cards);
    assert.equal(jsonObj.schemaVersion, 1);
    assert.equal(parseDeckJson(jsonObj).cards[0].steps.length, 2);

    const html = exportDeckToOfflineHtml(deck, cards);
    assert.ok(html.includes("../app/vendor/katex/katex.min.js"));
    assert.ok(html.includes("../app/vendor/katex/katex.min.css"));
    assert.equal(/https?:\/\/cdn\.jsdelivr\.net/i.test(html), false);
    assert.equal(/https:\/\//i.test(html), false);
  });

  test("extractLectureMaterial parses .md, .ipynb, and .docx via py -3", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ai-study-extract-test-"));
    try {
      // 1. Markdown lecture note
      const mdContent = [
        "# 第三章 变分自编码器 (VAE)",
        "核心目标函数为最大化证据下界 ELBO：",
        "$$\\mathcal{L}(\\theta,\\phi;x) = \\mathbb{E}_{q_\\phi(z|x)}[\\log p_\\theta(x|z)] - D_{KL}(q_\\phi(z|x) \\| p(z))$$",
        "重参数化技巧：$z = \\mu + \\sigma \\odot \\epsilon, \\epsilon \\sim \\mathcal{N}(0, I)$。",
        "## 关键性质",
        "KL 散度 :: 衡量近似后验与先验的差异 #生成模型",
      ].join("\n");
      const mdRes = await extractLectureMaterial({
        fileName: "vae-notes.md",
        contentBase64: Buffer.from(mdContent, "utf8").toString("base64"),
      });
      assert.equal(mdRes.ok, true);
      assert.ok(mdRes.outline.length >= 2);
      assert.ok(mdRes.formulas.length >= 2);
      assert.ok(mdRes.candidateCards.length >= 2);

      // 2. Jupyter Notebook (.ipynb)
      const nbPath = path.join(tmpDir, "demo.ipynb");
      writeFileSync(
        nbPath,
        JSON.stringify({
          cells: [
            { cell_type: "markdown", source: ["# Backprop\n", "$$\\nabla_w L = X^T(Xw - y)$$"] },
            { cell_type: "code", source: ["import numpy as np\n", "print('ok')"] },
          ],
        }),
        "utf8"
      );
      const nbRes = await extractLectureMaterial({ filePath: nbPath });
      assert.equal(nbRes.format, "ipynb");
      assert.equal(nbRes.meta.cells, 2);
      assert.ok(nbRes.formulas.length >= 1);

      // 3. Real .docx via py -3 (if python-docx is available)
      const docxPath = path.join(tmpDir, "lecture.docx");
      execFileSync(
        process.platform === "win32" ? "py" : "python3",
        [
          ...(process.platform === "win32" ? ["-3"] : []),
          "-c",
          "import sys, docx; d = docx.Document(); d.add_paragraph('Bellman Equation: $V^*(s) = \\\\max_a Q^*(s,a)$'); d.save(sys.argv[1])",
          docxPath,
        ],
        { windowsHide: true }
      );
      const docxRes = await extractLectureMaterial({ filePath: docxPath });
      assert.equal(docxRes.ok, true);
      assert.equal(docxRes.format, "docx");
      assert.ok(docxRes.content.includes("Bellman Equation"));
      assert.ok(docxRes.formulas.length >= 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 3. Isolated HTTP Server, Store Sync, Mistakes, Mock Exam & Security Tests
// ============================================================================
describe("StudyStore & Local HTTP Server Integration (isolated temp root)", () => {
  let tmpRoot;
  let tmpMemoryPath;
  let instance;
  let port;

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "ai-study-core-test-"));
    tmpMemoryPath = path.join(tmpRoot, "isolated-memory.jsonl");
    writeFileSync(tmpMemoryPath, "", "utf8"); // start 0-byte like real memory.jsonl

    mkdirSync(path.join(tmpRoot, "flashcards"), { recursive: true });
    mkdirSync(path.join(tmpRoot, "courses"), { recursive: true });
    mkdirSync(path.join(tmpRoot, "papers"), { recursive: true });
    mkdirSync(path.join(tmpRoot, "visuals"), { recursive: true });

    // Seed with real .deck.json + .tsv if present, else synthetic TSV
    if (existsSync(REAL_DECK_JSON_PATH)) {
      copyFileSync(REAL_DECK_JSON_PATH, path.join(tmpRoot, "flashcards", "AI-专业期末核心公式速刷卡.deck.json"));
    }
    if (existsSync(REAL_TSV_PATH)) {
      copyFileSync(REAL_TSV_PATH, path.join(tmpRoot, "flashcards", "AI-专业期末核心公式速刷卡.tsv"));
    } else {
      writeFileSync(
        path.join(tmpRoot, "flashcards", "AI-专业期末核心公式速刷卡.tsv"),
        "Q1 $\\sqrt{d_k}$\tA1\t深度学习 Transformer\nQ2 SVM\tA2\t机器学习 SVM\n",
        "utf8"
      );
    }

    writeFileSync(path.join(tmpRoot, "courses", "ml-note.md"), "# 机器学习重点\n\n$$L(w)=\\|Xw-y\\|_2^2$$\n", "utf8");

    instance = createStudyServer({
      studyRoot: tmpRoot,
      memoryPath: tmpMemoryPath,
      port: 0,
      host: "127.0.0.1",
      disableShell: true,
    });
    const started = await instance.start();
    port = started.port;
  });

  after(async () => {
    if (instance) await instance.stop();
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("health, static vendor KaTeX, woff2 font, favicon.ico, and bootstrap", async () => {
    const health = await rawHttpRequest({ port, reqPath: "/api/health" });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, "ai-study-workbench");
    assert.equal(health.json.katexOffline, true);
    assert.equal(health.json.studyRoot, tmpRoot);

    const katexJs = await rawHttpRequest({ port, reqPath: "/vendor/katex/katex.min.js" });
    assert.equal(katexJs.status, 200);
    assert.match(katexJs.headers["content-type"], /javascript/);
    assert.ok(katexJs.buffer.length > 100_000);

    const fontRes = await rawHttpRequest({ port, reqPath: "/vendor/katex/fonts/KaTeX_Main-Regular.woff2" });
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers["content-type"], "font/woff2");

    const fav = await rawHttpRequest({ port, reqPath: "/favicon.ico" });
    assert.equal(fav.status, 200);
    assert.equal(fav.headers["content-type"], "image/x-icon");
    assert.equal(fav.buffer.readUInt16LE(2), 1); // ICO type
    assert.equal(fav.buffer.readUInt16LE(4), 6); // 6 sizes

    const boot = await rawHttpRequest({ port, reqPath: "/api/bootstrap" });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.ok, true);
    assert.equal(boot.json.courses.length, 6);
    assert.equal(boot.json.heatmap.days.length, 168);
    assert.equal(boot.json.heatmap.forecast.length, 14);
    assert.ok(boot.json.summary.totalCards >= (existsSync(REAL_DECK_JSON_PATH) ? 24 : 2));

    // Regression: all 6 AI courses must receive their proper cards from the multi-course pre-seeded deck
    const multiCourseHint = "人工智能专业核心课（ML/DL/概率/最优化/RL/搜索）";
    const defaultCourses = createDefaultCourses();
    assert.equal(inferCourseId(["线性代数", "降维"], multiCourseHint, defaultCourses), "linalg");
    assert.equal(inferCourseId(["矩阵论", "线性代数", "SVD"], multiCourseHint, defaultCourses), "linalg");
    assert.equal(inferCourseId(["最优化", "梯度下降", "收敛率"], multiCourseHint, defaultCourses), "opt");
    assert.equal(inferCourseId(["强化学习", "MDP"], multiCourseHint, defaultCourses), "rl");
    assert.equal(inferCourseId(["人工智能导论", "启发式搜索"], multiCourseHint, defaultCourses), "rl");
    assert.equal(inferCourseId(["强化学习", "TD学习", "Q-Learning"], multiCourseHint, defaultCourses), "rl");
    if (existsSync(REAL_DECK_JSON_PATH)) {
      const countsByCourse = Object.fromEntries(boot.json.courses.map((c) => [c.id, c.totalCards]));
      for (const cid of ["ml", "dl", "prob", "linalg", "opt", "rl"]) {
        assert.ok(countsByCourse[cid] > 0, `Expected course '${cid}' to have >0 cards, got ${countsByCourse[cid]}`);
      }
      assert.deepEqual(countsByCourse, { ml: 7, dl: 5, prob: 4, linalg: 2, opt: 2, rl: 4 });
    }

    const indexPage = await rawHttpRequest({ port, reqPath: "/" });
    assert.equal(indexPage.status, 200);
    assert.match(indexPage.headers["content-type"], /text\/html/);
    assert.ok(indexPage.headers["content-security-policy"]?.includes("default-src 'self'"));
  });

  test("FSRS-5 queue -> review -> undo round-trip + sync preserves FSRS state", async () => {
    const q1 = await rawHttpRequest({ port, reqPath: "/api/study/queue?mode=fsrs&limit=10" });
    assert.equal(q1.status, 200);
    assert.ok(q1.json.queue.length >= 2);
    const firstCard = q1.json.queue[0];
    assert.ok(firstCard.preview["1"] && firstCard.preview["2"] && firstCard.preview["3"] && firstCard.preview["4"]);

    const rev = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/study/review",
      headers: { "Content-Type": "application/json" },
      body: { cardId: firstCard.id, rating: 4, durationMs: 4200, mode: "fsrs" },
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.ok, true);
    assert.equal(rev.json.card.fsrs.state, CardState.Review);
    assert.equal(rev.json.card.fsrs.reps, 1);
    assert.ok(rev.json.undoToken);

    // Syncing flashcards again must NOT wipe FSRS state!
    const syncRes = await rawHttpRequest({ port, method: "POST", reqPath: "/api/sync" });
    assert.equal(syncRes.status, 200);
    assert.equal(instance.store.state.cards[firstCard.id].fsrs.reps, 1);

    // Undo restores exact prior New state & removes reviewLog
    const undo = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/study/undo",
      headers: { "Content-Type": "application/json" },
      body: { undoToken: rev.json.undoToken },
    });
    assert.equal(undo.status, 200);
    assert.equal(undo.json.card.fsrs.state, CardState.New);
    assert.equal(undo.json.card.fsrs.reps, 0);
    assert.equal(instance.store.state.reviewLogs.length, 0);
  });

  test("Markdown card creation, deck export, and cards CRUD", async () => {
    const created = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/cards",
      headers: { "Content-Type": "application/json" },
      body: {
        deckId: "速写测试牌组",
        courseId: "opt",
        rawMarkdown: "KKT 互补松弛条件 :: $\\lambda_i g_i(x^*) = 0$ #最优化\n---\n凸函数二阶条件 :: ==Hessian 矩阵半正定==",
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.createdCount, 2);
    assert.ok(existsSync(path.join(tmpRoot, "flashcards", "速写测试牌组.deck.json")));
    assert.ok(existsSync(path.join(tmpRoot, "flashcards", "速写测试牌组.tsv")));

    const exportedTsv = await rawHttpRequest({
      port,
      reqPath: `/api/decks/${encodeURIComponent("速写测试牌组")}/export?format=anki-tsv`,
    });
    assert.equal(exportedTsv.status, 200);
    assert.ok(exportedTsv.text.includes("#separator:tab"));

    const exportedHtml = await rawHttpRequest({
      port,
      reqPath: `/api/decks/${encodeURIComponent("速写测试牌组")}/export?format=html`,
    });
    assert.equal(exportedHtml.status, 200);
    assert.ok(exportedHtml.text.includes("../app/vendor/katex/katex.min.js"));
    assert.equal(/https:\/\/cdn\./i.test(exportedHtml.text), false);

    const targetId = created.json.cards[0].id;
    const patched = await rawHttpRequest({
      port,
      method: "PATCH",
      reqPath: `/api/cards/${encodeURIComponent(targetId)}`,
      headers: { "Content-Type": "application/json" },
      body: { suspended: true, hint: "检查乘子非负" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.card.suspended, true);

    const del = await rawHttpRequest({
      port,
      method: "DELETE",
      reqPath: `/api/cards/${encodeURIComponent(targetId)}`,
    });
    assert.equal(del.status, 200);
  });

  test("mistakes.json round-trip compatibility & mistakes/:id/to-card bidirectional link", async () => {
    const added = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/mistakes",
      headers: { "Content-Type": "application/json" },
      body: {
        course: "概率统计",
        topic: "贝叶斯公式",
        question: "已知先验和似然如何求后验？",
        myError: "漏除边缘概率归一化项",
        correctKey: "$P(A|B)=\\frac{P(B|A)P(A)}{P(B)}$",
        mastery: 1,
        tags: ["后验概率"],
        source: "manual",
      },
    });
    assert.equal(added.status, 201);
    const mistakeId = added.json.entry.id;

    // Verify disk mistakes.json is exact top-level JSON Array compatible with ai-study-mcp.mjs
    const rawArr = JSON.parse(readFileSync(path.join(tmpRoot, "mistakes.json"), "utf8"));
    assert.ok(Array.isArray(rawArr));
    assert.equal(rawArr.length, 1);
    assert.equal(rawArr[0].id, mistakeId);
    assert.equal(rawArr[0].mastery, 1);
    assert.ok(readFileSync(path.join(tmpRoot, "mistakes.md"), "utf8").includes("贝叶斯公式"));

    // Convert mistake -> FSRS flashcard
    const conv = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: `/api/mistakes/${encodeURIComponent(mistakeId)}/to-card`,
      headers: { "Content-Type": "application/json" },
      body: {},
    });
    assert.equal(conv.status, 200);
    assert.equal(conv.json.card.mistakeId, mistakeId);
    assert.equal(conv.json.mistake.cardId, conv.json.card.id);
    assert.equal(conv.json.deckId, "错题强化牌组");
  });

  test("Mock Exam generate -> submit exports wrong/partial answers to mistakes.json & updates FSRS", async () => {
    const gen = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/exam/generate",
      headers: { "Content-Type": "application/json" },
      body: { count: 3, timeLimitMin: 15, mode: "mixed", includeMistakes: false },
    });
    assert.equal(gen.status, 200);
    const qs = gen.json.exam.questions;
    assert.ok(qs.length >= 2);

    const mistakesBefore = JSON.parse(readFileSync(path.join(tmpRoot, "mistakes.json"), "utf8")).length;
    const answers = qs.map((q, idx) => ({
      cardId: q.cardId,
      course: q.course,
      topic: q.topic,
      front: q.front,
      back: q.back,
      score: idx === 0 ? 1 : idx === 1 ? 0.5 : 0,
      userAnswer: idx === 0 ? "完整推导出" : "符号写反了",
    }));

    const sub = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/exam/submit",
      headers: { "Content-Type": "application/json" },
      body: {
        title: "单元测试模拟卷",
        durationSec: 320,
        answers,
        exportWrongToMistakes: true,
        updateFsrs: true,
      },
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.json.exportedMistakes, qs.length - 1);
    const mistakesAfter = JSON.parse(readFileSync(path.join(tmpRoot, "mistakes.json"), "utf8"));
    assert.equal(mistakesAfter.length, mistakesBefore + qs.length - 1);
    assert.ok(mistakesAfter.some((m) => m.source === "mock_exam"));

    // Regression: wrong exam card must have bidirectional mistakeId link & show up immediately in onlyMistakes=1 (fsrs + cram)
    const wrongCardId = qs[qs.length - 1].cardId;
    const exportedWrongMistake = sub.json.createdMistakes.find((m) => m.cardId === wrongCardId);
    assert.ok(exportedWrongMistake, "Expected exported mistake for wrong exam card");
    assert.equal(instance.store.state.cards[wrongCardId].mistakeId, exportedWrongMistake.id);

    const qMistakesFsrs = await rawHttpRequest({
      port,
      reqPath: "/api/study/queue?mode=fsrs&onlyMistakes=1&limit=20",
    });
    assert.equal(qMistakesFsrs.status, 200);
    assert.ok(
      qMistakesFsrs.json.queue.some((c) => c.id === wrongCardId),
      "Wrong exam card (Learning +1m) must appear immediately in mode=fsrs&onlyMistakes=1 via learn-ahead window"
    );

    const qMistakesCram = await rawHttpRequest({
      port,
      reqPath: "/api/study/queue?mode=cram&onlyMistakes=1&limit=20",
    });
    assert.equal(qMistakesCram.status, 200);
    assert.ok(qMistakesCram.json.queue.some((c) => c.id === wrongCardId));

    // Regression: POST /api/mistakes with cardId links bidirectionally, and DELETE clears card.mistakeId
    const directCardId = Object.values(instance.store.state.cards).find((c) => !c.mistakeId)?.id || qs[0].cardId;
    assert.equal(instance.store.state.cards[directCardId].mistakeId, null);
    const directMistake = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/mistakes",
      headers: { "Content-Type": "application/json" },
      body: {
        course: "深度学习",
        topic: "反向传播",
        question: "直接从闪卡加入错题本",
        correctKey: "p_i - y_i",
        mastery: 1,
        cardId: directCardId,
      },
    });
    assert.equal(directMistake.status, 201);
    assert.equal(instance.store.state.cards[directCardId].mistakeId, directMistake.json.entry.id);

    const delDirect = await rawHttpRequest({
      port,
      method: "DELETE",
      reqPath: `/api/mistakes/${encodeURIComponent(directMistake.json.entry.id)}`,
    });
    assert.equal(delDirect.status, 200);
    assert.equal(instance.store.state.cards[directCardId].mistakeId, null);

    const hist = await rawHttpRequest({ port, reqPath: "/api/exam/history" });
    assert.equal(hist.status, 200);
    assert.equal(hist.json.history[0].title, "单元测试模拟卷");
  });

  test("Courses, Pomodoro sessions, Backup export/import, and Read-Only memory.jsonl", async () => {
    const patchCourse = await rawHttpRequest({
      port,
      method: "PATCH",
      reqPath: "/api/courses/dl",
      headers: { "Content-Type": "application/json" },
      body: { examDate: "2027-01-10" },
    });
    assert.equal(patchCourse.status, 200);
    assert.equal(patchCourse.json.course.examDate, "2027-01-10");

    const pomo = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/sessions",
      headers: { "Content-Type": "application/json" },
      body: { courseId: "dl", label: "Transformer 推导冲刺", minutes: 25, completed: true },
    });
    assert.equal(pomo.status, 201);
    assert.ok(pomo.json.todayFocusMinutes >= 25);

    // Read-only memory.jsonl: 0-byte case
    const memEmpty = await rawHttpRequest({ port, reqPath: "/api/memory" });
    assert.equal(memEmpty.status, 200);
    assert.equal(memEmpty.json.exists, true);
    assert.equal(memEmpty.json.bytes, 0);
    assert.deepEqual(memEmpty.json.entities, []);

    // Populated memory.jsonl with a malformed partial line -> strictly read-only
    const memLines = [
      JSON.stringify({ type: "entity", name: "Transformer", entityType: "Concept", observations: ["Self-Attention"] }),
      JSON.stringify({ type: "relation", from: "Transformer", to: "Softmax", relationType: "uses" }),
      "{corrupted-partial-json",
    ].join("\n");
    writeFileSync(tmpMemoryPath, memLines, "utf8");
    const mtimeBefore = statSync(tmpMemoryPath).mtimeMs;

    const memPop = await rawHttpRequest({ port, reqPath: "/api/memory" });
    assert.equal(memPop.status, 200);
    assert.equal(memPop.json.entities.length, 1);
    assert.equal(memPop.json.relations.length, 1);
    assert.equal(memPop.json.skippedLines, 1);
    assert.equal(statSync(tmpMemoryPath).mtimeMs, mtimeBefore);

    // Backup export + import roundtrip
    const backup = await rawHttpRequest({ port, reqPath: "/api/backup/export" });
    assert.equal(backup.status, 200);
    assert.equal(backup.json.schemaVersion, 1);
    const restored = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/backup/import",
      headers: { "Content-Type": "application/json" },
      body: backup.json,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.ok, true);
  });

  test("Library preview & /api/extract HTTP endpoints", async () => {
    const lib = await rawHttpRequest({ port, reqPath: "/api/library" });
    assert.equal(lib.status, 200);
    assert.equal(lib.json.counts.courses, 1);

    const fileRes = await rawHttpRequest({ port, reqPath: "/api/library/file?rel=courses/ml-note.md" });
    assert.equal(fileRes.status, 200);
    assert.ok(fileRes.text.includes("机器学习重点"));

    const extRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/extract",
      headers: { "Content-Type": "application/json" },
      body: { relPath: "courses/ml-note.md" },
    });
    assert.equal(extRes.status, 200);
    assert.ok(extRes.json.formulas.length >= 1);
  });

  test("local API pins port and origin, rejects cross-site requests, and isolates library previews", async () => {
    for (const headers of [
      { Host: "localhost:1" }, { Origin: "null" }, { Origin: `http://localhost:${port}` },
      { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" },
    ]) {
      const res = await rawHttpRequest({port, method:"POST", reqPath:"/api/sync", headers, body:{}});
      assert.ok([403,415].includes(res.status), JSON.stringify(headers));
    }
    const html = await rawHttpRequest({port});
    assert.match(html.headers["content-security-policy"], /script-src 'self';/);
    assert.match(html.headers["content-security-policy"], /frame-ancestors 'none'/);
    const internal = await rawHttpRequest({port, method:"POST", reqPath:"/api/extract", body:{filePath:"app/data/study_state.json"}});
    assert.equal(internal.status, 403);
    writeFileSync(path.join(tmpRoot,"visuals","preview.html"), "<p>text</p>");
    const preview = await rawHttpRequest({port, reqPath:"/api/library/file?rel=visuals/preview.html"});
    assert.match(preview.headers["content-security-policy"], /sandbox/);
    const ads = await rawHttpRequest({port, reqPath:"/api/library/file?rel=courses/ml-note.md%3Astream"});
    assert.equal(ads.status, 403);
  });

  test("Security Guards: Host check, Origin/Referer CSRF, Path Traversal, and Folder Whitelist", async () => {
    // 1. Forged Host header -> 403
    const badHost = await rawHttpRequest({
      port,
      reqPath: "/api/health",
      headers: { Host: "evil.attacker.com" },
    });
    assert.equal(badHost.status, 403);

    // 2. Cross-origin POST -> 403
    const badOrigin = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/sync",
      headers: { Origin: "http://evil.attacker.com" },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Cross-origin Referer on mutating request -> 403
    const badReferer = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/sync",
      headers: { Referer: "http://evil.attacker.com/page.html" },
    });
    assert.equal(badReferer.status, 403);

    // 4. Same-origin Origin is allowed
    const goodOrigin = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/sync",
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(goodOrigin.status, 200);

    // 5. Path traversal on /api/library/file -> 403
    const travLib = await rawHttpRequest({ port, reqPath: "/api/library/file?rel=../../Windows/win.ini" });
    assert.equal(travLib.status, 403);

    // 6. Non-whitelisted internal file via /api/library/file -> 403
    const internalState = await rawHttpRequest({ port, reqPath: "/api/library/file?rel=app/data/study_state.json" });
    assert.equal(internalState.status, 403);

    // 7. Raw traversal on /vendor/katex/../../server.mjs -> 403
    const travVendor = await rawHttpRequest({ port, reqPath: "/vendor/katex/../../server.mjs" });
    assert.equal(travVendor.status, 403);

    // 8. open-folder rejects escape, accepts whitelisted subdir
    const badFolder = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/system/open-folder",
      headers: { "Content-Type": "application/json" },
      body: { target: "../Windows" },
    });
    assert.equal(badFolder.status, 403);

    const goodFolder = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/system/open-folder",
      headers: { "Content-Type": "application/json" },
      body: { target: "flashcards", dryRun: true },
    });
    assert.equal(goodFolder.status, 200);

    // 9. /api/extract rejects absolute path outside Study root
    const badExtract = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/extract",
      headers: { "Content-Type": "application/json" },
      body: { filePath: "C:\\Windows\\win.ini" },
    });
    assert.equal(badExtract.status, 403);
  });
});

// ============================================================================
// 4. Windows Launcher (.bat CRLF, NO BOM) & Custom Multi-Size Icon Checks
// ============================================================================
describe("Windows Launcher & Icon Packaging", () => {
  test("启动AI期末冲刺工作台.bat uses strict CRLF (\\r\\n) and has NO UTF-8 BOM", () => {
    assert.ok(existsSync(REAL_BAT_PATH), "Launcher .bat must exist");
    const buf = readFileSync(REAL_BAT_PATH);
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    assert.equal(hasBom, false, ".bat MUST NOT contain UTF-8 BOM");

    let crlfCount = 0;
    let loneLfCount = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        if (i > 0 && buf[i - 1] === 0x0d) crlfCount++;
        else loneLfCount++;
      }
    }
    assert.equal(loneLfCount, 0, ".bat MUST use strict Windows CRLF line endings");
    assert.ok(crlfCount >= 10);

    const text = buf.toString("utf8");
    assert.ok(text.startsWith("@echo off\r\n"));
    assert.ok(text.includes("/api/health"));
    assert.ok(text.includes("18777"));
  });

  test("study-hub.ico is a valid 6-size (16..256px) ICO file", () => {
    assert.ok(existsSync(REAL_ICO_PATH), "study-hub.ico must exist");
    const buf = readFileSync(REAL_ICO_PATH);
    assert.equal(buf.readUInt16LE(0), 0);
    assert.equal(buf.readUInt16LE(2), 1);
    const count = buf.readUInt16LE(4);
    assert.equal(count, 6);

    const sizes = [];
    for (let i = 0; i < count; i++) {
      const w = buf[6 + i * 16] || 256;
      const h = buf[6 + i * 16 + 1] || 256;
      assert.equal(w, h);
      sizes.push(w);
    }
    assert.deepEqual(
      sizes.sort((a, b) => a - b),
      [16, 32, 48, 64, 128, 256]
    );
  });
});

test("finals plan respects local dates, recorded focus, conflicts and chapter progress", async t => {
  const opts = isolated(t);
  const st = new StudyStore(opts);
  const now = new Date(2026, 11, 31, 0, 10);
  await st.updateCourse("ml", { examDate: "2026-12-31" });
  await st.updateCourse("dl", { examDate: "2026-12-31" });
  await st.createCourse({ id: "finished", name: "考完", examDate: "2026-12-30", chapters: [{ title: "已考" }] });
  await st.addMistake({ course: "机器学习", question: "测试", correctKey: "答案", mastery: 1 });
  await st.updateSettings({ dailyStudyMinutes: 35 });
  await st.addSession({ minutes: 25 }, now);
  const plan = st.getBootstrap(now).finals;
  assert.equal(plan.focused, 10);
  assert.equal(plan.days.length, 7);
  assert.equal(plan.days[1].date, "2027-01-01");
  assert.deepEqual(plan.days[0].exams, ["机器学习", "深度学习"]);
  assert.equal(plan.days[0].tasks[0].kind, "mistakes");
  assert.equal(plan.days[0].minutes, 25);
  assert.equal(plan.days[0].shortfalls.length, 2);
  for (const [index, day] of plan.days.entries()) {
    assert.ok(day.minutes <= 35);
    assert.equal(day.tasks.reduce((n, v) => n + v.minutes, 0), day.minutes);
    assert.ok(day.tasks.every(item => item.courseId !== "finished" && (!index || !["ml","dl"].includes(item.courseId))));
  }
  await st.updateCourse("ml", { completedChapter: "ml-ch1", regularScore: 0, finalWeight: 75 });
  const restored = new StudyStore(opts);
  assert.equal(restored.getCourseById("ml").chapters[0].done, true);
  assert.equal(restored.getCourseById("ml").regularScore, 0);
  assert.equal(restored.getCourseById("ml").finalWeight, 75);
  assert.equal(restored.getBootstrap(now).finals.budget, 35);
  await restored.updateSettings({ dailyStudyMinutes: 1 });
  await restored.addSession({ minutes: 10 }, now);
  assert.equal(restored.getBootstrap(now).finals.days[0].tasks.length, 0);
});

test("same-time exams warn, late tasks stop at the exam and invalid times are rejected", async t => {
  const st = new StudyStore(isolated(t));
  for (const id of ["ml", "dl"]) {
    await st.updateCourse(id, { examDate: "2026-10-05", examTime: "09:00", examRoom: "东楼" });
  }
  await assert.rejects(st.updateCourse("ml", { examTime: "25:00" }));
  const first = st.getBootstrap(new Date(2026, 9, 5, 8, 50)).finals.days[0];
  assert.equal(first.conflicts.length, 1);
  assert.match(first.exams[0], /东楼/);
  assert.equal(first.tasks[0].minutes, 10);
  assert.ok(first.tasks.slice(1).every(t => !["ml", "dl"].includes(t.courseId)));
  const after = st.getBootstrap(new Date(2026, 9, 5, 9, 0)).finals.days[0];
  assert.ok(after.tasks.every(t => !["ml","dl"].includes(t.courseId)));
  assert.deepEqual(after.shortfalls, []);
});

test("a first exam with no deck or syllabus can start by collecting materials", async t => {
  const st = new StudyStore(isolated(t));
  const now = new Date(2026, 11, 30, 10);
  const c = await st.createCourse({ name: "大学英语", examDate: "2026-12-30" });
  const tasks = st.getBootstrap(now).finals.days.flatMap(day => day.tasks).filter(task => task.courseId === c.id);
  assert.deepEqual(tasks.map(task => task.kind), ["materials"]);
  assert.equal(st.state.reviewLogs.length, 0);
});

test("grade targets round upward and distinguish impossible and already sufficient totals", () => {
  assert.equal(requiredScore(90, 85, 60), 94);
  assert.equal(requiredScore(60, 0, 50), 120);
  assert.equal(requiredScore(60, 100, 30), 0);
  assert.equal(requiredScore(80, 50, 100), 80);
});

function isolated(t) {
  const studyRoot = mkdtempSync(path.join(os.tmpdir(), "study-regression-"));
  t.after(() => rmSync(studyRoot, { recursive: true, force: true }));
  return { studyRoot, memoryPath: path.join(studyRoot, "test-memory.jsonl") };
}

test("FSRS-5 uses local study days for all ratings, including overdue learners and lapses", () => {
  const t = new Date(2026, 11, 20, 0, 15);
  const cfg = { enableFuzz: false };
  for (const rating of [1, 2, 3, 4]) {
    const c = scheduleCard({}, 4, t, cfg).card;
    const later = new Date(2026, 11, 20, 22);
    const same = scheduleCard(c, rating, later, cfg).fsrs;
    assert.ok(Math.abs(same.stability - shortTermStability(c.fsrs.stability, rating)) < 0.00006);
    const learner = scheduleCard({}, 3, later, cfg).card;
    const next = scheduleCard(learner, rating, new Date(2026, 11, 21, 0, 1), cfg).fsrs;
    const { stability: s, difficulty: d } = learner.fsrs;
    const r = retrievability(1, s);
    const expected = rating === 1 ? nextForgetStability(d, s, r) : nextRecallStability(d, s, r, rating);
    assert.ok(Math.abs(next.stability - expected) < 0.00006);
    assert.equal(next.elapsedDays, 1);
  }
  assert.equal(getDaysUntilExam(t, "2026-12-21"), 1);
  assert.equal(getDaysUntilExam(t, "2026-02-30"), null);
  assert.equal(getDaysUntilExam(t, new Date(2026, 11, 21, 0).toISOString()), 1);
});

test("learning and relearning use every step, Hard repeats, Again resets, Easy graduates", () => {
  const cfg = { learningStepsMin: [2, 8, 25], relearningStepsMin: [3, 12], leechThreshold: 2 };
  const t = new Date(2026, 6, 1, 10);
  let card = {};
  function grade(rating, minutes, state) {
    const result = scheduleCard(card, rating, t, cfg);
    assert.equal(result.fsrs.state, state);
    if (minutes) assert.equal(result.outcome.intervalMinutes, minutes);
    card = result.card;
    t.setMinutes(t.getMinutes() + result.outcome.intervalMinutes);
  }
  grade(1, 2, 1); grade(3, 8, 1); grade(2, 8, 1); grade(3, 25, 1);
  grade(1, 2, 1); grade(4, null, 2); grade(1, 3, 3); grade(1, 3, 3);
  assert.equal(card.fsrs.lapses, 1);
  assert.equal(card.fsrs.leech, false);
  grade(3, 12, 3); grade(3, null, 2); grade(1, 3, 3);
  assert.equal(card.fsrs.leech, true);
  assert.equal(scheduleCard({}, 3, t, { learningStepsMin: [5] }).fsrs.state, CardState.Review);
});

test("DST changes preserve distinct heatmap dates, due hours and exact forecast buckets", (t) => {
  const orig = process.env.TZ;
  t.after(() => { if (orig) process.env.TZ = orig; else delete process.env.TZ; });
  process.env.TZ = "America/New_York";
  const store = new StudyStore(isolated(t));
  const now = new Date(2026, 9, 31, 23, 30);
  const card = scheduleCard({}, 4, now, { maximumInterval: 1 }).card;
  assert.equal(new Date(card.fsrs.due).getHours(), 23);
  store.state.cards.x = card;
  const forecast = store.buildHeatmap(now).forecast;
  assert.equal(forecast[1].dueCount, 1);
  assert.equal(new Set(forecast.map(f => f.date)).size, 14);
  const days = store.buildHeatmap(new Date(2026, 10, 5)).days;
  assert.equal(new Set(days.map(d => d.date)).size, 168);
  assert.equal(days[0].date, "2026-05-22");
});

test("daily quota includes only scheduled introductions, allows zero and rejects stale submissions", async (t) => {
  const st = new StudyStore(isolated(t));
  const { cards: [a, b] } = await st.addCards({ cards: [{ front: "a", back: "1" }, { front: "b", back: "2" }] });
  const now = new Date(2026, 9, 1, 23, 58);
  await st.updateSettings({ dailyNewLimit: 0 });
  assert.equal(st.getStudyQueue({}, now).totalNew, 0);
  await st.updateSettings({ dailyNewLimit: 1, learnAheadMin: 0 });
  await st.reviewCard({ cardId: a.id, rating: 4, mode: "cram", affectFsrs: "false" }, now);
  assert.equal(st.state.cards[a.id].fsrs.reps, 0);
  await st.reviewCard({ cardId: a.id, rating: 3, expectedReps: 0 }, now);
  assert.equal(st.getStudyQueue({}, now).count, 0);
  await assert.rejects(st.reviewCard({ cardId: b.id, rating: 3 }, now), { statusCode: 409 });
  await assert.rejects(st.reviewCard({ cardId: a.id, rating: 3, expectedReps: 0 }, now), { statusCode: 409 });
  await st.updateSettings({ learnAheadMin: 10 });
  assert.equal(st.getStudyQueue({}, now).queue[0].id, a.id);
  assert.equal(st.getStudyQueue({}, new Date(2026, 9, 2)).queue[0].id, b.id);
});

test("persistent LIFO undo rejects unknown, repeated and out-of-order tokens across stores", async (t) => {
  const opts = isolated(t);
  const st = new StudyStore(opts);
  const { card: { id: cardId } } = await st.addCards({ front: "x", back: "y" });
  const other = new StudyStore(opts);
  const a = await st.reviewCard({ cardId, rating: 3 });
  const b = await other.reviewCard({ cardId, rating: 4 });
  const refreshed = new StudyStore(opts);
  assert.equal(refreshed.state.cards[cardId].fsrs.reps, 2);
  for (const token of ["stale", a.undoToken]) {
    await assert.rejects(refreshed.undoLastReview(token), { statusCode: 409 });
  }
  await refreshed.undoLastReview(b.undoToken);
  await assert.rejects(other.undoLastReview(b.undoToken), { statusCode: 409 });
  await st.undoLastReview(a.undoToken);
  assert.equal(st.state.reviewLogs.length, 0);
  assert.equal(st.state.cards[cardId].fsrs.reps, 0);
});

test("invalid JSON is preserved, UTF-8 BOM accepted and memory skips broken records read-only", async (t) => {
  const opts = isolated(t);
  const st = new StudyStore(opts);
  writeFileSync(opts.memoryPath, '\ufeff{"type":"entity","name":"SVM"}\r\nnull\n{"type":');
  const stamp = statSync(opts.memoryPath).mtimeMs;
  assert.equal(st.readMemoryGraph().skippedLines, 2);
  assert.equal(statSync(opts.memoryPath).mtimeMs, stamp);
  writeFileSync(st.mistakesJsonPath, '\ufeff[{"id":"legacy","question":"q","mastery":3}]');
  assert.equal(st.loadMistakes().length, 1);
  writeFileSync(st.mistakesJsonPath, '{}');
  await assert.rejects(st.addMistake({question:"x", correctKey:"y"}));
  assert.equal(readFileSync(st.mistakesJsonPath, "utf8"), "{}");
  writeFileSync(st.mistakesJsonPath, '[]');
  writeFileSync(st.statePath, '{"cards":');
  assert.throws(() => new StudyStore(opts));
  assert.equal(readFileSync(st.statePath, "utf8"), '{"cards":');
});

test("nested LaTeX clozes preserve ordering, equals signs and the first top-level hint separator", () => {
  const text = String.raw`==$y=x^2$== {{C2::$\frac{\text{a::b}}{\sqrt{d_k}}$::提示::细节}} {{3::A}}`;
  assert.deepEqual(extractClozeAnswers(text), ["$y=x^2$", String.raw`$\frac{\text{a::b}}{\sqrt{d_k}}$`, "A"]);
  const html = renderRichContent(text, { clozeMode: "front" });
  assert.equal(html.match(/data-cloze="toggle"/g).length, 3);
  assert.match(html, /提示::细节/);
  assert.ok(html.includes("$y=x^2$"));
  assert.equal(renderRichContent(text, { clozeMode: "raw" }), `<p>${text}</p>`);
  assert.equal(parseMarkdownCards("Q::A\nX:::Y\n{{c1::x::hint}}").length, 4);
  assert.equal(parseMarkdownCards("{{c1::x :: hint}}")[0].cardType, "cloze");
  assert.equal(parseMarkdownCards("{{c1::x :: hint}}")[0].front, "{{c1::x :: hint}}");
});

test("Anki delimiter quoting, multi-line text, special columns, HTML escaping and blank cloze back", () => {
  const input = '#separator:comma\n#html:false\n#tags column:1\n"tag_one","Q, ""x""","two\nlines<br>"\ncloze,{{c1::x}},';
  const cards = parseAnkiTsv(input).cards;
  assert.equal(cards.length, 2);
  assert.equal(cards[0].front, 'Q, "x"');
  assert.equal(cards[0].back, "two\nlines<br>");
  assert.equal(cards[1].cardType, "cloze");
  const raw = { front: '#math\t"a"', back: '<br>\n$x<y$ & "b"' };
  const tsv = exportDeckToAnkiTsv({ deckName: "d" }, [raw]);
  const [c] = parseAnkiTsv(tsv).cards;
  assert.equal(c.front, raw.front);
  assert.equal(c.back, raw.back);
});

test("notebooks tolerate BOM and missing cells; formulas exclude code and support inline TeX, short sections", async (t) => {
  const filePath = path.join(isolated(t).studyRoot, "notes.ipynb");
  const cells = [null, {cell_type:"markdown", source:["# 核\n", "\\(x^2\\)\n", "`$debug$`"]},
    {cell_type:"code", source:'print("$fake$")'}];
  writeFileSync(filePath, "\ufeff" + JSON.stringify({cells}));
  const res = await extractLectureMaterial({filePath});
  assert.deepEqual(res.formulas.map(f => f.latex), ["x^2"]);
  assert.ok(res.candidateCards.some(c => c.back.includes("$x^2$")));
  assert.ok(res.content.includes("print"));
});

test("deck write reconciles external changes and refuses corrupt files without losing progress", async (t) => {
  const opts = isolated(t);
  const st = new StudyStore(opts);
  const { card } = await st.addCards({ deckId: "test", front: "q", back: "a" });
  await st.reviewCard({cardId:card.id, rating:4});
  const file = path.join(st.flashcardsDir, "test.deck.json");
  const deck = JSON.parse(readFileSync(file, "utf8"));
  deck.cards.push({front:"other", back:"new"});
  writeFileSync(file, JSON.stringify(deck));
  await st.updateCard(card.id, {back:"corrected"});
  assert.equal(JSON.parse(readFileSync(file, "utf8")).cards.length, 2);
  writeFileSync(file, "{");
  await assert.rejects(st.updateCard(card.id, {back:"invalid"}));
  assert.equal(readFileSync(file, "utf8"), "{");
  assert.equal(st.state.cards[card.id].back, "corrected");
  assert.equal(st.state.cards[card.id].fsrs.reps, 1);
});

test("exam respects deck filters, validates scores before writing and reuses original linked card", async (t) => {
  const st = new StudyStore(isolated(t));
  const {card} = await st.addCards({deckId:"one", front:"original", back:"a"});
  const {entry} = await st.addMistake({cardId:card.id, question:"retest", correctKey:"b"});
  assert.equal(st.generateExam({deckIds:["other"]}).questions.length, 0);
  assert.equal((await st.convertMistakeToCard(entry.id)).card.front, "original");
  await assert.rejects(st.submitExam({answers:[{cardId:card.id,score:0},{score:2}]}));
  assert.equal(st.state.reviewLogs.length, 0);
  await st.submitExam({answers:[{cardId:card.id,mistakeId:entry.id,score:0.5}]});
  assert.equal(st.loadMistakes().length, 1);
  assert.equal(st.loadMistakes()[0].mastery, 2);
  await st.deleteCard(card.id);
  assert.equal(st.loadMistakes()[0].cardId, null);
});

test("real DOCX and PPTX tables preserve Chinese formulas; blank and malformed PDF handled", async (t) => {
  const { studyRoot } = isolated(t);
  const python = `
import os,sys,docx
from pptx import Presentation
from pypdf import PdfWriter
os.chdir(sys.argv[1])
d=docx.Document()
d.add_table(1,1).cell(0,0).text="注意力 $x^2$"
d.save("note.docx")
p=Presentation()
s=p.slides.add_slide(p.slide_layouts[6])
s.shapes.add_table(1,1,0,0,3000000,1000000).table.cell(0,0).text="注意力 $x^2$"
p.save("note.pptx")
w=PdfWriter()
w.add_blank_page(width=100,height=100)
w.write("note.pdf")
`;
  const win = process.platform === "win32";
  execFileSync(win ? "py" : "python3", [...(win ? ["-3"] : []), "-X", "utf8", "-c", python, studyRoot], {windowsHide:true});
  for (const ext of ["docx","pptx"]) {
    const result = await extractLectureMaterial({filePath:path.join(studyRoot, "note." + ext)});
    assert.ok(result.content.includes("注意力"));
    assert.equal(result.formulas[0].latex, "x^2");
    assert.equal(result.candidateCards.length, 1);
  }
  const filePath = path.join(studyRoot, "note.pdf");
  const result = await extractLectureMaterial({filePath});
  assert.deepEqual(result.meta.pagesWithoutText, [1]);
  assert.deepEqual(result.candidateCards, []);
  writeFileSync(filePath, "broken");
  await assert.rejects(extractLectureMaterial({filePath}), /extract/i);
});

test("closed-book mode excludes answers, hints and interactive clozes until grading", () => {
  const text = "a {{c1::SOLUTION::SECRET}} b ==HIDDEN==";
  const html = renderRichContent(text, {clozeMode:"exam"});
  assert.doesNotMatch(html, /SOLUTION|SECRET|HIDDEN|data-cloze/);
  assert.match(renderRichContent(text, {clozeMode:"back"}), /SOLUTION/);
});

test("launcher checks identity and exact study directory in isolation", async (t) => {
  const opts = isolated(t);
  const instance = createStudyServer({...opts, port:0, disableShell:true});
  const {url} = await instance.start();
  t.after(() => instance.stop());
  const probe = (route, dir) => promisify(execFile)(process.execPath,
    [path.join(APP_DIR, "scripts/check-service.mjs"), url + route, dir, "1"], {windowsHide:true});
  await probe("/api/health", opts.studyRoot);
  await assert.rejects(probe("/api/bootstrap", opts.studyRoot));
  await assert.rejects(probe("/api/health", path.join(opts.studyRoot,"wrong")));
});

test("junction parents cannot redirect new files; write batch rolls back and cleans temporary files", t => {
  const {studyRoot} = isolated(t);
  const other = isolated(t).studyRoot;
  symlinkSync(other, path.join(studyRoot, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(safeResolveInside(studyRoot, "link/new.txt"), null);
  const first = path.join(studyRoot, "first");
  writeFileSync(first, "original");
  assert.throws(() => withStudyLock(studyRoot, () => writeBatch([[first,"new"], [other,"invalid"] ])));
  assert.equal(readFileSync(first,"utf8"),"original");
  assert.ok(!readdirSync(studyRoot).some(n=>n.endsWith(".tmp") || n.includes(".lock")));
});

test("backup restore survives re-sync and bad snapshots cannot replace valid progress", async t => {
  const opts = isolated(t);
  const store = new StudyStore(opts);
  const {card} = await store.addCards({deckId:"bio",front:"a",back:"initial"});
  await store.reviewCard({cardId:card.id, rating:4});
  const snapshot = store.exportBackup();
  await store.updateCard(card.id, {back:"edited",resetProgress:true});
  await store.importBackup(snapshot);
  const after = new StudyStore(opts);
  assert.equal(after.state.cards[card.id].back,"initial");
  assert.equal(after.state.cards[card.id].fsrs.reps,1);
  snapshot.state.cards[card.id] = null;
  await assert.rejects(after.importBackup(snapshot));
  assert.equal(new StudyStore(opts).state.cards[card.id].fsrs.reps,1);
});

test("burial, local date fallback and active card visibility agree across queue, overview and forecast", async t => {
  const st = new StudyStore(isolated(t));
  const now = new Date(2026,0,2,10);
  const {card} = await st.addCards({deckId:"stats",front:"question",back:"answer",courseId:"ml"});
  await st.reviewCard({cardId:card.id, rating:3},now);
  const later = new Date(2026,0,2,12);
  await st.updateCard(card.id,{buriedUntil:new Date(2026,0,4,9).toISOString()});
  delete st.state.reviewLogs[0].dayKey;
  assert.equal(st.getStudyQueue({},later).count,0);
  assert.equal(st.getSummary(later).dueCount,0);
  assert.equal(st.getSummary(later).todayReviews,1);
  assert.equal(st.getDecksWithStats(later)[0].due,0);
  assert.equal(st.getCoursesWithStats(later).find(c=>c.id==="ml").dueCards,0);
  assert.equal(st.buildHeatmap(later).forecast[2].dueCount,1);
});

test("long decks can be paged, Cram targets a single linked card and never changes its FSRS by default", async t => {
  const st = new StudyStore(isolated(t));
  const {cards} = await st.addCards({deckId:"many",cards:Array.from({length:241},(_,i)=>({front:"q"+i,back:"a"}))});
  const first = st.getStudyQueue({mode:"cram",limit:200});
  const last = st.getStudyQueue({mode:"cram",offset:200,limit:200});
  assert.equal(first.count,200);
  assert.equal(last.count,41);
  assert.equal(new Set([...first.queue,...last.queue].map(c=>c.id)).size,241);
  const cardId = cards[235].id;
  const before = structuredClone(st.state.cards[cardId].fsrs);
  assert.equal(st.getStudyQueue({mode:"cram",cardId}).queue[0].id,cardId);
  const result = await st.reviewCard({mode:"cram",cardId,rating:1});
  assert.deepEqual(result.card.fsrs,before);
  await st.undoLastReview(result.undoToken);
  assert.deepEqual(st.state.cards[cardId].fsrs,before);
  assert.equal(st.getStudyQueue({}).totalNew,50);
});

test("focus sessions split at local midnight and keep their recorded day after a timezone change", async t => {
  const st = new StudyStore(isolated(t));
  const now = new Date(2026, 5, 10, 0, 5);
  const result = await st.addSession({minutes:25}, now);
  assert.equal(result.todayFocusMinutes, 5);
  assert.equal(st.getSummary(now).todayFocusMinutes, 5);
  assert.deepEqual(st.buildHeatmap(now).days.slice(-2).map(d=>d.focusMinutes),[20,5]);
  const before = getDayKey(now);
  const orig = process.env.TZ;
  t.after(() => { if (orig) process.env.TZ = orig; else delete process.env.TZ; });
  process.env.TZ = "America/Los_Angeles";
  const moved = new Date(2026,5,10,8);
  assert.equal(getDayKey(moved),before);
  assert.deepEqual(st.buildHeatmap(moved).days.slice(-2).map(d=>d.focusMinutes),[20,5]);
});

test("explicit QA notes keep derivation steps; slide markers and notebook code are not cards", async () => {
  const text = "Q: 目标函数？\nA: $x^2$\nStep: 先平方\n---\nGD::梯度下降";
  const out = await extractLectureMaterial({fileName:"notes.md",contentBase64:Buffer.from(text).toString("base64")});
  assert.deepEqual(out.candidateCards.find(c=>c.front==="目标函数？")?.steps,["先平方"]);
  assert.equal(out.candidateCards.find(c=>c.front==="GD")?.back,"梯度下降");
  assert.deepEqual(extractClozeAnswers("=== Slide 2/12 ==="), []);
});
