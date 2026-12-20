#!/usr/bin/env node
/**
 * AI 期末冲刺工作台 — Local HTTP Server (127.0.0.1:18777)
 * Zero external npm dependencies (Node.js built-ins only).
 * Strict loopback binding, Host & same-origin CSRF guards, path traversal protection, offline CSP.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { calculateRequiredExamScore } from "./lib/finals.mjs";
import { extractLectureMaterial } from "./lib/parsers.mjs";
import { generateDerivationVariant } from "./lib/practice-templates.mjs";
import { StudyStore, safeResolveInside } from "./lib/store.mjs";

const execFileAsync = promisify(execFile);

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STUDY_ROOT = path.resolve(APP_DIR, "..");
const PUBLIC_DIR = path.join(APP_DIR, "public");
const VENDOR_KATEX_DIR = path.join(APP_DIR, "vendor", "katex");
const ASSETS_DIR = path.join(APP_DIR, "assets");
const SCRIPTS_DIR = path.join(APP_DIR, "scripts");

const SERVICE_NAME = "ai-study-workbench";
const SERVICE_VERSION = "1.0.0";
const OFFLINE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".tex": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".ipynb": "application/json; charset=utf-8",
};

const OPEN_FOLDER_WHITELIST = new Set(["", ".", "study", "flashcards", "papers", "visuals", "courses", "materials"]);
const LIBRARY_READ_WHITELIST = new Set(["courses", "papers", "visuals", "materials", "flashcards", "docs", "mistakes.md"]);

let cachedHasPythonPy = null;
function detectPythonPy() {
  if (cachedHasPythonPy !== null) return cachedHasPythonPy;
  try {
    const cmd = process.platform === "win32" ? "py" : "python3";
    const args = process.platform === "win32" ? ["-3", "--version"] : ["--version"];
    const res = spawnSync(cmd, args, { timeout: 3000, windowsHide: true, encoding: "utf8" });
    cachedHasPythonPy = res.status === 0;
  } catch {
    cachedHasPythonPy = false;
  }
  return cachedHasPythonPy;
}

function getMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message, extra = null) {
  const payload = { ok: false, error: String(message || "Internal server error") };
  if (extra && typeof extra === "object") Object.assign(payload, extra);
  sendJson(res, statusCode, payload);
}

function serveFile(res, absPath, { csp = false, downloadName = null, cacheControl = "no-cache" } = {}) {
  if (!existsSync(absPath)) {
    return sendError(res, 404, "File not found");
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    return sendError(res, 404, "Not a file");
  }
  const headers = {
    "Content-Type": getMimeType(absPath),
    "Content-Length": st.size,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
  };
  if (csp || path.extname(absPath).toLowerCase() === ".html") {
    headers["Content-Security-Policy"] = csp === "preview"
      ? "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
      : OFFLINE_CSP;
  }
  if (downloadName) {
    headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  }
  res.writeHead(200, headers);
  createReadStream(absPath).on("error", () => res.destroy()).pipe(res);
}

async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Request payload exceeds limit (${Math.round(maxBytes / 1024 / 1024)} MB).`);
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Malformed JSON request body.");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function isValidLoopbackHost(host, port) {
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(host || "");
  return match && Number(match[2] ?? 80) === port;
}

function isAllowedOriginUrl(urlStr, host, originOnly = false) {
  try {
    const parsed = new URL(String(urlStr).trim());
    return !parsed.username && !parsed.password && parsed.origin === new URL(`http://${host}`).origin
      && (!originOnly || urlStr === parsed.origin);
  } catch {
    return false;
  }
}

function hasRawTraversal(rawUrl) {
  const pathPart = String(rawUrl || "").split("?")[0];
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return true;
  if (/(^|\/)\.\.(\/|$)/.test(decoded)) return true;
  return false;
}

function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    const err = new Error("Malformed URL parameter encoding.");
    err.statusCode = 400;
    throw err;
  }
}

function parseBoolParam(val) {
  return val === "1" || val === "true" || val === "yes";
}

function checkLibraryWhitelist(relPath) {
  const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || path.isAbsolute(relPath) || clean.includes(":") || clean.split("/").some(p => !p || /[ .]$/.test(p))) return false;
  const top = clean.split("/")[0].toLowerCase();
  return LIBRARY_READ_WHITELIST.has(top) && (top !== "mistakes.md" || !clean.includes("/"));
}

function resolveLibraryFile(root, input) {
  const abs = safeResolveInside(root, input);
  if (!abs || !checkLibraryWhitelist(path.relative(root, abs))) return null;
  if (existsSync(abs) && !checkLibraryWhitelist(path.relative(realpathSync(root), realpathSync(abs)))) return null;
  return abs;
}

/**
 * Create a self-contained Study HTTP server instance (safe for both production and isolated tests).
 */
export function createStudyServer({
  studyRoot = process.env.AI_STUDY_ROOT || DEFAULT_STUDY_ROOT,
  memoryPath = process.env.AI_STUDY_MEMORY_PATH || path.resolve(studyRoot, "..", "..", "shared", "ai-study-memory.jsonl"),
  host = "127.0.0.1",
  port = Number(process.env.AI_STUDY_PORT) || 18777,
  disableShell = process.env.AI_STUDY_DISABLE_SHELL === "1",
} = {}) {
  const store = new StudyStore({ studyRoot, memoryPath });
  const katexOffline = existsSync(path.join(VENDOR_KATEX_DIR, "katex.min.js"));

  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const rawUrl = req.url || "/";

      // 1. Strict Loopback Host Header Check (anti-DNS-rebinding)
      if (!isValidLoopbackHost(req.headers.host, server.address()?.port || boundPort)
          || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
        return sendError(res, 403, "Forbidden Host header: only 127.0.0.1 or localhost allowed.");
      }

      // 2. Raw URL path traversal guard (before URL normalization strips `..`)
      if (hasRawTraversal(rawUrl)) {
        return sendError(res, 403, "Forbidden path traversal.");
      }

      // 3. Same-origin CSRF guard on all mutating methods + preflight rejection
      if (method === "OPTIONS") {
        return sendError(res, 403, "Cross-origin preflight requests are disabled.");
      }
      if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        const origin = req.headers.origin;
        const referer = req.headers.referer;
        if (req.headers["sec-fetch-site"] === "cross-site") return sendError(res, 403, "Forbidden cross-site request.");
        if (req.headers["content-type"] && !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"])) {
          return sendError(res, 415, "Expected application/json.");
        }
        if (origin !== undefined && !isAllowedOriginUrl(origin, req.headers.host, true)) {
          return sendError(res, 403, "Forbidden cross-origin request (Origin mismatch).");
        }
        if (referer !== undefined && !isAllowedOriginUrl(referer, req.headers.host)) {
          return sendError(res, 403, "Forbidden cross-origin request (Referer mismatch).");
        }
      }

      const url = new URL(rawUrl, `http://${req.headers.host}`);
      const pathname = url.pathname;
      const query = url.searchParams;
      if (["/api/bootstrap", "/api/study/queue", "/api/decks", "/api/cards", "/api/exam/generate", "/api/exam/draft", "/api/exam/attempts/active", "/api/sync/conflicts"].includes(pathname)) {
        store.refreshIfChanged();
      }

      // =====================================================================
      // Static Assets: /favicon.ico, /vendor/katex/*, and SPA /
      // =====================================================================

      if (method === "GET" && pathname === "/favicon.ico") {
        const icoPath = path.join(ASSETS_DIR, "study-hub.ico");
        return serveFile(res, icoPath, { cacheControl: "public, max-age=86400" });
      }

      if (method === "GET" && pathname.startsWith("/vendor/katex/")) {
        const rel = pathname.slice("/vendor/katex/".length);
        const abs = safeResolveInside(VENDOR_KATEX_DIR, rel);
        if (!abs) return sendError(res, 403, "Forbidden vendor path.");
        return serveFile(res, abs, { cacheControl: "public, max-age=604800" });
      }

      if (method === "GET" && !pathname.startsWith("/api/")) {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const abs = safeResolveInside(PUBLIC_DIR, rel);
        if (!abs) return sendError(res, 403, "Forbidden public path.");
        if (existsSync(abs) && statSync(abs).isFile()) {
          return serveFile(res, abs, { csp: path.extname(abs).toLowerCase() === ".html" });
        }
        // SPA fallback for client routes (only if no file extension)
        if (!path.extname(rel)) {
          const indexHtml = path.join(PUBLIC_DIR, "index.html");
          if (existsSync(indexHtml)) {
            return serveFile(res, indexHtml, { csp: true });
          }
          const fallback = Buffer.from(
            `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>AI 期末冲刺工作台</title><link rel="icon" href="/favicon.ico"></head><body><h1>AI 期末冲刺工作台后端已就绪</h1><p>API Health: <a href="/api/health">/api/health</a></p></body></html>`,
            "utf8"
          );
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": fallback.length,
            "Content-Security-Policy": OFFLINE_CSP,
          });
          return res.end(fallback);
        }
        return sendError(res, 404, "Asset not found");
      }

      // =====================================================================
      // System & Health Endpoints
      // =====================================================================

      if (method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          studyRoot: store.studyRoot,
          nodeVersion: process.version,
          hasPythonPy: detectPythonPy(),
          katexOffline,
          port: server.address()?.port || boundPort,
        });
      }

      if (method === "GET" && pathname === "/api/bootstrap") {
        const planOptions = {
          todayBudgetMin: query.get("todayBudgetMin") ?? undefined,
          pinnedCourseId: query.get("pinnedCourseId") || undefined,
          deferredCourseIds: query.get("deferredCourseIds") || undefined,
          minutesPerCard: query.get("minutesPerCard") ? Number(query.get("minutesPerCard")) : undefined,
          minutesPerMistake: query.get("minutesPerMistake") ? Number(query.get("minutesPerMistake")) : undefined,
        };
        return sendJson(res, 200, { ok: true, ...store.getBootstrap(new Date(), planOptions) });
      }

      if (method === "GET" && pathname === "/api/finals/plan") {
        const now = new Date();
        const finals = store.getFinalsPlan({
          todayBudgetMin: query.get("todayBudgetMin") ?? undefined,
          pinnedCourseId: query.get("pinnedCourseId") || undefined,
          deferredCourseIds: query.get("deferredCourseIds") || undefined,
          minutesPerCard: query.get("minutesPerCard") ? Number(query.get("minutesPerCard")) : undefined,
          minutesPerMistake: query.get("minutesPerMistake") ? Number(query.get("minutesPerMistake")) : undefined,
        }, now);
        return sendJson(res, 200, { ok: true, finals, serverNow: now.toISOString() });
      }

      if (method === "PATCH" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const settings = await store.updateSettings(body);
        return sendJson(res, 200, { ok: true, settings });
      }

      if (method === "POST" && pathname === "/api/sync") {
        const result = store.syncFlashcards({ saveIfChanged: true });
        return sendJson(res, 200, result);
      }

      if (method === "GET" && pathname === "/api/sync/conflicts") {
        const conflicts = store.listSyncConflicts();
        return sendJson(res, 200, { ok: true, count: conflicts.length, conflicts });
      }

      const syncConflictResolveMatch = pathname.match(/^\/api\/sync\/conflicts\/([^/]+)\/resolve$/);
      if (method === "POST" && syncConflictResolveMatch) {
        const cardId = decodeSegment(syncConflictResolveMatch[1]);
        const body = await readJsonBody(req);
        const result = await store.resolveSyncConflict(cardId, body || {});
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/system/open-folder") {
        const body = await readJsonBody(req);
        const rawTarget = String(body.target ?? body.folder ?? body.subDir ?? "").trim();
        const normalizedKey = rawTarget.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
        if (!OPEN_FOLDER_WHITELIST.has(normalizedKey)) {
          return sendError(
            res,
            403,
            `Forbidden folder target '${rawTarget}'. Allowed: Study root, flashcards, papers, visuals, courses.`
          );
        }
        const targetDir =
          normalizedKey === "" || normalizedKey === "." || normalizedKey === "study"
            ? store.studyRoot
            : safeResolveInside(store.studyRoot, normalizedKey);
        if (!targetDir) {
          return sendError(res, 403, "Forbidden folder path.");
        }
        if (!disableShell && !body.dryRun) {
          if (process.platform === "win32") {
            const child = spawn("explorer.exe", [targetDir], { detached: true, stdio: "ignore", windowsHide: true });
            child.unref();
          }
        }
        return sendJson(res, 200, { ok: true, openedPath: targetDir, dryRun: Boolean(disableShell || body.dryRun) });
      }

      if (method === "POST" && pathname === "/api/system/refresh-shortcut") {
        const scriptPath = path.join(SCRIPTS_DIR, "create-shortcut.ps1");
        if (!existsSync(scriptPath)) {
          return sendError(res, 404, "Shortcut script not found.");
        }
        if (disableShell) {
          return sendJson(res, 200, { ok: true, skipped: true, scriptPath });
        }
        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
          { timeout: 15_000, windowsHide: true }
        );
        return sendJson(res, 200, { ok: true, output: stdout.trim() });
      }

      if (method === "GET" && pathname === "/api/backup/export") {
        const backup = store.exportBackup();
        const body = Buffer.from(`${JSON.stringify(backup, null, 2)}\n`, "utf8");
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.length,
          "Content-Disposition": `attachment; filename="ai-study-backup-${stamp}.json"`,
          "Cache-Control": "no-store",
        });
        return res.end(body);
      }

      if (method === "POST" && pathname === "/api/backup/preview") {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        const result = store.previewBackupImport(body);
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/backup/import") {
        const body = await readJsonBody(req, 20 * 1024 * 1024);
        const result = await store.importBackup(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // =====================================================================
      // Flashcards, Decks & FSRS-5 Endpoints
      // =====================================================================

      if (method === "GET" && pathname === "/api/decks") {
        return sendJson(res, 200, { ok: true, decks: store.getDecksWithStats() });
      }

      if (method === "POST" && pathname === "/api/decks/import") {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const result = await store.importDeck(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      const deckExportMatch = pathname.match(/^\/api\/decks\/([^/]+)\/export$/);
      if (method === "GET" && deckExportMatch) {
        const deckId = decodeSegment(deckExportMatch[1]);
        const format = query.get("format") || "anki-tsv";
        const exported = store.exportDeck(deckId, format);
        const buf = Buffer.from(exported.body, "utf8");
        const headers = {
          "Content-Type": exported.contentType,
          "Content-Length": buf.length,
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        };
        if (exported.contentType.startsWith("text/html")) {
          headers["Content-Security-Policy"] = OFFLINE_CSP;
        }
        res.writeHead(200, headers);
        return res.end(buf);
      }

      if (method === "GET" && pathname === "/api/cards") {
        const cards = store.listCards({
          deckId: query.get("deckId") || undefined,
          courseId: query.get("courseId") || undefined,
          tag: query.get("tag") || undefined,
          filter: query.get("filter") || "all",
          q: query.get("q") || undefined,
          offset: query.get("offset") ? Number(query.get("offset")) : 0,
          limit: query.get("limit") ? Number(query.get("limit")) : 0,
        });
        return sendJson(res, 200, { ok: true, total: cards.length, cards });
      }

      if (method === "POST" && pathname === "/api/cards") {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const result = await store.addCards(body);
        return sendJson(res, 201, { ok: true, ...result });
      }

      const cardIdMatch = pathname.match(/^\/api\/cards\/([^/]+)$/);
      if (cardIdMatch) {
        const cardId = decodeSegment(cardIdMatch[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const card = await store.updateCard(cardId, body);
          return sendJson(res, 200, { ok: true, card });
        }
        if (method === "DELETE") {
          const result = await store.deleteCard(cardId);
          return sendJson(res, 200, { ok: true, ...result });
        }
      }

      if (method === "GET" && pathname === "/api/study/queue") {
        const rescheduleParam = query.get("reschedule");
        const result = store.getStudyQueue({
          mode: query.get("mode") || "fsrs",
          filter: query.get("filter") || "all",
          deckId: query.get("deckId") || undefined,
          courseId: query.get("courseId") || undefined,
          tag: query.get("tag") || undefined,
          onlyLeeches: parseBoolParam(query.get("onlyLeeches")),
          cardId: query.get("cardId") || undefined,
          onlyMistakes: parseBoolParam(query.get("onlyMistakes")),
          offset: query.get("offset"),
          cursor: query.get("cursor") ?? undefined,
          limit: query.get("limit") ? Number(query.get("limit")) : 50,
          cramSessionId: query.get("cramSessionId") || undefined,
          reschedule: rescheduleParam !== null ? parseBoolParam(rescheduleParam) : undefined,
          resetSession: parseBoolParam(query.get("resetSession")),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === "POST" && pathname === "/api/study/bury-siblings") {
        const body = await readJsonBody(req);
        const result = await store.burySiblings(body || {});
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/study/unbury-siblings") {
        const body = await readJsonBody(req);
        const result = await store.unburySiblings(body || {});
        return sendJson(res, 200, result);
      }

      if (method === "GET" && (pathname === "/api/study/demo-sample" || pathname === "/api/practice/templates" || pathname === "/api/study/derivation-variants")) {
        return sendJson(res, 200, store.getPracticeTemplates());
      }

      if (method === "POST" && pathname === "/api/practice/variant") {
        const body = await readJsonBody(req);
        const variant = generateDerivationVariant(body || {});
        return sendJson(res, 200, { ok: true, variant });
      }

      if (method === "GET" && pathname === "/api/study/cram/active") {
        const session = store.getActiveCramSession();
        return sendJson(res, 200, { ok: true, cramSession: session });
      }

      const cramSessionMatch = pathname.match(/^\/api\/study\/cram\/([^/]+)$/);
      if (method === "PATCH" && cramSessionMatch) {
        const sessionId = decodeSegment(cramSessionMatch[1]);
        const body = await readJsonBody(req);
        const cramSession = await store.updateCramSession(sessionId, body || {});
        return sendJson(res, 200, { ok: true, cramSession });
      }

      if (method === "POST" && pathname === "/api/study/review") {
        const body = await readJsonBody(req);
        const result = await store.reviewCard(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === "POST" && pathname === "/api/study/undo") {
        const body = await readJsonBody(req);
        const result = await store.undoLastReview(body?.undoToken);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // =====================================================================
      // Mock Exam Endpoints (S01-S04: Versioned Drafts + Idempotent Submit)
      // =====================================================================

      if (method === "POST" && pathname === "/api/exam/generate") {
        const body = await readJsonBody(req);
        const now = new Date();
        const exam = store.generateExam(body, now);
        return sendJson(res, 200, { ok: true, exam, draft: exam, serverNow: now.toISOString() });
      }

      if (method === "GET" && (pathname === "/api/exam/draft" || pathname === "/api/exam/attempts/active")) {
        const result = store.getActiveExamDraft({ attemptId: query.get("attemptId") || null });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if ((method === "PUT" || method === "POST") && pathname === "/api/exam/draft") {
        const body = await readJsonBody(req);
        const result = await store.saveExamDraft(body || {});
        return sendJson(res, 200, result);
      }

      if (method === "GET" && pathname === "/api/exam/draft/export") {
        const exported = store.exportExamDraft({ attemptId: query.get("attemptId") || null });
        const buf = Buffer.from(exported.body, "utf8");
        res.writeHead(200, {
          "Content-Type": exported.contentType,
          "Content-Length": buf.length,
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(exported.filename)}`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return res.end(buf);
      }

      if (method === "DELETE" && pathname === "/api/exam/draft") {
        const body = await readJsonBody(req);
        const result = await store.abandonExamDraft({ attemptId: body?.attemptId || query.get("attemptId") || null, draftVersion: body?.draftVersion });
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/exam/draft/abandon") {
        const body = await readJsonBody(req);
        const result = await store.abandonExamDraft({ attemptId: body?.attemptId || null, draftVersion: body?.draftVersion });
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/exam/submit") {
        const body = await readJsonBody(req);
        const result = await store.submitExam(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === "GET" && pathname === "/api/exam/history") {
        return sendJson(res, 200, { ok: true, history: store.state.examHistory });
      }

      // =====================================================================
      // Mistakes Endpoints (100% compatible with ai-study-mcp.mjs)
      // =====================================================================

      if (method === "GET" && pathname === "/api/mistakes") {
        const result = store.listMistakes({
          courseId: query.get("courseId") || undefined,
          course: query.get("course") || undefined,
          maxMastery: query.get("maxMastery") ?? undefined,
          q: query.get("q") || undefined,
          needsConfirmation: query.get("needsConfirmation") ?? undefined,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === "POST" && pathname === "/api/mistakes") {
        const body = await readJsonBody(req);
        const result = await store.addMistake(body);
        return sendJson(res, 201, { ok: true, ...result });
      }

      const mistakeToCardMatch = pathname.match(/^\/api\/mistakes\/([^/]+)\/to-card$/);
      if (method === "POST" && mistakeToCardMatch) {
        const mistakeId = decodeSegment(mistakeToCardMatch[1]);
        const body = await readJsonBody(req);
        const result = await store.convertMistakeToCard(mistakeId, body || {});
        return sendJson(res, 200, { ok: true, ...result });
      }

      const mistakeConfirmCourseMatch = pathname.match(/^\/api\/mistakes\/([^/]+)\/confirm-course$/);
      if (method === "POST" && mistakeConfirmCourseMatch) {
        const mistakeId = decodeSegment(mistakeConfirmCourseMatch[1]);
        const body = await readJsonBody(req);
        const result = await store.confirmMistakeCourse(mistakeId, body || {});
        return sendJson(res, 200, { ok: true, ...result });
      }

      const mistakeAttemptsMatch = pathname.match(/^\/api\/mistakes\/([^/]+)\/attempts$/);
      if (method === "POST" && mistakeAttemptsMatch) {
        const mistakeId = decodeSegment(mistakeAttemptsMatch[1]);
        const body = await readJsonBody(req);
        const result = await store.recordMistakeAttempt(mistakeId, body || {});
        return sendJson(res, 200, result);
      }

      const mistakeVariantMatch = pathname.match(/^\/api\/mistakes\/([^/]+)\/variant$/);
      if ((method === "POST" || method === "GET") && mistakeVariantMatch) {
        const mistakeId = decodeSegment(mistakeVariantMatch[1]);
        const result = store.generateMistakeVariant(mistakeId);
        return sendJson(res, 200, result);
      }

      const mistakeIdMatch = pathname.match(/^\/api\/mistakes\/([^/]+)$/);
      if (mistakeIdMatch) {
        const mistakeId = decodeSegment(mistakeIdMatch[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const result = await store.updateMistake(mistakeId, body);
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (method === "DELETE") {
          const result = await store.deleteMistake(mistakeId);
          return sendJson(res, 200, { ok: true, ...result });
        }
      }

      // =====================================================================
      // Courses & Pomodoro Sessions
      // =====================================================================

      if (method === "GET" && pathname === "/api/courses") {
        return sendJson(res, 200, { ok: true, courses: store.getCoursesWithStats() });
      }

      if (method === "POST" && pathname === "/api/courses") {
        const body = await readJsonBody(req);
        const course = await store.createCourse(body);
        return sendJson(res, 201, { ok: true, course });
      }

      if (method === "POST" && pathname === "/api/courses/score-calc") {
        const body = await readJsonBody(req);
        const result = calculateRequiredExamScore(body || {});
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === "POST" && pathname === "/api/courses/migrate-legacy") {
        const body = await readJsonBody(req);
        const result = await store.migrateLegacyCourses(body || {});
        return sendJson(res, 200, result);
      }

      if (method === "GET" && pathname === "/api/courses/migration-backup") {
        const backup = store.getLatestCourseMigrationBackup(query.get("backupId") || null);
        if (!backup) return sendError(res, 404, "No course migration backup available.");
        const body = Buffer.from(`${JSON.stringify(backup, null, 2)}\n`, "utf8");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.length,
          "Content-Disposition": `attachment; filename="course-migration-backup-${backup.id}.json"`,
          "Cache-Control": "no-store",
        });
        return res.end(body);
      }

      if (method === "POST" && pathname === "/api/courses/migration-rollback") {
        const body = await readJsonBody(req);
        const result = await store.rollbackCourseMigration(body || {});
        return sendJson(res, 200, result);
      }

      const courseCheatSheetMatch = pathname.match(/^\/api\/courses\/([^/]+)\/cheat-sheet$/);
      if (method === "GET" && courseCheatSheetMatch) {
        const courseId = decodeSegment(courseCheatSheetMatch[1]);
        const sheet = store.buildCourseCheatSheet(courseId, {
          includePersonalAnswers: parseBoolParam(query.get("includePersonalAnswers")),
          includeExamRoom: parseBoolParam(query.get("includeExamRoom")),
        });
        if (String(query.get("format") || "").toLowerCase() === "html") {
          const html = store.renderCourseCheatSheetHtml(sheet, { printOnly: query.get("print") === "1" });
          const buf = Buffer.from(html, "utf8");
          const fname = `${sheet.course.name || sheet.course.id}-考前最后一页.html`;
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": buf.length,
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`,
            "Content-Security-Policy": OFFLINE_CSP,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return res.end(buf);
        }
        return sendJson(res, 200, sheet);
      }

      const courseIdMatch = pathname.match(/^\/api\/courses\/([^/]+)$/);
      if (courseIdMatch) {
        const courseId = decodeSegment(courseIdMatch[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const course = await store.updateCourse(courseId, body);
          return sendJson(res, 200, { ok: true, course });
        }
        if (method === "DELETE") {
          const removed = await store.deleteCourse(courseId);
          return sendJson(res, 200, { ok: true, removed });
        }
      }

      if (method === "GET" && pathname === "/api/sessions") {
        return sendJson(res, 200, { ok: true, sessions: store.state.studySessions });
      }

      if (method === "POST" && pathname === "/api/sessions") {
        const body = await readJsonBody(req);
        const result = await store.addSession(body);
        return sendJson(res, result.idempotentReplay ? 200 : 201, { ok: true, ...result });
      }

      // =====================================================================
      // Library, Safe File Preview & Lecture Extractor
      // =====================================================================

      if (method === "GET" && pathname === "/api/library") {
        return sendJson(res, 200, { ok: true, ...store.scanLibrary() });
      }

      if (method === "POST" && pathname === "/api/materials/import-copy") {
        const body = await readJsonBody(req, 35 * 1024 * 1024);
        const result = store.importMaterialCopy(body || {});
        return sendJson(res, result.copied ? 201 : 200, result);
      }

      if (method === "GET" && pathname === "/api/library/file") {
        const rel = query.get("rel") || "";
        if (!rel || !checkLibraryWhitelist(rel)) {
          return sendError(res, 403, "Forbidden library file path.");
        }
        const abs = resolveLibraryFile(store.studyRoot, rel);
        if (!abs) {
          return sendError(res, 403, "Forbidden library path traversal.");
        }
        if (!existsSync(abs) || !statSync(abs).isFile()) {
          return sendError(res, 404, "Library file not found.");
        }
        if (query.get("format") === "json") {
          const text = readFileSync(abs, "utf8");
          return sendJson(res, 200, {
            ok: true,
            relPath: rel,
            name: path.basename(abs),
            mime: getMimeType(abs),
            content: text,
          });
        }
        return serveFile(res, abs, { csp: /\.(?:html?|svg)$/i.test(abs) ? "preview" : false });
      }

      if (method === "POST" && pathname === "/api/extract") {
        const body = await readJsonBody(req, 25 * 1024 * 1024);
        let safeFilePath = null;
        const requestedPath = body.relPath || body.filePath || "";
        if (requestedPath) {
          const abs = resolveLibraryFile(store.studyRoot, String(requestedPath));
          if (!abs) {
            return sendError(res, 403, "Forbidden extract path: file must be in a library folder.");
          }
          safeFilePath = abs;
        }
        const extracted = await extractLectureMaterial({
          filePath: safeFilePath || undefined,
          fileName: body.fileName,
          contentBase64: body.contentBase64,
          maxChars: body.maxChars,
        });
        return sendJson(res, 200, store.enrichExtractedCandidates(extracted, body.deckId || ""));
      }

      if (method === "GET" && pathname === "/api/import/batches") {
        return sendJson(res, 200, { ok: true, batches: store.listImportBatches() });
      }

      if (method === "POST" && pathname === "/api/import/batch") {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const result = await store.commitImportBatch(body || {});
        return sendJson(res, result.idempotentReplay ? 200 : 201, result);
      }

      const importBatchMatch = pathname.match(/^\/api\/import\/batch\/([^/]+)$/);
      if (method === "DELETE" && importBatchMatch) {
        const batchId = decodeSegment(importBatchMatch[1]);
        const result = await store.deleteImportBatch(batchId);
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/advisor/query") {
        const body = await readJsonBody(req);
        const result = store.queryAdvisor(body || {});
        return sendJson(res, 200, result);
      }

      // =====================================================================
      // Knowledge Graph (Strictly Read-Only)
      // =====================================================================

      if (method === "GET" && pathname === "/api/memory") {
        return sendJson(res, 200, { ok: true, ...store.readMemoryGraph() });
      }

      return sendError(res, 404, `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const code = Number(err?.statusCode) || (/not found/i.test(err?.message || "") ? 404 : /required|invalid|malformed|cannot|empty|nothing to undo|unsupported/i.test(err?.message || "") ? 400 : 500);
      return sendError(res, code, err?.message || "Internal server error", err?.payload || null);
    }
  });

  return {
    server,
    store,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          boundPort = addr.port;
          resolve({ host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

// ===========================================================================
// CLI Entrypoint
// ===========================================================================

function parseCliArgs(argv) {
  const opts = {
    port: Number(process.env.AI_STUDY_PORT) || 18777,
    studyRoot: process.env.AI_STUDY_ROOT || DEFAULT_STUDY_ROOT,
    noOpen: process.env.AI_STUDY_NO_OPEN === "1",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]) || opts.port;
    } else if (a.startsWith("--port=")) {
      opts.port = Number(a.slice("--port=".length)) || opts.port;
    } else if (a === "--study-root" && argv[i + 1]) {
      opts.studyRoot = argv[++i];
    } else if (a.startsWith("--study-root=")) {
      opts.studyRoot = a.slice("--study-root=".length);
    } else if (a === "--no-open") {
      opts.noOpen = true;
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const instance = createStudyServer({
    studyRoot: opts.studyRoot,
    port: opts.port,
    host: "127.0.0.1",
  });
  instance
    .start()
    .then(({ url }) => {
      process.stdout.write(`[${SERVICE_NAME}] Listening on ${url} (studyRoot=${instance.store.studyRoot})\n`);
      if (!opts.noOpen && process.platform === "win32") {
        const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
        child.unref();
      }
    })
    .catch((err) => {
      process.stderr.write(`[${SERVICE_NAME}] Failed to start: ${err.message}\n`);
      process.exit(1);
    });
}
