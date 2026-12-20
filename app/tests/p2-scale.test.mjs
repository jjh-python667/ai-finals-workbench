import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { StudyStore } from "../lib/store.mjs";
import { createStudyServer } from "../server.mjs";

function isolated(t) {
  const studyRoot = mkdtempSync(path.join(os.tmpdir(), "study-p2-"));
  const memoryPath = path.join(studyRoot, "isolated-memory.jsonl");
  t.after(() => rmSync(studyRoot, { recursive: true, force: true }));
  return { studyRoot, memoryPath };
}

function reqJson({ port, method = "GET", reqPath = "/", body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    if (payload !== null) {
      if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, method, path: reqPath, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("Wave 3 P2 Polish, Voluntary Copy-In & Scale (S20–S22)", () => {
  test("S20: Printable offline cheat sheet (JSON + HTML) excludes personal answers, exam room, student name, local paths & remote URLs", async (t) => {
    const opts = isolated(t);
    const srv = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port } = await srv.start();
    t.after(() => srv.stop().catch(() => {}));

    await srv.store.updateCourse("dl", { examDate: "2027-01-08", examRoom: "SECRET_EXAM_ROOM_302B" });
    await srv.store.addCards({
      deckId: "dl-sheet",
      courseId: "dl",
      cards: [
        {
          front: "缩放点积注意力公式？",
          back: "$\\text{Attention}(Q,K,V)=\\text{softmax}(QK^\\top/\\sqrt{d_k})V$",
          sourceRef: "C:\\Users\\AlicePrivate\\Notes\\Transformer_Ch4.pdf",
          tags: ["Attention"],
        },
      ],
    });
    await srv.store.addMistake({
      courseId: "dl",
      topic: "LayerNorm vs BatchNorm",
      question: "Transformer 中为什么常用 LayerNorm？",
      myError: "PERSONAL_PRIVATE_ANSWER_ALICE_ZHANG",
      correctKey: "LayerNorm 对单样本特征维归一化，不依赖 batch 大小。",
      correctBasis: "变长序列任务中 batch 统计量不稳定",
      source: "C:\\Users\\AlicePrivate\\Exams\\midterm.pdf",
      mastery: 1,
    });

    // JSON cheat sheet
    const jsonRes = await reqJson({ port, reqPath: "/api/courses/dl/cheat-sheet" });
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.json.privacy.includePersonalAnswers, false);
    assert.equal(jsonRes.json.privacy.includeExamRoom, false);
    assert.ok(jsonRes.json.formulas.length >= 2);
    assert.ok(jsonRes.json.weakChapters.length >= 1);
    assert.doesNotMatch(jsonRes.text, /SECRET_EXAM_ROOM_302B|PERSONAL_PRIVATE_ANSWER_ALICE_ZHANG|AlicePrivate/);
    // Provenance preserved as safe basename only (never host path)
    assert.ok(jsonRes.json.formulas.some((f) => f.sourceRef === "Transformer_Ch4.pdf"));

    // Printable standalone offline HTML
    const htmlRes = await reqJson({ port, reqPath: "/api/courses/dl/cheat-sheet?format=html" });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers["content-type"], /text\/html/);
    assert.match(htmlRes.text, /<details class="ans" open>/);
    assert.match(htmlRes.text, /<math[ >]/);
    const print = await reqJson({port, reqPath: "/api/courses/dl/cheat-sheet?format=html&print=1"});
    assert.match(print.text, /<msqrt>/);
    assert.doesNotMatch(print.text, /onclick=/);
    assert.ok(htmlRes.text.includes("@media print"));
    assert.equal(/https?:\/\//i.test(htmlRes.text), false, "Offline cheat sheet HTML MUST NOT reference any remote URLs");
    assert.doesNotMatch(htmlRes.text, /SECRET_EXAM_ROOM_302B|PERSONAL_PRIVATE_ANSWER_ALICE_ZHANG|AlicePrivate/);
  });

  test("S21: Voluntary local lecture copy-in (cancel writes 0, confirm creates independent copy surviving source deletion, zero TG scan)", async (t) => {
    const opts = isolated(t);
    const srv = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port } = await srv.start();
    t.after(() => srv.stop().catch(() => {}));

    // Create a user-selected file in an external temp "downloads" dir (never Telegram)
    const extDir = mkdtempSync(path.join(os.tmpdir(), "user-dl-select-"));
    t.after(() => rmSync(extDir, { recursive: true, force: true }));
    const srcFile = path.join(extDir, "ml-review-ch3.md");
    writeFileSync(srcFile, "# 支持向量机复习\n核技巧 :: 通过核函数隐式映射到高维特征空间 $K(x,z)=\\phi(x)^\\top\\phi(z)$\n", "utf8");

    // Step 1: Preview / cancel (confirmed: false) -> MUST write ZERO files into studyRoot
    const preview = await reqJson({
      port,
      method: "POST",
      reqPath: "/api/materials/import-copy",
      body: { sourcePath: srcFile, confirmed: false },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.previewOnly, true);
    assert.equal(preview.json.copied, false);
    assert.equal(existsSync(path.join(opts.studyRoot, preview.json.targetRelPath)), false);

    // Reject unsupported executable file
    const badExe = await reqJson({
      port,
      method: "POST",
      reqPath: "/api/materials/import-copy",
      body: { fileName: "macro.exe", contentBase64: Buffer.from("MZ").toString("base64"), confirmed: true },
    });
    assert.equal(badExe.status, 400);

    // Step 2: Confirmed copy -> creates independent copy in materials/imported/
    const confirmed = await reqJson({
      port,
      method: "POST",
      reqPath: "/api/materials/import-copy",
      body: { sourcePath: srcFile, confirmed: true },
    });
    assert.equal(confirmed.status, 201);
    assert.equal(confirmed.json.copied, true);
    assert.equal(confirmed.json.independentCopy, true);
    const copiedRel = confirmed.json.relPath;
    assert.ok(copiedRel.startsWith("materials/imported/"));

    // Step 3: Delete original file -> local copy MUST remain readable in /api/library, /api/library/file, and /api/extract!
    unlinkSync(srcFile);
    assert.equal(existsSync(srcFile), false);

    const lib = await reqJson({ port, reqPath: "/api/library" });
    assert.equal(lib.status, 200);
    assert.ok(lib.json.imported.some((f) => f.relPath === copiedRel));

    const previewFile = await reqJson({ port, reqPath: `/api/library/file?rel=${encodeURIComponent(copiedRel)}&format=json` });
    assert.equal(previewFile.status, 200);
    assert.ok(previewFile.json.content.includes("核技巧"));

    const extracted = await reqJson({ port, method: "POST", reqPath: "/api/extract", body: { relPath: copiedRel } });
    assert.equal(extracted.status, 200);
    assert.ok(extracted.json.candidateCards.some((c) => c.front === "核技巧"));
  });

  test("S22: Scale benchmark & exactness parity at 1,000 and 10,000 synthetic cards (zero skipped/duplicate IDs)", async (t) => {
    const metrics = {};
    for (const total of [1000, 10000]) {
      const opts = isolated(t);
      const st = new StudyStore(opts);
      const batch = Array.from({ length: total }, (_, i) => ({
        front: `ScaleCard ${total}-${i}: 矩阵形状 $X_{${i}}$`,
        back: `Answer ${total}-${i}`,
        tags: [i % 2 === 0 ? "ML" : "DL", `bucket-${i % 10}`],
        courseId: i % 2 === 0 ? "ml" : "dl",
      }));

      const tImport0 = performance.now();
      const added = await st.addCards({ deckId: `scale-${total}`, courseId: "ml", cards: batch });
      const batchImportMs = performance.now() - tImport0;
      assert.equal(added.createdCount, total);

      // Cold start reload timing
      const tCold0 = performance.now();
      const reloaded = new StudyStore(opts);
      const coldStartMs = performance.now() - tCold0;
      const allIds = Object.keys(reloaded.state.cards);
      assert.equal(allIds.length, total);
      assert.equal(new Set(allIds).size, total);

      // Queue timing
      const tQ0 = performance.now();
      const q = reloaded.getStudyQueue({ mode: "fsrs", limit: 50 });
      const queueMs = performance.now() - tQ0;
      assert.equal(q.count, 50);

      // Filter timing
      const tF0 = performance.now();
      const filtered = reloaded.listCards({ courseId: "dl", q: "ScaleCard", limit: 100 });
      const filterMs = performance.now() - tF0;
      assert.equal(filtered.length, 100);

      // 20 consecutive ratings timing (critical S22 metric vs baseline 1522ms @ 10k)
      const tR0 = performance.now();
      for (let i = 0; i < 20; i++) {
        await reloaded.reviewCard({ cardId: q.queue[i].id, rating: 3, mode: "fsrs" });
      }
      const ratings20Ms = performance.now() - tR0;

      // Exactness check after reload
      const verified = new StudyStore(opts);
      assert.equal(Object.keys(verified.state.cards).length, total);
      assert.equal(verified.state.reviewLogs.length, 20);
      assert.equal(verified.state.cards[q.queue[19].id].fsrs.reps, 1);

      const mem = process.memoryUsage();
      metrics[total] = {
        batchImportMs: Math.round(batchImportMs * 10) / 10,
        coldStartMs: Math.round(coldStartMs * 10) / 10,
        queueMs: Math.round(queueMs * 10) / 10,
        filterMs: Math.round(filterMs * 10) / 10,
        ratings20Ms: Math.round(ratings20Ms * 10) / 10,
        msPerRating: Math.round((ratings20Ms / 20) * 10) / 10,
        heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
        rssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      };
    }

    process.stdout.write(`S22_METRICS=${JSON.stringify(metrics)}\n`);
    assert.ok(metrics[10000].ratings20Ms < 5000, `Expected 10k 20-rating latency < 5000ms, got ${metrics[10000].ratings20Ms}ms`);
    assert.ok(metrics[10000].filterMs < 500, `Expected 10k filter latency < 500ms, got ${metrics[10000].filterMs}ms`);
  });
});
