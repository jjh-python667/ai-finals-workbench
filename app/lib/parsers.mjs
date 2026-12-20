/**
 * Parsers, Exporters & Lecture Material Extractor for AI 期末冲刺工作台
 * Zero third-party npm dependencies (Node.js built-ins + optional `py -3` bridge for PDF/PPTX/DOCX).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { parseClozeSegments } from "../public/js/cloze.mjs";
export { parseClozeSegments };

const execFileAsync = promisify(execFile);

/**
 * Sanitize deck/file name to safe Windows slug (identical to ai-study-mcp.mjs).
 */
export function sanitizeSlug(name) {
  const cleaned = String(name || "deck")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 80) || "deck";
}

/**
 * Deterministic Card ID matching §5.1 specification:
 *   card_${sha1(deckId + "\0" + front).slice(0, 10)}
 */
export function generateCardId(deckId, front) {
  const normalizedDeck = String(deckId || "default").trim();
  const normalizedFront = String(front || "").trim();
  const digest = createHash("sha1")
    .update(`${normalizedDeck}\0${normalizedFront}`, "utf8")
    .digest("hex")
    .slice(0, 10);
  return `card_${digest}`;
}

export function hasClozeSyntax(text) {
  return parseClozeSegments(text).some(p => p.kind === "cloze");
}

export function extractClozeAnswers(text) {
  return parseClozeSegments(text).filter(p => p.kind === "cloze").map(p => p.answer.trim());
}

export function revealClozeText(text) {
  return parseClozeSegments(text).map(p => p.kind === "text" ? p.value : `**${p.answer}**`).join("");
}

export function maskClozeForClosedBook(text) {
  return parseClozeSegments(String(text || ""))
    .map((p) => (p.kind === "text" ? p.value : "[______]"))
    .join("");
}

function cleanTags(tags) {
  const out = [];
  const seen = new Set();
  for (const raw of tags || []) {
    const t = String(raw || "").trim().replace(/^#/, "");
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

// Quoted fields may contain the separator, literal quotes and line breaks.
function delimitedRows(text, sep) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !field) quoted = true;
    else if (ch === sep || ch === "\n") {
      row.push(field);
      field = "";
      if (ch === "\n") { rows.push(row); row = []; }
    } else field += ch;
  }
  if (quoted) throw new Error("Invalid TSV: unclosed quoted field.");
  rows.push([...row, field]);
  return rows;
}

function unescapeHtmlBr(str) {
  return String(str || "").replace(/<br\s*\/?>/gi, "\n")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function normalizeParsedCard(raw, { deckId, defaultTags = [], trackProvided = false }) {
  const hasOwn = (k) => Boolean(raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, k) && raw[k] !== undefined);
  const front = String(raw?.front || "").trim();
  let back = String(raw?.back || "").trim();
  const steps = Array.isArray(raw?.steps)
    ? raw.steps.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const hint = String(raw?.hint ?? "").trim();
  const sourceRef = String(raw?.sourceRef ?? "").trim();
  const tags = cleanTags([...(defaultTags || []), ...(Array.isArray(raw?.tags) ? raw.tags : [])]);

  if (!front) return null;
  const isCloze = raw?.cardType === "cloze" || hasClozeSyntax(front);
  if (!back && isCloze) {
    const answers = extractClozeAnswers(front);
    back = `${revealClozeText(front)}${answers.length ? `\n\n答案要点：${answers.join(" · ")}` : ""}`;
  }
  if (!back && steps.length > 0) {
    back = steps.map((s, idx) => `步骤 ${idx + 1}：${s}`).join("\n");
  }
  if (!back) return null;

  let cardType = raw?.cardType;
  if (!["basic", "cloze", "derivation"].includes(cardType)) {
    if (isCloze) cardType = "cloze";
    else if (steps.length > 0) cardType = "derivation";
    else cardType = "basic";
  }

  const id = typeof raw?.id === "string" && raw.id.trim() ? raw.id.trim() : generateCardId(deckId, front);
  const courseId = hasOwn("courseId") ? (raw.courseId === null ? "" : String(raw.courseId).trim()) : undefined;

  const out = {
    id,
    cardType,
    front,
    back,
    hint,
    steps,
    tags,
    sourceRef,
    courseId,
    mistakeId: raw?.mistakeId ?? null,
  };
  if (trackProvided) {
    const provided = [];
    for (const key of ["cardType", "hint", "steps", "tags", "sourceRef", "courseId", "mistakeId"]) {
      if (hasOwn(key)) provided.push(key);
    }
    out.providedFields = provided;
  }
  return out;
}

/**
 * Parse Anki 2.1.54+ TSV (with optional #separator:, #html:, #deck:, #tags column: headers)
 * as well as headerless 2-column or 3-column TSV.
 */
export function parseAnkiTsv(content, { deckId = "imported-tsv", defaultCourse = "" } = {}) {
  const text = String(content || "").replace(/^\uFEFF/, "");
  const rawLines = text.split(/\r?\n/);

  const headers = {};
  let sep = "\t";
  let tagsColIndex = 2; // 0-based default (column 3)
  let deckNameFromHeader = "";
  let courseFromHeader = defaultCourse;
  const dataLines = [];
  let inHeader = true;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed && inHeader) continue;
    if (inHeader && trimmed.startsWith("#") && (!line.includes(sep) || /^#(?:columns|deck|tags):/i.test(trimmed))) {
      const m = trimmed.match(/^#([a-zA-Z0-9 _-]+)\s*:\s*(.*)$/);
      if (m) {
        const key = m[1].trim().toLowerCase();
        const val = m[2].trim();
        headers[key] = val;
        if (key === "separator") {
          const low = val.toLowerCase();
          if (low === "tab" || val === "\\t") sep = "\t";
          else if (low === "comma") sep = ",";
          else if (low === "semicolon") sep = ";";
          else if (low === "pipe") sep = "|";
          else if (val.length === 1) sep = val;
        } else if (key === "tags column") {
          const colNum = Number(val);
          if (Number.isFinite(colNum) && colNum >= 1) tagsColIndex = colNum - 1;
        } else if (key === "deck" && val) {
          const parts = val.split("::");
          if (parts.length >= 2) {
            courseFromHeader = courseFromHeader || parts[0].trim();
            deckNameFromHeader = parts.slice(1).join("::").trim();
          } else {
            deckNameFromHeader = val;
          }
        }
        continue;
      }
      // Comment line starting with # before data
      continue;
    }
    inHeader = false;
    dataLines.push(line);
  }

  const effectiveDeckId = deckId || sanitizeSlug(deckNameFromHeader || "imported-tsv");
  const cards = [];
  const decode = headers.html?.toLowerCase() === "false" ? s => String(s ?? "") : unescapeHtmlBr;
  const excluded = new Set(["deck column", "notetype column", "guid column"]
    .map(k => Number(headers[k]) - 1).filter(i => Number.isInteger(i) && i >= 0));
  if (headers["tags column"]) excluded.add(tagsColIndex);
  else if (excluded.size) tagsColIndex = -1;
  for (const cols of delimitedRows(dataLines.join("\n"), sep)) {
    const [q, a] = cols.filter((_, idx) => !excluded.has(idx));
    const front = decode(q).trim();
    const back = decode(a).trim();
    if (!front || (!back && !hasClozeSyntax(front))) continue;
    const tags = [headers.tags, cols[tagsColIndex]].filter(Boolean).join(" ").trim()
      .split(/\s+/).filter(Boolean);

    // If first tag looks like a full course string and course is unset, infer course while keeping clean topic tags
    if (!courseFromHeader && tags.length >= 2 && tags[0].length >= 6 && /课|学|数学|算法|AI/.test(tags[0])) {
      courseFromHeader = tags[0];
    }

    const filteredTags = tags.filter(t => t !== courseFromHeader.replace(/\s+/g, "_"));
    const normalized = normalizeParsedCard(
      { front, back, tags: filteredTags.length ? filteredTags : tags },
      { deckId: effectiveDeckId }
    );
    if (normalized) cards.push(normalized);
  }

  return {
    deckId: effectiveDeckId,
    deckName: deckNameFromHeader || effectiveDeckId,
    course: courseFromHeader || "",
    headers,
    cards,
  };
}

/**
 * Parse rich `.deck.json` format (§5.1).
 */
export function parseDeckJson(contentOrObj, { deckId = "" } = {}) {
  const data = typeof contentOrObj === "string" ? JSON.parse(contentOrObj.replace(/^\uFEFF/, "")) : contentOrObj;
  if (!data || typeof data !== "object") {
    throw new Error("Invalid .deck.json payload.");
  }
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(data, k) && data[k] !== undefined;
  const deckName = String(data.deckName || deckId || "Untitled Deck").trim();
  const effectiveDeckId = deckId || sanitizeSlug(deckName);
  const course = String(data.course ?? "").trim();
  const courseId = hasOwn("courseId") ? (data.courseId === null ? "" : String(data.courseId).trim()) : undefined;
  const providedFields = [];
  for (const key of ["deckName", "course", "courseId", "updatedAt"]) {
    if (hasOwn(key)) providedFields.push(key);
  }
  const rawCards = Array.isArray(data.cards) ? data.cards : [];
  const cards = [];
  for (const rc of rawCards) {
    const normalized = normalizeParsedCard(rc, { deckId: effectiveDeckId, trackProvided: true });
    if (normalized) cards.push(normalized);
  }
  return {
    schemaVersion: Number(data.schemaVersion || 1),
    deckId: effectiveDeckId,
    deckName,
    course,
    courseId,
    providedFields,
    updatedAt: data.updatedAt || null,
    cards,
  };
}

/**
 * Safely extract a balanced JSON object/array literal starting after an assignment regex match.
 */
function extractBalancedJson(source, openIndex) {
  const openChar = source[openIndex];
  const closeChar = openChar === "{" ? "}" : openChar === "[" ? "]" : null;
  if (!closeChar) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return source.slice(openIndex, i + 1);
      }
    }
  }
  return null;
}

/**
 * Fallback parser for legacy standalone flashcard `.html` embedding `const DECK = {...}` or `CARDS = [...]`.
 */
export function parseLegacyDeckHtml(htmlContent, { deckId = "legacy-html" } = {}) {
  const html = String(htmlContent || "");
  const deckMatch = html.match(/(?:const|let|var)\s+DECK\s*=\s*\{/);
  if (deckMatch) {
    const startIdx = deckMatch.index + deckMatch[0].length - 1;
    const jsonStr = extractBalancedJson(html, startIdx);
    if (jsonStr) {
      const parsed = JSON.parse(jsonStr);
      return parseDeckJson(parsed, { deckId: deckId || sanitizeSlug(parsed.deckName || "legacy-html") });
    }
  }

  const cardsMatch = html.match(/(?:(?:const|let|var)\s+)?CARDS\s*=\s*\[/);
  if (cardsMatch) {
    const startIdx = cardsMatch.index + cardsMatch[0].length - 1;
    const jsonStr = extractBalancedJson(html, startIdx);
    if (jsonStr) {
      const arr = JSON.parse(jsonStr);
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].replace(/\s*-\s*AI.*$/i, "").trim() : deckId;
      return parseDeckJson({ deckName: title || deckId, course: "", cards: arr }, { deckId });
    }
  }

  return { deckId, deckName: deckId, course: "", cards: [] };
}

/**
 * Extract inline #tags from a line without colliding with Markdown headings (`# Title`) or hex colors (`#38bdf8`).
 */
function extractInlineTags(text) {
  const tags = [];
  const cleaned = String(text || "").replace(/(^|\s)#([\p{L}\p{N}_\-/]{2,32})(?=\s|$)/gu, (full, lead, tag) => {
    // Ignore 3/6/8-digit hex color codes
    if (/^[0-9a-fA-F]{3,8}$/.test(tag)) return full;
    tags.push(tag);
    return lead;
  });
  return { text: cleaned.trim(), tags };
}

/**
 * Parse Obsidian / Mochi Markdown quick authoring syntax:
 *   - Multi-card separator: `---` on its own line
 *   - Single-line `Front :: Back` and bidirectional `Term ::: Definition`
 *   - Multi-line `?` separator (Obsidian SR) or `Q:` / `A:` labels
 *   - Cloze cards: `==cloze==` or `{{c1::answer::hint}}` / `{{1::answer}}`
 *   - Derivation steps: `Step:` / `推导:` / `步骤:` lines -> `steps[]`
 *   - Hints & Tags: `Hint:` / `提示:`, `Tags:` / `标签:`, or inline `#tag`
 */
export function parseMarkdownCards(markdown, { deckId = "quick-md", defaultTags = [] } = {}) {
  const text = String(markdown || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];

  // Split into explicit blocks by standalone `---` lines
  const rawBlocks = text
    .split(/^\s*---+\s*$/m)
    .map((b) => b.trim())
    .filter(Boolean);

  const cards = [];

  const pushCard = (spec) => {
    const normalized = normalizeParsedCard(spec, { deckId, defaultTags });
    if (normalized) cards.push(normalized);
  };

  for (const block of rawBlocks) {
    const lines = block.split("\n");
    const steps = [];
    let hint = "";
    let sourceRef = "";
    const blockTags = [];
    const bodyLines = [];

    for (const line of lines) {
      const stepMatch = line.match(/^\s*(?:Step\s*\d*|推导(?:\s*\d*)?|步骤(?:\s*\d*)?)\s*[:：]\s*(.+)$/i);
      if (stepMatch) {
        steps.push(stepMatch[1].trim());
        continue;
      }
      const hintMatch = line.match(/^\s*(?:Hint|提示)\s*[:：]\s*(.+)$/i);
      if (hintMatch) {
        hint = hint ? `${hint}\n${hintMatch[1].trim()}` : hintMatch[1].trim();
        continue;
      }
      const sourceMatch = line.match(/^\s*(?:Source|来源|Ref)\s*[:：]\s*(.+)$/i);
      if (sourceMatch) {
        sourceRef = sourceMatch[1].trim();
        continue;
      }
      const tagsMatch = line.match(/^\s*(?:Tags?|标签)\s*[:：]\s*(.+)$/i);
      if (tagsMatch) {
        const splitTags = tagsMatch[1]
          .split(/[,，\s]+/)
          .map((t) => t.replace(/^#/, "").trim())
          .filter(Boolean);
        blockTags.push(...splitTags);
        continue;
      }
      bodyLines.push(line);
    }

    const bodyText = bodyLines.join("\n").trim();
    if (!bodyText) continue;

    // 1. Check multi-line Obsidian `?` separator
    const qSepIdx = bodyLines.findIndex((l) => l.trim() === "?");
    if (qSepIdx > 0 && qSepIdx < bodyLines.length - 1) {
      const f = extractInlineTags(bodyLines.slice(0, qSepIdx).join("\n").trim());
      const b = extractInlineTags(bodyLines.slice(qSepIdx + 1).join("\n").trim());
      pushCard({
        front: f.text,
        back: b.text,
        hint,
        steps,
        sourceRef,
        tags: [...blockTags, ...f.tags, ...b.tags],
      });
      continue;
    }

    // 2. Check explicit Q: / A: block format
    const qaMatch = bodyText.match(/^(?:Q|问|题目)\s*[:：]\s*([\s\S]+?)\n+(?:A|答|解析|答案)\s*[:：]\s*([\s\S]+)$/i);
    if (qaMatch) {
      const f = extractInlineTags(qaMatch[1].trim());
      const b = extractInlineTags(qaMatch[2].trim());
      pushCard({
        front: f.text,
        back: b.text,
        hint,
        steps,
        sourceRef,
        tags: [...blockTags, ...f.tags, ...b.tags],
      });
      continue;
    }

    // Split only outside clozes, inline code and math. Preserve additional :: in the answer.
    const nonEmpty = bodyLines.map(l => l.trim()).filter(Boolean);
    const compact = line => {
      const masked = parseClozeSegments(line).map(part => part.kind === "text"
        ? part.value : " ".repeat(part.raw.length)).join("")
        .replace(/`[^`]*`|\$[^$]*\$/g, m => " ".repeat(m.length));
      const match = /:{2,3}/.exec(masked);
      if (!match) return null;
      const left = line.slice(0, match.index).trim();
      const right = line.slice(match.index + match[0].length).trim();
      return left && right ? { left, right, reverse: match[0] === ":::" } : null;
    };
    const addPair = ({ left, right, reverse }, extra = "") => {
      const f = extractInlineTags(left);
      const b = extractInlineTags([right, extra].filter(Boolean).join("\n"));
      const meta = { hint, steps, sourceRef, tags: [...blockTags, ...f.tags, ...b.tags] };
      pushCard({ front: f.text, back: b.text, ...meta });
      if (reverse) pushCard({ front: b.text, back: f.text, ...meta });
    };
    const pairs = nonEmpty.map(compact);
    if (!steps.length && nonEmpty.length > 1 && nonEmpty.every((l, i) => pairs[i] || hasClozeSyntax(l))) {
      nonEmpty.forEach((line, i) => {
        if (pairs[i]) return addPair(pairs[i]);
        const c = extractInlineTags(line);
        pushCard({ front: c.text, hint, sourceRef, tags: [...blockTags, ...c.tags] });
      });
      continue;
    }
    if (pairs[0]) {
      addPair(pairs[0], bodyLines.slice(bodyLines.findIndex(l => l.trim()) + 1).join("\n").trim());
      continue;
    }

    // 5. Cloze block (with optional extra lines or steps)
    if (hasClozeSyntax(bodyText)) {
      const c = extractInlineTags(bodyText);
      pushCard({
        cardType: "cloze",
        front: c.text,
        back: "",
        hint,
        steps,
        sourceRef,
        tags: [...blockTags, ...c.tags],
      });
      continue;
    }

    // 6. Heading + Body block (`# Question\nAnswer...`) or Question + Steps block
    if (nonEmpty.length >= 2 && /^#{1,4}\s+/.test(nonEmpty[0])) {
      const q = extractInlineTags(nonEmpty[0].replace(/^#{1,4}\s+/, ""));
      const a = extractInlineTags(bodyLines.slice(1).join("\n").trim());
      pushCard({
        front: q.text,
        back: a.text,
        hint,
        steps,
        sourceRef,
        tags: [...blockTags, ...q.tags, ...a.tags],
      });
      continue;
    }

    // 7. Front line + steps-only derivation card
    if (steps.length > 0) {
      const f = extractInlineTags(bodyText);
      pushCard({
        cardType: "derivation",
        front: f.text,
        back: steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
        hint,
        steps,
        sourceRef,
        tags: [...blockTags, ...f.tags],
      });
    }
  }

  return cards;
}

/**
 * Export deck to Anki 2.1.54+ TSV with standard auto-import metadata headers.
 */
export function exportDeckToAnkiTsv(deck, cards, { includeHeaders = true } = {}) {
  const deckName = String(deck?.deckName || deck?.id || "AI-Deck").trim();
  const course = String(deck?.course || "AI期末冲刺").trim();
  const lines = [];
  if (includeHeaders) {
    lines.push("#separator:tab");
    lines.push("#html:true");
    lines.push(`#deck:${course}::${deckName}`.replace(/[\r\n\t]+/g, " "));
    lines.push("#tags column:3");
  }

  const escTsv = (s) => {
    const field = String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
    return /["\t]|^#/.test(field) ? '"' + field.replace(/"/g, '""') + '"' : field;
  };

  for (const c of cards || []) {
    const front = escTsv(c.front);
    let backStr = String(c.back || "");
    if (Array.isArray(c.steps) && c.steps.length > 0 && !backStr.includes(c.steps[0])) {
      backStr = `${backStr}\n\n推导步骤：\n${c.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
    }
    const back = escTsv(backStr);
    const tagList = cleanTags([course, ...(c.tags || [])]).map((t) => t.replace(/\s+/g, "_"));
    lines.push(`${front}\t${back}\t${tagList.join(" ")}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Export deck to structured `.deck.json` object matching §5.1 schema.
 */
export function exportDeckToJson(deck, cards) {
  return {
    schemaVersion: 1,
    deckName: String(deck?.deckName || deck?.id || "AI-Deck").trim(),
    course: String(deck?.course || "").trim(),
    courseId: deck?.courseId,
    generatedBy: "ai-study-workbench",
    updatedAt: new Date().toISOString(),
    cards: (cards || []).map((c) => ({
      courseId: c.courseId,
      mistakeId: c.mistakeId ?? null,
      id: c.id || generateCardId(deck?.id || deck?.deckName || "deck", c.front),
      cardType: c.cardType || "basic",
      front: c.front,
      back: c.back,
      hint: c.hint || "",
      steps: Array.isArray(c.steps) ? c.steps : [],
      tags: Array.isArray(c.tags) ? c.tags : [],
      sourceRef: c.sourceRef || "",
    })),
  };
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Export 100% offline standalone interactive KaTeX HTML (ZERO external CDN URLs!).
 * References local `../app/vendor/katex/` relative to `Study/flashcards/<slug>.html`.
 */
export function exportDeckToOfflineHtml(deck, cards) {
  const deckName = String(deck?.deckName || deck?.id || "AI-Deck").trim();
  const course = String(deck?.course || "人工智能专业期末复习").trim();
  const slug = sanitizeSlug(deck?.id || deckName);
  const payload = {
    deckName,
    course,
    cards: (cards || []).map((c) => ({
      id: c.id,
      cardType: c.cardType || "basic",
      front: c.front,
      back: c.back,
      hint: c.hint || "",
      steps: Array.isArray(c.steps) ? c.steps : [],
      tags: Array.isArray(c.tags) ? c.tags : [],
      sourceRef: c.sourceRef || "",
    })),
  };
  const safeData = JSON.stringify(payload).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(deckName)} - AI 期末离线闪卡</title>
<link rel="stylesheet" href="../app/vendor/katex/katex.min.css">
<script defer src="../app/vendor/katex/katex.min.js"></script>
<script defer src="../app/vendor/katex/contrib/auto-render.min.js"></script>
<style>
  :root { --bg:#0f172a; --panel:#1e293b; --card:#111827; --text:#e2e8f0; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; --warn:#f59e0b; --bad:#ef4444; --easy:#a78bfa; --border:#334155; }
  body.light { --bg:#f8fafc; --panel:#ffffff; --card:#ffffff; --text:#0f172a; --muted:#475569; --accent:#0284c7; --border:#cbd5e1; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); min-height:100vh; display:flex; flex-direction:column; align-items:center; padding:24px 16px; }
  .wrap { width:100%; max-width:880px; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:18px; }
  h1 { margin:0; font-size:22px; }
  .sub { color:var(--muted); font-size:13px; margin-top:4px; }
  .toolbar { display:flex; gap:8px; flex-wrap:wrap; }
  button, a.btn { background:var(--panel); color:var(--text); border:1px solid var(--border); padding:8px 14px; border-radius:10px; cursor:pointer; font-size:13px; text-decoration:none; display:inline-flex; align-items:center; gap:6px; transition:.15s; }
  button:hover, a.btn:hover { border-color:var(--accent); transform:translateY(-1px); }
  a.btn-primary { background:var(--accent); color:#0b1220; border-color:var(--accent); font-weight:600; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:18px; padding:28px; min-height:300px; display:flex; flex-direction:column; justify-content:space-between; box-shadow:0 12px 32px rgba(0,0,0,.22); cursor:pointer; }
  .badge-row { display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; gap:8px; flex-wrap:wrap; }
  .tag { font-size:12px; padding:3px 10px; border-radius:999px; background:rgba(56,189,248,.14); color:var(--accent); }
  .side-label { font-size:12px; color:var(--muted); letter-spacing:.04em; }
  .content { font-size:17px; line-height:1.8; white-space:pre-wrap; word-break:break-word; }
  .cloze-blank { display:inline-block; padding:1px 10px; border-radius:6px; background:rgba(56,189,248,.22); border:1px dashed var(--accent); color:var(--accent); font-weight:600; }
  .cloze-revealed { display:inline-block; padding:1px 8px; border-radius:6px; background:rgba(34,197,94,.2); color:var(--ok); font-weight:600; }
  .steps { margin-top:14px; padding-left:0; list-style:none; display:flex; flex-direction:column; gap:8px; }
  .steps li { background:var(--panel); border-left:3px solid var(--accent); padding:10px 14px; border-radius:8px; font-size:15px; }
  .divider { border:none; border-top:1px dashed var(--border); margin:20px 0; }
  .answer { display:none; }
  .answer.shown { display:block; }
  .actions { display:flex; justify-content:center; gap:10px; margin-top:18px; flex-wrap:wrap; }
  .btn-1 { border-color:var(--bad); color:var(--bad); }
  .btn-2 { border-color:var(--warn); color:var(--warn); }
  .btn-3 { border-color:var(--ok); color:var(--ok); }
  .btn-4 { border-color:var(--easy); color:var(--easy); }
  .nav { display:flex; justify-content:space-between; margin-top:14px; color:var(--muted); font-size:13px; flex-wrap:wrap; gap:8px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1 id="title"></h1>
      <div class="sub" id="subtitle"></div>
    </div>
    <div class="toolbar">
      <a class="btn btn-primary" href="http://127.0.0.1:18777/#deck=${encodeURIComponent(slug)}">在 AI 期末冲刺工作台打开 (FSRS-5)</a>
      <button onclick="shuffleDeck()">打乱顺序</button>
      <button onclick="toggleTheme()">切换亮/暗</button>
    </div>
  </header>
  <div class="card" id="card" onclick="toggleAnswer()">
    <div>
      <div class="badge-row">
        <span class="side-label" id="counter"></span>
        <span class="tag" id="tags"></span>
      </div>
      <div class="content" id="front"></div>
      <div class="answer" id="answerBox">
        <hr class="divider">
        <div class="side-label" style="margin-bottom:8px;">参考解析 / 公式推导</div>
        <div class="content" id="back"></div>
        <ul class="steps" id="stepsList"></ul>
      </div>
    </div>
    <div class="side-label" id="hint" style="text-align:center;margin-top:16px;">点击卡片或按空格键 (Space) 翻转查看解析</div>
  </div>
  <div class="actions">
    <button onclick="prevCard()">← 上一张</button>
    <button class="btn-1" onclick="rate(1)">1 · 重来</button>
    <button class="btn-2" onclick="rate(2)">2 · 困难</button>
    <button class="btn-3" onclick="rate(3)">3 · 良好</button>
    <button class="btn-4" onclick="rate(4)">4 · 容易</button>
    <button onclick="nextCard()">下一张 →</button>
  </div>
  <div class="nav">
    <span>快捷键：Space 翻转 · 1/2/3/4 评分 · ←/→ 切卡（100% 本地离线 KaTeX）</span>
    <span id="statusText"></span>
  </div>
</div>
<script>
const DECK = ${safeData};
const STORAGE_KEY = "ai_finals_offline_" + DECK.deckName;
let ratings = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
let order = DECK.cards.map((_, i) => i);
let pos = 0;
let revealed = false;

document.getElementById("title").textContent = DECK.deckName;
document.getElementById("subtitle").textContent = "课程：" + (DECK.course || "人工智能专业期末复习") + " · 共 " + DECK.cards.length + " 张卡片 · 离线可用";

function escHtml(s) {
  return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

${parseClozeSegments.toString()}

function renderCloze(text, showAnswer) {
  return parseClozeSegments(text).map(p => {
    if (p.kind === "text") return escHtml(p.value);
    return showAnswer
      ? '<span class="cloze-revealed">' + escHtml(p.answer) + '</span>'
      : '<span class="cloze-blank">[' + escHtml(p.hint || '...') + ']</span>';
  }).join("");
}

function renderMath() {
  if (window.renderMathInElement) {
    renderMathInElement(document.getElementById("card"), {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "\\\\[", right: "\\\\]", display: true },
        { left: "$", right: "$", display: false },
        { left: "\\\\(", right: "\\\\)", display: false }
      ],
      throwOnError: false
    });
  }
}

function render() {
  if (!order.length) return;
  if (pos >= order.length) pos = 0;
  if (pos < 0) pos = order.length - 1;
  const idx = order[pos];
  const card = DECK.cards[idx];
  document.getElementById("counter").textContent = "第 " + (pos + 1) + " / " + order.length + " 张";
  document.getElementById("tags").textContent = (card.tags && card.tags.length) ? card.tags.join(" · ") : (DECK.course || "考点");
  document.getElementById("front").innerHTML = renderCloze(card.front, revealed);
  document.getElementById("back").innerHTML = renderCloze(card.back, true);
  const stepsEl = document.getElementById("stepsList");
  stepsEl.innerHTML = (card.steps || []).map((st, i) => "<li><strong>步骤 " + (i + 1) + "：</strong>" + escHtml(st) + "</li>").join("");
  document.getElementById("answerBox").classList.toggle("shown", revealed);
  document.getElementById("hint").style.display = revealed ? "none" : "block";
  const r = ratings[idx];
  const labels = { 1: "重来", 2: "困难", 3: "良好", 4: "容易" };
  document.getElementById("statusText").textContent = r ? ("上次评分：" + labels[r]) : "尚未评分";
  renderMath();
}

function toggleAnswer() { revealed = !revealed; render(); }
function nextCard() { revealed = false; pos++; render(); }
function prevCard() { revealed = false; pos--; render(); }
function rate(level) {
  ratings[order[pos]] = level;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(ratings));
  revealed = false;
  pos++;
  render();
}
function shuffleDeck() {
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  pos = 0; revealed = false; render();
}
function toggleTheme() { document.body.classList.toggle("light"); }
window.addEventListener("keydown", (e) => {
  if (e.code === "Space") { e.preventDefault(); toggleAnswer(); }
  else if (e.key === "ArrowRight") nextCard();
  else if (e.key === "ArrowLeft") prevCard();
  else if (["1","2","3","4"].includes(e.key)) rate(Number(e.key));
});
window.addEventListener("load", render);
</script>
</body>
</html>`;
}

/**
 * Extract display & inline LaTeX formulas from text, deduplicated.
 */
export function extractFormulasFromText(text) {
  const formulas = [];
  const seen = new Set();
  const add = (latex, display) => {
    const cleaned = String(latex || "").trim();
    if (!cleaned || cleaned.length > 1000 || formulas.length >= 100) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    formulas.push({ latex: cleaned, display, raw: display ? `$$${cleaned}$$` : `$${cleaned}$` });
  };

  const s = String(text || "").replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ");
  // Display formulas: $$...$$ and \[...\] and \begin{equation}...\end{equation}
  const displayRegexes = [
    /\$\$([\s\S]+?)\$\$/g,
    /\\\[([\s\S]+?)\\\]/g,
    /\\begin\{(?:equation|align|gather)\*?\}([\s\S]+?)\\end\{(?:equation|align|gather)\*?\}/g,
  ];
  let stripped = s;
  for (const re of displayRegexes) {
    let m;
    while ((m = re.exec(s)) !== null) {
      add(m[1], true);
    }
    stripped = stripped.replace(re, " ");
  }

  // Inline formulas: $...$ (avoid currency like $5 or $100)
  for (const match of stripped.matchAll(/\\\(([\s\S]+?)\\\)/g)) add(match[1], false);
  const inlineRegex = /(?<![\\$])\$(?!\s|\$)((?:\\.|[^\\\n$]){1,500}?)(?<!\s)\$/g;
  let im;
  while ((im = inlineRegex.exec(stripped)) !== null) {
    const body = im[1].trim();
    if (/^\d+(?:\.\d+)?$/.test(body)) continue; // skip plain numbers/currency
    add(body, false);
  }

  return formulas;
}

/**
 * Extract headings/pages/slides outline and auto-generated editable candidate flashcard drafts.
 */
function analyzeExtractedText(text, fileName, { format = "", meta = {} } = {}) {
  const lines = String(text || "").split(/\r?\n/);
  const outline = [];
  let currentSection = {
    title: path.basename(fileName || "讲义笔记", path.extname(fileName || "")),
    level: 1,
    sourceRef: fileName || "",
    page: null,
    slide: null,
    cell: null,
    provenanceVerified: false,
    lines: [],
  };

  const assessQuality = (body) => {
    const reasons = [];
    const trimmed = String(body || "").trim();
    if (!trimmed) reasons.push("空文本");
    else if (trimmed.length < 15) reasons.push("内容过短，建议复核");
    if (/!\[[^\]]*\]\([^)]+\)|\[图片\]|\[image\]/i.test(trimmed)) reasons.push("含图片占位，需人工核对");
    const dollarCount = (trimmed.match(/(?<!\\)\$/g) || []).length;
    if (dollarCount % 2 === 1) reasons.push("公式定界符未闭合，需复核");
    if (/(?:^|\n)[^\n]{1,4}\n[^\n]{1,4}\n[^\n]{1,4}(?:\n|$)/.test(trimmed)) reasons.push("疑似 PDF/讲义错行");
    return reasons;
  };

  const flushSection = () => {
    const body = currentSection.lines.join("\n").trim();
    if (body || outline.length === 0) {
      const qualityIssues = assessQuality(body);
      outline.push({
        id: `sec_${outline.length + 1}`,
        title: currentSection.title,
        level: currentSection.level,
        sourceRef: currentSection.sourceRef,
        page: currentSection.page,
        slide: currentSection.slide,
        cell: currentSection.cell,
        provenanceVerified: Boolean(currentSection.provenanceVerified),
        charCount: body.length,
        qualityIssues,
        snippet: body.slice(0, 320),
        fullText: body,
      });
    }
  };

  for (const line of lines) {
    const mdHeading = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    const pageMarker = line.match(/^===\s*(Page|Slide)\s+(\d+)(?:\/(\d+))?\s*===$/i);
    const cellMarker = line.match(/^---\s*Cell\s+(\d+)\s*\(([^)]+)\)\s*---$/i);
    const texSection = line.match(/^\\(?:sub)*section\*?\{([^}]+)\}/);

    if (mdHeading) {
      if (currentSection.lines.length > 0) flushSection();
      currentSection = {
        title: mdHeading[2].trim(),
        level: mdHeading[1].length,
        sourceRef: `${fileName} · ${mdHeading[2].trim()}`,
        page: null,
        slide: null,
        cell: null,
        provenanceVerified: true,
        lines: [],
      };
    } else if (pageMarker) {
      if (currentSection.lines.length > 0) flushSection();
      const kind = pageMarker[1].toLowerCase();
      const num = Number(pageMarker[2]);
      const suffix = pageMarker[3] ? `${pageMarker[2]}/${pageMarker[3]}` : pageMarker[2];
      currentSection = {
        title: `${pageMarker[1]} ${suffix}`,
        level: 2,
        sourceRef: `${fileName} · ${pageMarker[1]} ${suffix}`,
        page: kind === "page" ? num : null,
        slide: kind === "slide" ? num : null,
        cell: null,
        provenanceVerified: true,
        lines: [],
      };
    } else if (cellMarker) {
      if (currentSection.lines.length > 0) flushSection();
      currentSection = {
        title: `Cell ${cellMarker[1]} (${cellMarker[2]})`,
        level: 2,
        sourceRef: `${fileName} · Cell ${cellMarker[1]}`,
        page: null,
        slide: null,
        cell: Number(cellMarker[1]),
        provenanceVerified: true,
        lines: [],
      };
    } else if (texSection) {
      if (currentSection.lines.length > 0) flushSection();
      currentSection = {
        title: texSection[1].trim(),
        level: 2,
        sourceRef: `${fileName} · ${texSection[1].trim()}`,
        page: null,
        slide: null,
        cell: null,
        provenanceVerified: true,
        lines: [],
      };
    } else {
      currentSection.lines.push(line);
    }
  }
  flushSection();

  const formulas = extractFormulasFromText(text);
  const candidateCards = [];
  const seenFronts = new Set();

  const pushCandidate = (card) => {
    const front = String(card.front || "").trim();
    const back = String(card.back || "").trim();
    if (!front || !back || seenFronts.has(front)) return;
    seenFronts.add(front);
    const qualityReasons = Array.from(new Set([...(card.qualityReasons || []), ...assessQuality(`${front}\n${back}`)]));
    if (!card.provenanceVerified) qualityReasons.push("缺少可核页码/章节来源");
    const needsReview = Boolean(card.needsReview || qualityReasons.length > 0);
    candidateCards.push({
      cardType: card.cardType || (hasClozeSyntax(front) ? "cloze" : "basic"),
      front,
      back,
      hint: card.hint || "",
      steps: Array.isArray(card.steps) ? card.steps : [],
      tags: cleanTags(card.tags || [path.basename(fileName || "讲义", path.extname(fileName || ""))]),
      sourceRef: card.sourceRef || fileName || "",
      originType: card.originType || "summary", // excerpt | summary | inferred
      provenanceVerified: Boolean(card.provenanceVerified),
      needsReview,
      reviewReason: needsReview ? qualityReasons.join("；") : "",
      qualityReasons,
    });
  };

  // 1. Direct Obsidian/Mochi cards already present in the note (originType = excerpt)
  const options = { deckId: sanitizeSlug(fileName || "extract") };
  for (const block of text.split(/^\s*---+\s*$/m)) {
    if (candidateCards.length >= 20) break;
    const note = block.trim();
    const explicitBlock = /^(?:Q|问|题目)\s*[:：]|^\?\s*$|^(?:Step|推导|步骤)\s*\d*\s*[:：]/im.test(note);
    const source = explicitBlock ? note : note.split("\n")
      .filter(line => hasClozeSyntax(line) || /[^:\s]\s*:{2,3}\s*[^:\s]/.test(line))
      .join("\n");
    for (const card of parseMarkdownCards(source, options).slice(0, 20 - candidateCards.length)) {
      pushCandidate({
        ...card,
        sourceRef: card.sourceRef || fileName || "",
        originType: "excerpt",
        provenanceVerified: Boolean(card.sourceRef || fileName),
      });
    }
  }

  // 2. Section + Formula or Definition drafts
  for (const sec of outline) {
    if (candidateCards.length >= 25) break;
    if (!sec.fullText) continue;

    const secFormulas = extractFormulasFromText(sec.fullText);
    if (secFormulas.length > 0) {
      const topFormula = secFormulas.find((f) => f.display) || secFormulas[0];
      pushCandidate({
        cardType: "basic",
        front: `请写出「${sec.title}」的核心公式，并说明其适用条件与变量含义？`,
        back: `${topFormula.raw}\n\n讲义要点：${sec.fullText.slice(0, 420)}`,
        tags: [sec.title.slice(0, 24), "公式考点"],
        sourceRef: sec.sourceRef,
        originType: "summary",
        provenanceVerified: sec.provenanceVerified,
        qualityReasons: sec.qualityIssues,
      });
      continue;
    }

    // Definition / Theorem patterns inside section
    const defMatch = sec.fullText.match(
      /(?:^|\n)(?:[-*]\s*)?(?:\*\*)?(?:定义|定理|性质|核心结论|要点|Theorem|Definition|Lemma)\s*[:：]?\s*([^\n]{4,80})(?:\*\*)?[\n:：]([\s\S]{15,360})/i
    );
    if (defMatch) {
      pushCandidate({
        cardType: "basic",
        front: `简述「${defMatch[1].replace(/\*\*/g, "").trim()}」的核心结论与要点？`,
        back: defMatch[2].trim(),
        tags: [sec.title.slice(0, 24), "概念定义"],
        sourceRef: sec.sourceRef,
        originType: "excerpt",
        provenanceVerified: sec.provenanceVerified,
        qualityReasons: sec.qualityIssues,
      });
    } else if (sec.title && !/^(Page|Slide|Cell)\s+\d+/i.test(sec.title) && sec.fullText.length >= 30) {
      pushCandidate({
        cardType: "basic",
        front: `请总结「${sec.title}」的核心知识点与高频考点？`,
        back: sec.fullText.slice(0, 450),
        tags: [sec.title.slice(0, 24)],
        sourceRef: sec.sourceRef,
        originType: "inferred",
        provenanceVerified: sec.provenanceVerified,
        qualityReasons: sec.qualityIssues,
      });
    }
  }

  const sections = outline.map(({ id, title, level, sourceRef, page, slide, cell, provenanceVerified, charCount, qualityIssues, snippet }) => ({
    id, title, level, sourceRef, page, slide, cell, provenanceVerified, charCount, qualityIssues, snippet,
  }));

  const isPdf = String(format || "").toLowerCase() === "pdf";
  const pagesWithoutText = Array.isArray(meta?.pagesWithoutText) ? meta.pagesWithoutText : [];
  const totalPages = Number(meta?.pages || 0);
  const noTextExtracted = (isPdf && totalPages > 0 && pagesWithoutText.length === totalPages) || (!String(text || "").trim());
  const scannedPdf = {
    isScanned: Boolean(isPdf && totalPages > 0 && pagesWithoutText.length === totalPages),
    noTextExtracted: Boolean(noTextExtracted),
    pagesWithoutText,
    ocrGuidance: isPdf && pagesWithoutText.length > 0
      ? "未提取到文字（疑似扫描件或纯图页）。可使用本地 OCR（如 Tesseract / PaddleOCR）转为可检索 PDF 或 Markdown 后再导入；当前环境未内置 OCR 组件，不会将文件上传外网。"
      : "",
  };

  return {
    outline: sections,
    sections,
    scannedPdf,
    noTextExtracted: scannedPdf.noTextExtracted,
    ocrGuidance: scannedPdf.ocrGuidance,
    formulas,
    candidateCards,
  };
}

/**
 * Extract structured text, headings/pages, formulas, and candidate flashcards from lecture files.
 * Supports .md, .txt, .tex, .py, .csv, .ipynb natively in Node.js;
 * Supports .pdf, .pptx, .docx via `py -3` (`pypdf`, `python-pptx`, `python-docx`) with graceful errors.
 */
export async function extractLectureMaterial({ filePath, fileName, contentBase64, maxChars = 48000 } = {}) {
  const cap = Math.max(1000, Math.min(200_000, Number(maxChars) || 48000));
  let resolvedPath = filePath ? String(filePath).trim() : "";
  let tempDir = null;

  try {
    if (!resolvedPath && contentBase64) {
      const safeName = path.basename(String(fileName || "upload.txt").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_"));
      tempDir = mkdtempSync(path.join(os.tmpdir(), "ai-study-extract-"));
      resolvedPath = path.join(tempDir, safeName);
      const rawBuf = Buffer.from(String(contentBase64).replace(/^data:[^;]+;base64,/, ""), "base64");
      writeFileSync(resolvedPath, rawBuf);
    }

    if (!resolvedPath || !existsSync(resolvedPath)) {
      throw new Error(`Lecture file not found: '${resolvedPath || fileName || ""}'`);
    }

    const displayName = fileName ? path.basename(String(fileName)) : path.basename(resolvedPath);
    const ext = path.extname(resolvedPath).toLowerCase();
    let text = "";
    let meta = {};

    if ([".md", ".txt", ".tex", ".py", ".csv", ".json"].includes(ext)) {
      text = readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, "");
      meta = { lines: text.split(/\r?\n/).length };
    } else if (ext === ".ipynb") {
      const nb = JSON.parse(readFileSync(resolvedPath, "utf8").replace(/^\uFEFF/, ""));
      const cells = Array.isArray(nb.cells) ? nb.cells : [];
      const parts = [];
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (!c || typeof c !== "object") continue;
        const src = Array.isArray(c.source) ? c.source.join("") : String(c.source || "");
        parts.push(`--- Cell ${i + 1} (${c.cell_type || "code"}) ---\n${src}`);
      }
      text = parts.join("\n\n");
      meta = { cells: cells.length };
    } else if ([".pdf", ".pptx", ".docx"].includes(ext)) {
      const pyScript = [
        "import json, sys",
        "p, ext = sys.argv[1], sys.argv[2]",
        "chunks = []",
        "meta = {}",
        "try:",
        "    if ext == '.pdf':",
        "        from pypdf import PdfReader",
        "        r = PdfReader(p)",
        "        skipped = []",
        "        for idx, page in enumerate(r.pages, 1):",
        "            try: txt = (page.extract_text() or '').strip()",
        "            except Exception: txt = ''",
        "            if not txt: skipped.append(idx)",
        "            if txt:",
        "                chunks.append(f'=== Page {idx}/{len(r.pages)} ===\\n{txt}')",
        "        meta = {'pages': len(r.pages), 'pagesWithoutText': skipped}",
        "    elif ext == '.pptx':",
        "        from pptx import Presentation",
        "        prs = Presentation(p)",
        "        for idx, slide in enumerate(prs.slides, 1):",
        "            lines = []",
        "            for shape in slide.shapes:",
        "                if getattr(shape, 'has_text_frame', False):",
        "                    t = shape.text_frame.text.strip()",
        "                    if t: lines.append(t)",
        "                if getattr(shape, 'has_table', False):",
        "                    for row in shape.table.rows:",
        "                        lines.append(' | '.join(cell.text.strip() for cell in row.cells))",
        "            if lines:",
        "                chunks.append(f'=== Slide {idx}/{len(prs.slides)} ===\\n' + '\\n'.join(lines))",
        "        meta = {'slides': len(prs.slides)}",
        "    elif ext == '.docx':",
        "        import docx",
        "        d = docx.Document(p)",
        "        for para in d.paragraphs:",
        "            t = para.text.strip()",
        "            if t: chunks.append(t)",
        "        for table in d.tables:",
        "            for row in table.rows:",
        "                chunks.append(' | '.join(cell.text.strip() for cell in row.cells))",
        "        meta = {'paragraphs': len(d.paragraphs), 'tables': len(d.tables)}",
        "    print(json.dumps({'ok': True, 'meta': meta, 'text': '\\n\\n'.join(chunks)}, ensure_ascii=False))",
        "except ImportError as e:",
        "    print(json.dumps({'ok': False, 'error': f'Missing Python package for {ext}: {e}. Install pypdf, python-pptx and python-docx with pip.'}, ensure_ascii=False))",
        "except Exception as e:",
        "    print(json.dumps({'ok': False, 'error': f'Failed to extract {ext}: {e}'}, ensure_ascii=False))",
      ].join("\n");

      const pyCmd = process.platform === "win32" ? "py" : "python3";
      const pyArgs = process.platform === "win32"
        ? ["-3", "-X", "utf8", "-c", pyScript, resolvedPath, ext]
        : ["-c", pyScript, resolvedPath, ext];

      let stdout;
      try {
        const res = await execFileAsync(pyCmd, pyArgs, {
          timeout: 45_000,
          maxBuffer: 25 * 1024 * 1024,
          windowsHide: true,
        });
        stdout = res.stdout;
      } catch (err) {
        throw new Error(`Python extractor unavailable (${pyCmd}). Check Python 3, pypdf, python-pptx and python-docx. (${err.code || "execution failed"})`);
      }

      const parsed = JSON.parse(String(stdout || "{}").trim() || "{}");
      if (!parsed.ok) {
        throw new Error(parsed.error || `Failed to extract ${ext}`);
      }
      text = parsed.text || "";
      meta = parsed.meta || {};
    } else {
      throw new Error(
        `Unsupported file extension '${ext}'. Supported: .md, .txt, .tex, .py, .csv, .ipynb, .pdf, .pptx, .docx`
      );
    }

    const truncated = text.length > cap;
    const sliced = text.slice(0, cap);
    const studyText = ext === ".ipynb"
      ? sliced.replace(/^--- Cell \d+ \(code\) ---[\s\S]*?(?=^--- Cell \d+ \(|(?![\s\S]))/gm, "")
      : sliced;
    const analysis = analyzeExtractedText(studyText.replace(/```[\s\S]*?(?:```|$)/g, ""), displayName, {
      format: ext.slice(1),
      meta,
    });

    return {
      ok: true,
      fileName: displayName,
      format: ext.slice(1),
      meta,
      totalChars: text.length,
      truncated,
      content: sliced,
      outline: analysis.outline,
      sections: analysis.sections,
      scannedPdf: analysis.scannedPdf,
      noTextExtracted: analysis.noTextExtracted,
      ocrGuidance: analysis.ocrGuidance,
      formulas: analysis.formulas,
      candidateCards: analysis.candidateCards,
      candidates: analysis.candidateCards,
    };
  } finally {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}
