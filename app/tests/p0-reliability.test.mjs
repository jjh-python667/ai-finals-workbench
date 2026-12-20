import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { CardState } from "../lib/fsrs.mjs";
import { StudyStore } from "../lib/store.mjs";
import { createStudyServer } from "../server.mjs";

function isolated(t) {
  const studyRoot = mkdtempSync(path.join(os.tmpdir(), "study-p0-"));
  const memoryPath = path.join(studyRoot, "isolated-memory.jsonl");
  t.after(() => rmSync(studyRoot, { recursive: true, force: true }));
  return { studyRoot, memoryPath };
}

function reqJson({ port, method = "GET", reqPath = "/", body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      Host: `127.0.0.1:${port}`,
      ...headers,
    };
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

describe("Wave 1 P0 Reliability (S01–S08)", () => {
  test("S01–S03: Exam draft persistence, closed-book hiding, absolute deadline, multi-tab 409, export, abandon, restart recovery", async (t) => {
    const opts = isolated(t);
    const server1 = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port: port1 } = await server1.start();
    t.after(() => server1.stop().catch(() => {}));

    // Seed 3 cards including a cloze card with hint
    const added = await reqJson({
      port: port1,
      method: "POST",
      reqPath: "/api/cards",
      body: {
        deckId: "exam-p0",
        courseId: "ml",
        cards: [
          { front: "矩阵 $X(32\\times 128)$ 乘 $W(128\\times 64)$ 的输出形状？", back: "$32\\times 64$", hint: "保留外维", steps: ["内维 128 匹配", "外维得 32x64"], tags: ["维度"] },
          { front: "Softmax 梯度是 {{c1::p_i - y_i::SECRET_HINT}}", back: "交叉熵对 logits 的梯度为 $p_i - y_i$", hint: "SECRET_CARD_HINT", tags: ["梯度"] },
          { front: "贝叶斯公式分母是什么？", back: "全概率边缘分布 $P(B)$", hint: "归一化", tags: ["贝叶斯"] },
        ],
      },
    });
    assert.equal(added.status, 201);

    // Generate exam
    const gen = await reqJson({
      port: port1,
      method: "POST",
      reqPath: "/api/exam/generate",
      body: { count: 3, timeLimitMin: 10, mode: "mixed", includeMistakes: false, title: "S01 恢复测试卷" },
    });
    assert.equal(gen.status, 200);
    const exam = gen.json.exam;
    assert.ok(exam.attemptId);
    assert.equal(exam.phase, "running");
    assert.equal(exam.draftVersion, 1);
    assert.equal(exam.questions.length, 3);
    assert.equal(new Set(exam.questions.map((q) => q.questionId)).size, 3);
    assert.ok(Date.parse(exam.deadlineAt) > Date.now());

    // Closed-book safety: running payload MUST NOT leak back, hint, steps, or cloze answer/hint
    for (const q of exam.questions) {
      assert.equal(q.back, undefined);
      assert.equal(q.hint, undefined);
      assert.equal(q.steps, undefined);
      assert.doesNotMatch(q.front, /p_i - y_i|SECRET_HINT|SECRET_CARD_HINT/);
    }

    // Save draft from Tab A (v1 -> v2)
    const q0 = exam.questions[0].questionId;
    const q1 = exam.questions[1].questionId;
    const saveA = await reqJson({
      port: port1,
      method: "PUT",
      reqPath: "/api/exam/draft",
      body: {
        attemptId: exam.attemptId,
        draftVersion: 1,
        currentIndex: 1,
        elapsedMs: 12000,
        answers: {
          [q0]: { userAnswer: "32x64", flagged: true },
          [q1]: { userAnswer: "   ", flagged: false }, // whitespace
        },
      },
    });
    assert.equal(saveA.status, 200);
    assert.equal(saveA.json.draftVersion, 2);

    // Multi-tab conflict: Tab B tries to save with stale draftVersion=1 -> HTTP 409 + latestDraft, Tab A's work preserved
    const staleB = await reqJson({
      port: port1,
      method: "PUT",
      reqPath: "/api/exam/draft",
      body: {
        attemptId: exam.attemptId,
        draftVersion: 1,
        currentIndex: 0,
        answers: { [q0]: { userAnswer: "OLD_TAB_OVERWRITE", flagged: false } },
      },
    });
    assert.equal(staleB.status, 409);
    assert.equal(staleB.json.code, "DRAFT_VERSION_CONFLICT");
    assert.equal(staleB.json.serverVersion, 2);
    assert.equal(staleB.json.latestDraft.answers[q0].userAnswer, "32x64");
    assert.equal(staleB.json.latestDraft.answers[q0].flagged, true);

    // Export draft while running (still closed-book safe)
    const exp = await reqJson({ port: port1, reqPath: "/api/exam/draft/export" });
    assert.equal(exp.status, 200);
    assert.doesNotMatch(exp.text, /SECRET_HINT|SECRET_CARD_HINT/);
    assert.equal(exp.json.draft.answers[q0].userAnswer, "32x64");

    // Simulate server restart: stop server1, start server2 on same isolated studyRoot
    await server1.stop();
    const server2 = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port: port2 } = await server2.start();
    t.after(() => server2.stop().catch(() => {}));

    // Fetch active draft after restart: exact order, answers, flags, currentIndex, deadline preserved
    const resumed = await reqJson({ port: port2, reqPath: "/api/exam/draft" });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.hasDraft, true);
    assert.equal(resumed.json.draft.attemptId, exam.attemptId);
    assert.equal(resumed.json.draft.currentIndex, 1);
    assert.equal(resumed.json.draft.answers[q0].userAnswer, "32x64");
    assert.equal(resumed.json.draft.answers[q0].flagged, true);
    assert.deepEqual(resumed.json.draft.questions.map((q) => q.questionId), exam.questions.map((q) => q.questionId));
    assert.equal(resumed.json.draft.deadlineAt, exam.deadlineAt);

    // Simulate sleep/expiry past deadlineAt via virtual clock on store
    const afterDeadline = new Date(Date.parse(exam.deadlineAt) + 120_000);
    const expiredRes = server2.store.getActiveExamDraft({ attemptId: exam.attemptId }, afterDeadline);
    assert.equal(expiredRes.draft.phase, "grading");
    assert.equal(expiredRes.draft.expired, true);
    assert.equal(expiredRes.draft.remainingSec, 0);
    // Grading phase reveals full answers/hints/steps and NEVER auto-assigns 0 or writes mistakes
    assert.ok(expiredRes.draft.questions.every((q) => typeof q.back === "string" && q.back.length > 0));
    assert.equal(expiredRes.draft.answers[q0].score, null);
    assert.equal(server2.store.loadMistakes().length, 0);
    assert.equal(server2.store.state.examHistory.length, 0);

    // Save grading progress (score + errorReason) and verify survives restart
    const saveGrade = await reqJson({
      port: port2,
      method: "PUT",
      reqPath: "/api/exam/draft",
      body: {
        attemptId: exam.attemptId,
        draftVersion: expiredRes.draft.draftVersion,
        answers: { [q0]: { score: 0.5, myError: "外维写反", errorReason: "维度" } },
      },
    });
    assert.equal(saveGrade.status, 200);
    assert.equal(saveGrade.json.draft.answers[q0].score, 0.5);
    assert.equal(saveGrade.json.draft.answers[q0].errorReason, "维度");

    // Abandon draft explicitly
    const aband = await reqJson({
      port: port2,
      method: "DELETE",
      reqPath: "/api/exam/draft",
      body: { attemptId: exam.attemptId },
    });
    assert.equal(aband.status, 200);
    assert.equal(aband.json.abandonedAttemptId, exam.attemptId);
    const afterAband = await reqJson({ port: port2, reqPath: "/api/exam/draft" });
    assert.equal(afterAband.json.hasDraft, false);
  });

  test("S04–S05: Idempotent exam submit (sequential, concurrent, restart, conflict, distinct attempt) + strict tokenized LIFO undo isolated from exam", async (t) => {
    const opts = isolated(t);
    const s1 = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port: p1 } = await s1.start();
    t.after(() => s1.stop().catch(() => {}));

    const added = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/cards",
      body: {
        deckId: "s04-deck",
        courseId: "ml",
        cards: [
          { front: "Q1: L2 正则化对应什么先验？", back: "高斯先验" },
          { front: "Q2: L1 正则化对应什么先验？", back: "拉普拉斯先验" },
        ],
      },
    });
    assert.equal(added.status, 201);
    const card0 = added.json.cards[0];

    // Do a normal FSRS review first so undoStack has a valid ordinary review entry
    const normalRev = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/study/review",
      body: { cardId: card0.id, rating: 3, mode: "fsrs" },
    });
    assert.equal(normalRev.status, 200);
    assert.ok(normalRev.json.undoToken);
    assert.equal(normalRev.json.undoTarget.cardId, card0.id);
    assert.equal(normalRev.json.undoTarget.source, "fsrs");

    // Undo MUST reject empty {} and missing token with 400 and change nothing
    const emptyUndo = await reqJson({ port: p1, method: "POST", reqPath: "/api/study/undo", body: {} });
    assert.equal(emptyUndo.status, 400);
    assert.equal(emptyUndo.json.code, "UNDO_TOKEN_REQUIRED");
    assert.equal(s1.store.state.reviewLogs.length, 1);

    // Stale token rejected with 409
    const staleUndo = await reqJson({ port: p1, method: "POST", reqPath: "/api/study/undo", body: { undoToken: "undo_wrong_token" } });
    assert.equal(staleUndo.status, 409);
    assert.equal(staleUndo.json.code, "UNDO_TOKEN_MISMATCH");
    assert.equal(staleUndo.json.latestUndo.undoToken, normalRev.json.undoToken);

    // Undo normal review cleanly using exact token, then verify second replay of same token fails
    const okUndo = await reqJson({ port: p1, method: "POST", reqPath: "/api/study/undo", body: { undoToken: normalRev.json.undoToken } });
    assert.equal(okUndo.status, 200);
    assert.equal(okUndo.json.undoneTarget.cardId, card0.id);
    assert.equal(s1.store.state.reviewLogs.length, 0);
    const repeatUndo = await reqJson({ port: p1, method: "POST", reqPath: "/api/study/undo", body: { undoToken: normalRev.json.undoToken } });
    assert.equal(repeatUndo.status, 409);

    // Generate Exam 1
    const gen1 = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/exam/generate",
      body: { count: 2, timeLimitMin: 15, includeMistakes: false, title: "S04 幂等测试" },
    });
    const ex1 = gen1.json.exam;

    // Validation: invalid questionId, duplicate questionId, missing questionId all rejected with 400
    const badQ = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/exam/submit",
      body: { attemptId: ex1.attemptId, answers: [{ questionId: "fake_q", score: 0 }] },
    });
    assert.equal(badQ.status, 400);
    const dupQ = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/exam/submit",
      body: {
        attemptId: ex1.attemptId,
        answers: [
          { questionId: ex1.questions[0].questionId, score: 0 },
          { questionId: ex1.questions[0].questionId, score: 0 },
        ],
      },
    });
    assert.equal(dupQ.status, 400);
    const missQ = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/exam/submit",
      body: { attemptId: ex1.attemptId, answers: [{ questionId: ex1.questions[0].questionId, score: 0 }] },
    });
    assert.equal(missQ.status, 400);

    const submitPayload = {
      attemptId: ex1.attemptId,
      title: ex1.title,
      durationSec: 120,
      exportWrongToMistakes: true,
      updateFsrs: true,
      answers: ex1.questions.map((q) => ({
        questionId: q.questionId,
        cardId: q.cardId,
        score: 0,
        userAnswer: "不确定",
        errorReason: "概念混淆",
      })),
    };

    // Concurrent 5x identical submit requests -> ALL succeed 200, ZERO duplicate records!
    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }, () => reqJson({ port: p1, method: "POST", reqPath: "/api/exam/submit", body: submitPayload }))
    );
    assert.ok(concurrentResults.every((r) => r.status === 200));
    const examIds = new Set(concurrentResults.map((r) => r.json.examRecord.id));
    assert.equal(examIds.size, 1);
    assert.equal(concurrentResults.filter((r) => r.json.idempotentReplay === false).length, 1);
    assert.equal(concurrentResults.filter((r) => r.json.idempotentReplay === true).length, 4);
    assert.equal(s1.store.state.examHistory.length, 1);
    assert.equal(s1.store.loadMistakes().length, 2);
    assert.equal(s1.store.state.reviewLogs.length, 2);

    // S05: Exam submit MUST NOT push onto single-card undoStack!
    assert.equal(s1.store.undoStack.length, 0);
    const undoAfterExam = await reqJson({ port: p1, method: "POST", reqPath: "/api/study/undo", body: {} });
    assert.equal(undoAfterExam.status, 400);
    assert.equal(s1.store.state.reviewLogs.length, 2);

    // Same attemptId + DIFFERENT payload -> HTTP 409 Conflict, preserves both sides, NO duplicate write
    const conflictSub = await reqJson({
      port: p1,
      method: "POST",
      reqPath: "/api/exam/submit",
      body: {
        ...submitPayload,
        answers: ex1.questions.map((q) => ({ questionId: q.questionId, cardId: q.cardId, score: 1, userAnswer: "改分" })),
      },
    });
    assert.equal(conflictSub.status, 409);
    assert.equal(conflictSub.json.code, "EXAM_SUBMIT_CONFLICT");
    assert.ok(conflictSub.json.existingSubmission && conflictSub.json.incomingSubmission);
    assert.equal(s1.store.state.examHistory.length, 1);
    assert.equal(s1.store.loadMistakes().length, 2);

    // Restart server and replay exact same submission -> still HTTP 200 idempotent replay!
    await s1.stop();
    const s2 = createStudyServer({ ...opts, port: 0, disableShell: true });
    const { port: p2 } = await s2.start();
    t.after(() => s2.stop().catch(() => {}));

    const afterRestartReplay = await reqJson({ port: p2, method: "POST", reqPath: "/api/exam/submit", body: submitPayload });
    assert.equal(afterRestartReplay.status, 200);
    assert.equal(afterRestartReplay.json.idempotentReplay, true);
    assert.equal(afterRestartReplay.json.examRecord.id, ex1.attemptId);
    assert.equal(s2.store.state.examHistory.length, 1);
    assert.equal(s2.store.loadMistakes().length, 2);
    assert.equal(s2.store.state.reviewLogs.length, 2);

    // Different attemptId with identical answers -> scored and recorded as separate exam
    const gen2 = await reqJson({
      port: p2,
      method: "POST",
      reqPath: "/api/exam/generate",
      body: { count: 2, timeLimitMin: 15, includeMistakes: false, title: "S04 第二场" },
    });
    const ex2 = gen2.json.exam;
    assert.notEqual(ex2.attemptId, ex1.attemptId);
    const sub2 = await reqJson({
      port: p2,
      method: "POST",
      reqPath: "/api/exam/submit",
      body: {
        attemptId: ex2.attemptId,
        title: ex2.title,
        durationSec: 120,
        exportWrongToMistakes: false,
        updateFsrs: false,
        answers: ex2.questions.map((q) => ({ questionId: q.questionId, cardId: q.cardId, score: 0, userAnswer: "不确定" })),
      },
    });
    assert.equal(sub2.status, 200);
    assert.equal(sub2.json.idempotentReplay, false);
    assert.equal(s2.store.state.examHistory.length, 2);
  });

  test("Reject stale grading tabs under the write lock, allow a lost-response replay", async (t) => {
    const {store} = createStudyServer({ ...isolated(t), port: 0, disableShell: true });
    await store.addCards({ deckId: "race", cards: [{front: "1+1", back: "2"}] });
    const exam = await store.generateExam({ count: 1 });
    const {attemptId, draftVersion} = exam;
    const {questionId} = exam.questions[0];
    const saved = await store.saveExamDraft({
      attemptId, draftVersion, phase: "grading", answers: {[questionId]: {score: 1, userAnswer: "2"}}
    });
    const stale = {attemptId, draftVersion, answers: [{questionId, score: 0}]};
    await assert.rejects(store.submitExam(stale), /版本冲突/);
    await assert.rejects(store.abandonExamDraft({ attemptId, draftVersion }), /版本冲突/);
    assert.equal(store.state.examAttempts[attemptId].phase, "grading");
    await assert.rejects(store.submitExam({...stale, draftVersion: undefined}), /版本冲突/);
    assert.equal(store.state.examHistory.length, 0);
    assert.equal(store.state.reviewLogs.length, 0);
    assert.equal(store.loadMistakes().length, 0);
    const current = {attemptId, draftVersion: saved.draftVersion, answers: [{questionId, score: 1, userAnswer: "2"}]};
    assert.equal((await store.submitExam(current)).examRecord.score, 100);
    assert.equal((await store.submitExam(current)).idempotentReplay, true);
    assert.equal(store.state.examHistory.length, 1);
  });

  test("S05: Expired undo token is rejected without mutating state", async (t) => {
    const st = new StudyStore(isolated(t));
    const { card } = await st.addCards({ deckId: "exp-undo", front: "F", back: "B" });
    const t0 = new Date("2026-12-20T08:00:00.000Z");
    const rev = await st.reviewCard({ cardId: card.id, rating: 4, mode: "fsrs" }, t0);
    const tExpired = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
    await assert.rejects(() => st.undoLastReview(rev.undoToken, tExpired), { statusCode: 409 });
    assert.equal(st.state.cards[card.id].fsrs.reps, 1);
    assert.equal(st.state.reviewLogs.length, 1);
  });

  test("S06: Cram 201 new cards with writeback ON -> rate first 200 Easy -> 201st card delivered with 0 dupes & 0 skips; undo & card mutation notices", async (t) => {
    const st = new StudyStore(isolated(t));
    await st.addCards({
      deckId: "cram-201",
      courseId: "ml",
      cards: Array.from({ length: 201 }, (_, i) => ({ front: `Cram Q${i}`, back: `Ans ${i}` })),
    });

    // Start frozen cram session with reschedule=true (opt-in writeback ON)
    const page1 = st.getStudyQueue({ mode: "cram", deckId: "cram-201", limit: 200, reschedule: true });
    assert.equal(page1.count, 200);
    assert.ok(page1.cramSessionId);
    assert.equal(page1.cramSession.reschedule, true);
    assert.equal(page1.nextCursor, 200);

    const seenOrder = [];
    let lastReview = null;
    for (const c of page1.queue) {
      seenOrder.push(c.id);
      lastReview = await st.reviewCard({
        cardId: c.id,
        rating: 4,
        mode: "cram",
        affectFsrs: true,
        cramSessionId: page1.cramSessionId,
      });
    }

    // Fetch next page using cramSessionId + nextCursor -> MUST return the 201st card!
    const page2 = st.getStudyQueue({
      mode: "cram",
      deckId: "cram-201",
      limit: 200,
      cramSessionId: page1.cramSessionId,
      cursor: page1.nextCursor,
    });
    assert.equal(page2.count, 1);
    assert.equal(page2.nextCursor, null);
    seenOrder.push(page2.queue[0].id);

    // All 201 unique cards seen exactly once, zero duplicates, zero skips
    assert.equal(seenOrder.length, 201);
    assert.equal(new Set(seenOrder).size, 201);

    // Undo the 200th card -> restores cram session cursor/seenCount and FSRS state cleanly
    const card200Id = page1.queue[199].id;
    const undone = await st.undoLastReview(lastReview.undoToken);
    assert.equal(undone.cramSession.seenCount, 199);
    assert.equal(st.state.cards[card200Id].fsrs.state, CardState.New);
    const afterUndoPage = st.getStudyQueue({ mode: "cram", cramSessionId: page1.cramSessionId, limit: 10 });
    assert.equal(afterUndoPage.queue[0].id, card200Id);

    // Suspend card 200 & update card 201 -> explicit skip & update reasons surfaced
    const card201Id = page2.queue[0].id;
    await st.updateCard(card200Id, { suspended: true });
    await st.updateCard(card201Id, { back: "Updated Ans 200" });
    const afterMut = st.getStudyQueue({ mode: "cram", cramSessionId: page1.cramSessionId, limit: 10 });
    assert.ok(afterMut.cramSession.skippedCards.some((s) => s.cardId === card200Id && s.reason === "suspended"));
    assert.ok(afterMut.cramSession.updatedCards.some((u) => u.cardId === card201Id && u.reason === "updated"));
    assert.equal(afterMut.queue[0].id, card201Id);
    assert.equal(afterMut.queue[0].sessionNotice?.code, "updated");

    // Default cram (reschedule=false) NEVER mutates FSRS state
    const defaultCram = st.getStudyQueue({ mode: "cram", deckId: "cram-201", resetSession: true, limit: 5 });
    assert.equal(defaultCram.cramSession.reschedule, false);
    const targetCard = defaultCram.queue[0];
    const fsrsBefore = structuredClone(st.state.cards[targetCard.id].fsrs);
    await st.reviewCard({ cardId: targetCard.id, rating: 1, mode: "cram", cramSessionId: defaultCram.cramSessionId });
    assert.deepEqual(st.state.cards[targetCard.id].fsrs, fsrsBefore);
  });

  test("S07: .deck.json metadata-only sync (courseId/sourceRef), omitted vs explicit clear, personalNote/FSRS preservation, conflict diff & resolution", async (t) => {
    const opts = isolated(t);
    const st = new StudyStore(opts);
    const { card } = await st.addCards({
      deckId: "meta-sync",
      courseId: "ml",
      front: "反向传播链式法则",
      back: "$\\frac{\\partial L}{\\partial w}$",
      sourceRef: "p.1",
      tags: ["梯度"],
    });
    // Build FSRS progress & personalNote
    await st.reviewCard({ cardId: card.id, rating: 4, mode: "fsrs" });
    await st.updateCard(card.id, { personalNote: "我的私有推导笔记" });
    const fsrsBefore = structuredClone(st.state.cards[card.id].fsrs);

    const deckPath = path.join(st.flashcardsDir, "meta-sync.deck.json");
    const rawDeck = JSON.parse(readFileSync(deckPath, "utf8"));

    // 1. Metadata-only change (ml -> dl, p.1 -> p.2) while front/back unchanged
    rawDeck.cards[0].courseId = "dl";
    rawDeck.cards[0].sourceRef = "p.2";
    writeFileSync(deckPath, JSON.stringify(rawDeck, null, 2));

    const stReloaded = new StudyStore(opts);
    const c1 = stReloaded.state.cards[card.id];
    assert.equal(c1.courseId, "dl");
    assert.equal(c1.sourceRef, "p.2");
    assert.equal(c1.personalNote, "我的私有推导笔记");
    assert.deepEqual(c1.fsrs, fsrsBefore);

    // 2. Omitted property preserves existing value
    delete rawDeck.cards[0].sourceRef;
    delete rawDeck.cards[0].courseId;
    writeFileSync(deckPath, JSON.stringify(rawDeck, null, 2));
    const syncOmit = stReloaded.syncFlashcards();
    assert.equal(syncOmit.updatedCards, 0);
    assert.equal(stReloaded.state.cards[card.id].courseId, "dl");
    assert.equal(stReloaded.state.cards[card.id].sourceRef, "p.2");

    // 3. Explicit null/"" clears field
    rawDeck.cards[0].sourceRef = "";
    rawDeck.cards[0].courseId = null;
    writeFileSync(deckPath, JSON.stringify(rawDeck, null, 2));
    const syncClear = stReloaded.syncFlashcards();
    assert.equal(syncClear.updatedCards, 1);
    assert.equal(stReloaded.state.cards[card.id].sourceRef, "");
    assert.equal(stReloaded.state.cards[card.id].courseId, "");
    assert.deepEqual(stReloaded.state.cards[card.id].fsrs, fsrsBefore);

    // 4. Content conflict detection & resolution (local edit without persistDeck vs external edit)
    await stReloaded.updateCard(card.id, { back: "本地修改版", persistDeck: false });
    rawDeck.cards[0].back = "外部插件修改版";
    writeFileSync(deckPath, JSON.stringify(rawDeck, null, 2));
    const syncConflict = stReloaded.syncFlashcards();
    assert.equal(syncConflict.conflictCount, 1);
    assert.equal(syncConflict.conflicts[0].cardId, card.id);
    assert.ok(syncConflict.conflicts[0].fields.includes("back"));
    assert.equal(stReloaded.state.cards[card.id].back, "本地修改版"); // local preserved until resolved

    await stReloaded.resolveSyncConflict(card.id, { choice: "use_incoming" });
    assert.equal(stReloaded.state.cards[card.id].back, "外部插件修改版");
    assert.equal(stReloaded.listSyncConflicts().length, 0);
    assert.equal(stReloaded.state.cards[card.id].personalNote, "我的私有推导笔记");
    assert.deepEqual(stReloaded.state.cards[card.id].fsrs, fsrsBefore);
  });

  test("S08: Stable courseId across rename + new same-name course + safe legacy migration with ambiguity confirmation & rollback", async (t) => {
    const opts = isolated(t);
    const st = new StudyStore(opts);
    await st.updateCourse("ml", { examDate: "2027-01-05" });

    // Add high-risk mistake bound to course ml
    const m1 = await st.addMistake({
      courseId: "ml",
      topic: "SVM 对偶",
      question: "KKT 条件有哪些？",
      correctKey: "原始可行、对偶可行、互补松弛、梯度为零",
      mastery: 1,
    });
    assert.equal(m1.entry.courseId, "ml");
    assert.equal(m1.entry.course, "机器学习");

    // Rename ml -> 统计机器学习
    await st.updateCourse("ml", { name: "统计机器学习" });
    // Create a brand new course with the OLD name "机器学习"
    const newCourse = await st.createCourse({ id: "ml_new", name: "机器学习", examDate: "2027-01-12" });

    // Original mistake MUST stay attached to courseId="ml" (统计机器学习), NOT hijacked by ml_new!
    const mlMistakes = st.listMistakes({ courseId: "ml" });
    assert.equal(mlMistakes.matched, 1);
    assert.equal(mlMistakes.items[0].id, m1.entry.id);
    assert.equal(mlMistakes.items[0].courseName, "统计机器学习");
    assert.equal(st.listMistakes({ courseId: newCourse.id }).matched, 0);

    // Finals plan riskCount tracks by stable courseId
    const boot = st.getBootstrap(new Date("2026-12-20T09:00:00"));
    const day0Tasks = boot.finals.days[0].tasks;
    assert.ok(day0Tasks.some((task) => task.courseId === "ml" && task.kind === "mistakes"));
    assert.ok(!day0Tasks.some((task) => task.courseId === newCourse.id && task.kind === "mistakes"));

    // Create duplicate course name to test ambiguous legacy migration + unmapped legacy name
    await st.createCourse({ id: "ml_dup", name: "机器学习" });
    const legacyDisk = [
      ...st.loadMistakes(),
      { id: "leg_uniq", course: "深度学习", topic: "CNN", question: "感受野？", correctKey: "逐层累加", mastery: 1, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
      { id: "leg_ambig", course: "机器学习", topic: "正则化", question: "L1/L2", correctKey: "稀疏 vs 平滑", mastery: 1, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
      { id: "leg_unmap", course: "未知选修课", topic: "杂项", question: "未知问题", correctKey: "未知答案", mastery: 2, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
    ];
    writeFileSync(st.mistakesJsonPath, JSON.stringify(legacyDisk, null, 2));

    const mig = await st.migrateLegacyCourses();
    assert.equal(mig.migratedCount, 1);
    assert.equal(mig.migrated[0].id, "leg_uniq");
    assert.equal(mig.migrated[0].courseId, "dl");
    assert.equal(mig.pendingCount, 2);
    assert.ok(mig.backupId);

    const pendingList = st.listMistakes({ needsConfirmation: true });
    assert.equal(pendingList.matched, 2);
    const ambigItem = pendingList.items.find((x) => x.id === "leg_ambig");
    assert.equal(ambigItem.courseId, null);
    assert.equal(ambigItem.courseConfirmationReason, "ambiguous_name");
    assert.equal(ambigItem.legacyCourseName, "机器学习");
    assert.equal(ambigItem.courseCandidates.length, 2);

    const unmapItem = pendingList.items.find((x) => x.id === "leg_unmap");
    assert.equal(unmapItem.courseConfirmationReason, "unmapped_name");
    assert.equal(unmapItem.legacyCourseName, "未知选修课");

    // Confirm course for ambiguous legacy item
    const confirmed = await st.confirmMistakeCourse("leg_ambig", { courseId: "ml" });
    assert.equal(confirmed.entry.courseId, "ml");
    assert.equal(confirmed.entry.needsCourseConfirmation, false);

    // Backup exportable & rollback restores pre-migration mistakes.json
    const backup = st.getLatestCourseMigrationBackup(mig.backupId);
    assert.equal(backup.mistakes.length, 4);
    const rolled = await st.rollbackCourseMigration({ backupId: mig.backupId });
    assert.equal(rolled.restoredMistakesCount, 4);
    const afterRollbackDisk = JSON.parse(readFileSync(st.mistakesJsonPath, "utf8"));
    assert.equal(afterRollbackDisk.find((x) => x.id === "leg_uniq").courseId, undefined);
  });
});
