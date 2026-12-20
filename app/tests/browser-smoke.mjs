// Run with an injected Chromium driver. No browser packages are loaded by the app.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStudyServer } from "../server.mjs";

const APP = fileURLToPath(new URL("../", import.meta.url));

export async function runBrowserSmoke(chromium, screenshots, pluginsRoot = process.env.AI_STUDY_PLUGINS) {
  const studyRoot = mkdtempSync(path.join(os.tmpdir(), "study-browser-"));
  const instance = createStudyServer({
    studyRoot, port: 0, disableShell: true, memoryPath: path.join(studyRoot, "memory.jsonl"),
  });
  const { store } = instance;
  const issues = [];
  let browser;
  try {
    const { url } = await instance.start();
    console.log("Isolated workbench", url);
    mkdirSync(path.join(studyRoot, "courses"));
    writeFileSync(path.join(studyRoot, "courses", "lecture.md"), String.raw`# 注意力
$$A=\frac{QK^T}{\sqrt{d_k}}$$
缩放目的 :: 保持打分方差稳定`);
    writeFileSync(store.memoryPath, '{"type":"entity","name":"SVM","observations":["核"]}\n{"broken"');
    const card = {
      front: String.raw`注意力缩放 {{c1::$\frac{1}{\sqrt{d_k}}$::系数}} 与 ==$y=x^2$==`,
      back: "方差稳定", steps: ["点积 $q^Tk$", "除以 $\\sqrt{d_k}$"], hint: "方差", cardType: "derivation",
    };
    const saved = await store.addCards({ deckId: "ML", cards: [card, { front: "梯度下降", back: "负梯度方向" }] });
    const id = saved.cards[0].id;
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const context = await browser.newContext({ viewport: { width: 1420, height: 930 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    let expectedConsoleErrors = 0;
    page.on("pageerror", e => issues.push(e.message));
    page.on("console", m => {
      if (!["error", "warning"].includes(m.type())) return;
      const text = m.text();
      if (expectedConsoleErrors > 0 && /Failed to load resource: (net::ERR_FAILED|the server responded with a status of 409)/.test(text)) {
        expectedConsoleErrors--;
        return;
      }
      issues.push(text);
    });
    page.on("dialog", dialog => dialog.accept());
    await page.route("**/*", route => {
      const target = route.request().url();
      if (target.startsWith(url + "/") || target.startsWith("file:") || target.startsWith("data:")) {
        return route.continue();
      }
      issues.push(target);
      return route.abort();
    });

    const first = selector => page.locator(selector).first();
    const click = selector => first(selector).click();
    const show = selector => first(selector).waitFor();
    const shot = async name => {
      if (screenshots) await page.screenshot({ path: path.join(screenshots, name + ".png"), animations: "disabled" });
    };
    const check = async label => {
      const [width, viewport, length, errors] = await page.evaluate(() => [
        document.documentElement.scrollWidth, innerWidth, document.querySelector("main")?.innerText.length,
        document.querySelectorAll(".katex-error").length,
      ]);
      assert.ok(length > 30, label);
      assert.equal(width, viewport, label);
      assert.equal(errors, 0, label);
      console.log(label, width, "px");
    };
    const waitFor = async predicate => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await page.waitForTimeout(50);
      }
      assert.fail(String(predicate));
    };

    await page.goto(url);
    await show('#dash-hero-action');
    assert.ok(page.url().startsWith(url));
    assert.match(await page.title(), /AI 期末冲刺工作台/);
    assert.ok(!await page.locator('#btn-retry-route').count());
    await check('dashboard');
    await shot('dashboard');

    // S09: verify temporary 15-min selector updates preview without overwriting persisted dailyStudyMinutes.
    const savedBeforeTemp = store.state.settings.dailyStudyMinutes;
    await click('[data-temp-budget="15"]');
    await page.getByText(/仅本次临时 15 分钟/).waitFor();
    assert.equal(store.state.settings.dailyStudyMinutes, savedBeforeTemp);
    await click('[data-temp-budget="default"]');

    // S20: printable offline cheat sheet modal opens with privacy notice and collapsible answers.
    await click('[data-cheat-sheet="ml"]');
    await show('#cheat-sheet-privacy-banner');
    assert.match(await first('#cheat-sheet-privacy-banner').innerText(), /隐私保护已默认开启/);
    await click('.modal-close');
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });

    // S18: verify local smart advisor panel returns grounded offline recommendation.
    await click('#dash-toggle-advisor');
    await show('#advisor-result-box');
    await click('#dash-toggle-advisor');

    assert.equal(await page.locator('#finals-week [data-day]').count(), 7);
    await click('[data-day="2"]');
    assert.equal(await page.locator('[data-day="2"]').getAttribute('aria-pressed'), 'true');
    await click('[data-day="0"]');
    await first('#week-budget').fill('90');
    await click('.week-controls button');
    await waitFor(() => store.state.settings.dailyStudyMinutes === 90);
    await page.getByText(/还可安排 90 分钟/).waitFor();
    await click('[data-grade="ml"]');
    await first('#grade-form [name=regular]').fill('85');
    assert.match(await first('#grade-form output').innerText(), /94/);
    // S12: verify 0% final weight explains unreachable target honestly.
    await first('#grade-form [name=weight]').fill('0');
    assert.match(await first('#grade-form output').innerText(), /0%/);
    await first('#grade-form [name=weight]').fill('60');
    await click('#grade-form button');
    await page.getByText(/卷面至少 94 分/).waitFor();
    await click('#btn-settings');
    await first('#set-daily-new').fill('0');
    await first('#set-ahead').fill('0');
    await click('#btn-save-settings');
    await waitFor(() => store.state.settings.dailyNewLimit === 0 && store.state.settings.learnAheadMin === 0);
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });
    // S10: clicking "今日可学新卡" with dailyNewLimit=0 must show explicit empty reason, NOT mixed due cards!
    await click('[data-jump="flashcards-new"]');
    await show('#fc-empty-state');
    assert.equal(await first('#fc-empty-state').getAttribute('data-empty-reason'), 'daily_new_quota_zero');
    await click('[data-route="dashboard"]');
    await show('#dash-hero-action');
    await click('#btn-settings');
    await first('#set-daily-new').fill('50');
    await first('#set-ahead').fill('20');
    await click('#btn-save-settings');
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });

    // Count only matching ratings, and undo the matching outcome even after reloading.
    await page.evaluate(() => sessionStorage.setItem('ai_study_pomo', JSON.stringify({
      mode: 'focus', running: true, startedAt: new Date().toISOString(), targetEndMs: Date.now() + 900000,
      remainingSec: 900, totalSec: 900, taskId: 'new-ml', studyMode: 'fsrs', taskFilter: 'new', deckId: 'ML',
    })));
    await page.reload();
    await show('#dash-hero-action');
    const outcomeCount = () => page.evaluate(() => {
      const timer = JSON.parse(sessionStorage.getItem('ai_study_pomo'));
      return Object.values(timer.outcomes || {}).reduce((n, count) => n + count, 0);
    });

    // The self-check field owns Ctrl+Z. A stale rating must not undo a different review.
    await click('#btn-theme-cycle');
    await page.waitForSelector('html[data-theme="light"]');
    await click('[data-route="flashcards"]');
    await first('#fc-front-content .cloze-pill .katex').waitFor({state:'attached'});
    await check('flashcards');
    await first('.cloze-pill').press('Enter');
    await show('.cloze-pill .katex');
    assert.equal(await first('.cloze-pill').getAttribute('data-revealed'),'true');
    assert.equal(await first('#btn-fc-reveal').isVisible(),true);
    await click('#btn-fc-feynman-toggle');
    await first('#fc-feynman-input').pressSequentially('draft');
    await page.keyboard.press('Control+z');
    assert.equal(store.state.reviewLogs.length,0);
    await first('#fc-feynman-input').fill('方差随维度增大');
    await click('#btn-fc-reveal');
    await show('#fc-back-content');
    await page.keyboard.press('n');
    assert.equal(await page.locator('#fc-steps-list .step-item').count(),2);
    await shot('cards');
    await click('[data-rate="3"]');
    await waitFor(() => store.state.cards[id].fsrs.reps === 1);
    await show('#btn-fc-reveal');
    assert.equal(store.state.reviewLogs[0].selfNote,'方差随维度增大');
    assert.equal(await outcomeCount(), 1);
    await first('#fc-feynman-input').press('Control+z');
    await page.waitForTimeout(100);
    assert.equal(store.state.cards[id].fsrs.reps,1);
    await page.reload();
    await show('#btn-fc-undo');
    // S05: undo preview shows exact card/source before clicking undo
    assert.match(await first('#fc-undo-preview').innerText(), /撤销：/);
    await click('#btn-fc-undo');
    await waitFor(() => store.state.cards[id].fsrs.reps === 0);
    await show('#fc-front-content .cloze-pill');
    assert.equal(await outcomeCount(), 0);
    await click('[data-mode-btn="cram"]');
    await show('#btn-fc-reveal');
    // S06: cram mode badge clearly shows non-rescheduling default
    assert.match(await first('#fc-cram-mode-badge').innerText(), /不改长期计划/);
    await click('#btn-fc-reveal');
    await click('[data-rate="4"]');
    await waitFor(() => store.state.reviewLogs.length === 1);
    assert.equal(store.state.cards[id].fsrs.reps,0);

    await show('#btn-fc-reveal');
    assert.equal(await outcomeCount(), 0, 'cram does not count toward the current FSRS task');
    await click('#pomo-popover-trigger');
    await click('#pomo-reset-btn');
    await page.keyboard.press('Escape');

    // Grade one answer as partial and leave the other blank.
    // Also verify S01-S04 live answered count (whitespace != answered), closed-book cloze hiding,
    // draft recovery across route switch & page reload, pre-submit summary modal, and idempotent submit.
    await click('#btn-theme-cycle');
    await page.waitForSelector('html[data-theme="paper"]');
    await click('[data-route="exam"]');
    await click('#btn-exam-start');
    await show('#exam-q-answer');
    assert.equal(await page.locator('#exam-q-front [data-cloze]').count(), 0);
    assert.equal(await page.locator('#exam-q-front .cloze-answer').count(), 0);
    await check('exam');

    // S02: whitespace-only input must NOT count as answered; input -> clear -> paste updates immediately.
    await first('#exam-q-answer').fill('   \t\n  ');
    assert.match(await first('#exam-answered-badge').innerText(), /已作答 0 \/ 2/);
    await first('#exam-q-answer').fill('example');
    assert.match(await first('#exam-answered-badge').innerText(), /已作答 1 \/ 2/);
    await first('#exam-q-answer').fill('');
    assert.match(await first('#exam-answered-badge').innerText(), /已作答 0 \/ 2/);
    await first('#exam-q-answer').fill('example');
    assert.match(await first('#exam-answered-badge').innerText(), /已作答 1 \/ 2/);
    await click('#btn-q-flag');
    await page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('已保存'));

    // S01: route switch & page reload must restore exact question, answer, and flag.
    await click('[data-route="dashboard"]');
    await show('#dash-hero-action');
    await click('[data-route="exam"]');
    await show('#exam-q-answer');
    assert.equal(await first('#exam-q-answer').inputValue(), 'example');
    assert.equal(await first('#btn-q-flag').getAttribute('aria-pressed'), 'true');
    await page.reload();
    await show('#exam-q-answer');
    assert.equal(await first('#exam-q-answer').inputValue(), 'example');
    assert.match(await first('#exam-answered-badge').innerText(), /已作答 1 \/ 2/);

    // S01/S03: pre-submit summary shows blank & flagged jump links before entering grading.
    await click('#btn-exam-finish');
    await show('#btn-exam-confirm-grade');
    assert.ok(await page.locator('[data-summary-jump]').count() >= 1);
    await click('#btn-exam-confirm-grade');
    await show('#btn-grade-submit');

    // S01: grading state persists across reload too.
    await click('[data-set-score][data-val="0.5"]');
    await page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('已保存'));
    await page.reload();
    await show('#btn-grade-submit');
    assert.ok(await page.locator('.grade-btn.active-05').count() >= 1);

    await click('#btn-grade-submit');
    await show('#btn-res-mistakes');
    assert.equal(store.state.examHistory[0].score, 25);
    assert.equal(store.loadMistakes().length, 2);

    // S03/S04: verify save failure -> retry button and submit network-drop -> idempotent retry in UI.
    await click('#btn-res-again');
    await show('#btn-exam-start');
    await click('#btn-exam-start');
    await show('#exam-q-answer');
    // Simulate a sustained outage including visibilitychange/pagehide saves.
    await page.evaluate(() => {
      const send = window.fetch;
      window.fetch = (url, options) => {
        if (String(url).endsWith('/api/exam/draft') && options?.method === 'PUT') {
          return Promise.reject(new TypeError('offline'));
        }
        return send(url, options);
      };
    });
    await first('#exam-q-answer').fill('draft-retry-test');
    const waitUnsaved = () => page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('未保存，点此重试'));
    await waitUnsaved();
    await page.reload();
    await waitUnsaved();
    assert.equal(await first('#exam-q-answer').inputValue(), 'draft-retry-test');
    await click('#exam-save-status');
    await page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('已保存'));

    // S03: simulate another tab updating draftVersion -> 409 conflict banner prevents stale overwrite.
    const draftResp = await page.request.get(`${url}/api/exam/draft`);
    const draftJson = await draftResp.json();
    const activeBeforeConflict = draftJson.draft;
    const firstQId = activeBeforeConflict.questions[0].questionId;
    const putResp = await page.request.put(`${url}/api/exam/draft`, {
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({
        attemptId: activeBeforeConflict.attemptId,
        draftVersion: activeBeforeConflict.draftVersion,
        currentIndex: activeBeforeConflict.currentIndex,
        answers: {
          ...activeBeforeConflict.answers,
          [firstQId]: {
            ...activeBeforeConflict.answers[firstQId],
            userAnswer: 'newer-tab-answer',
          },
        },
      }),
    });
    assert.equal(putResp.status(), 200);
    expectedConsoleErrors += 1;
    await first('#exam-q-answer').fill('older-tab-stale-write');
    await show('#exam-conflict-banner');
    assert.ok(await first('#btn-exam-finish').isDisabled());
    // Stale running-phase localStorage draft must not leak into another window, while the stale tab keeps its own unsaved draft across reload.
    const cleanRunningTab = await context.newPage();
    try {
      cleanRunningTab.setDefaultTimeout(8000);
      await cleanRunningTab.goto(page.url());
      await cleanRunningTab.locator('#exam-q-answer').waitFor();
      assert.equal(await cleanRunningTab.locator('#exam-q-answer').inputValue(), 'newer-tab-answer');
      assert.equal(await cleanRunningTab.locator('#exam-conflict-banner').count(), 0);
      assert.ok(await cleanRunningTab.locator('#btn-exam-finish').isEnabled());
    } finally {
      await cleanRunningTab.close();
    }
    await page.reload();
    await show('#exam-conflict-banner');
    assert.equal(await first('#exam-q-answer').inputValue(), 'older-tab-stale-write');
    assert.ok(await first('#btn-exam-finish').isDisabled());
    await click('#btn-conflict-reload');
    await page.waitForFunction(() => document.querySelector('#exam-q-answer')?.value === 'newer-tab-answer');

    // S04: drop first submit response after server records it, then retry safely (idempotent replay, 0 duplicate records).
    const examsBeforeRetry = store.state.examHistory.length;
    await click('#btn-exam-finish');
    await show('#btn-exam-confirm-grade');
    await click('#btn-exam-confirm-grade');
    await show('#btn-grade-submit');
    await page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('已保存'));
    const stalePage = await context.newPage();
    try {
      stalePage.setDefaultTimeout(8000);
      await stalePage.goto(page.url());
      await stalePage.locator('#btn-grade-submit').waitFor();
      await click('[data-set-score][data-val="1"]');
      await page.waitForFunction(() => document.querySelector('#exam-save-status')?.textContent?.includes('已保存'));
      const rejected = stalePage.waitForResponse(r => r.url().endsWith('/api/exam/draft') && r.request().method() === 'PUT');
      await stalePage.locator('[data-set-score][data-val="0"]').first().click();
      assert.equal((await rejected).status(), 409);
      await stalePage.locator('#exam-conflict-banner').waitFor();
      assert.ok(await stalePage.locator('#btn-grade-submit').isDisabled());
      await page.reload();
      await show('#btn-grade-submit');
      assert.ok(await first('#btn-grade-submit').isEnabled());
      assert.equal(await page.locator('#exam-conflict-banner').count(), 0);
      assert.ok(await page.locator('[data-set-score][data-val="1"].active-1').count() > 0);
      assert.equal(store.state.examHistory.length, examsBeforeRetry);
    } finally {
      await stalePage.close();
    }
    let dropSubmitOnce = true;
    const submitRouteHandler = async route => {
      if (route.request().method() === 'POST' && dropSubmitOnce) {
        dropSubmitOnce = false;
        // Forward to server so commit succeeds, then drop the client response to simulate lost ACK!
        await page.request.post(route.request().url(), {
          headers: { 'Content-Type': 'application/json' },
          data: route.request().postData(),
        });
        return route.abort('failed');
      }
      return route.continue();
    };
    await page.route('**/api/exam/submit', submitRouteHandler);
    expectedConsoleErrors += 1;
    await click('#btn-grade-submit');
    await show('#exam-submit-error-banner');
    await page.unroute('**/api/exam/submit', submitRouteHandler);
    await click('#btn-grade-retry-submit');
    await show('#btn-res-mistakes');
    assert.equal(store.state.examHistory.length, examsBeforeRetry + 1);
    assert.equal(expectedConsoleErrors, 0);

    await click('#btn-res-mistakes');
    await show('#mis-search');
    await check('mistakes');
    await first('#mis-search').fill('梯度');
    await page.waitForFunction(() => document.querySelectorAll(".mistake-card").length === 1);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'mis-search');
    await click('[data-go-card]');
    await show('#fc-front-content');
    assert.match(await first('#fc-front-content').innerText(), /梯度/);

    // Exercise rapid chapter toggles and import candidates from the local library.
    await click('[data-route="library"]');
    await show('[data-lib-tab="courses"]');
    await check('library');
    await first('[data-ch-toggle]').check();
    await page.locator('[data-ch-toggle]').nth(1).check();
    await waitFor(() => store.state.courses[0].chapters.slice(0,2).every(c => c.done));
    await click('[data-lib-tab="files"]');
    await first('#lib-file-search').pressSequentially('lect');
    assert.equal(await first('#lib-file-search').inputValue(),'lect');

    // S21: voluntary local lecture copy-in modal — cancel writes nothing, confirm copies independent local file.
    const volSamplePath = path.join(studyRoot, 'voluntary-handout.md');
    writeFileSync(volSamplePath, '# 独立副本讲义\n核心定理 :: 独立副本不受原件移走影响\n');
    await click('#lib-voluntary-import');
    await show('#vol-copy-file');
    await first('#vol-copy-file').setInputFiles(volSamplePath);
    await show('#vol-copy-preview');
    await page.waitForFunction(() => !document.querySelector('#btn-vol-copy-confirm')?.disabled);
    // Cancel first: must write nothing!
    await click('#btn-vol-copy-cancel');
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });
    assert.equal((store.scanLibrary().imported || []).length, 0);
    // Confirm second: creates independent copy inside materials/imported/
    await click('#lib-voluntary-import');
    await show('#vol-copy-file');
    await first('#vol-copy-file').setInputFiles(volSamplePath);
    await page.waitForFunction(() => !document.querySelector('#btn-vol-copy-confirm')?.disabled);
    await click('#btn-vol-copy-confirm');
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });
    await waitFor(() => (store.scanLibrary().imported || []).length === 1);
    rmSync(volSamplePath, { force: true });
    assert.equal((store.scanLibrary().imported || []).length, 1);

    await click('[data-lib-tab="memory"]');
    await page.getByText('SVM', { exact: false }).first().waitFor();
    await click('[data-lib-tab="extract"]');
    await click('#btn-extract-existing');
    await show('#ex-commit-cards');
    await show('#lib-content .katex');
    await click('#ex-commit-cards');
    await waitFor(() => Object.keys(store.state.cards).length > 2);
    await click('[data-route="dashboard"]');
    await show('#dash-hero-action');
    await click('#pomo-toggle-btn');
    await page.waitForTimeout(1100);
    assert.notEqual(await first('#pomo-time').innerText(),'25:00');
    await page.reload();
    await show('#dash-hero-action');
    await click('#pomo-toggle-btn');

    // S09: verify first-fold visibility & elementFromPoint hit-test on 360x800, 390x860, 768x1024, and 1440x860.
    for (const [vpW, vpH] of [[360, 800], [390, 860], [768, 1024], [1440, 860]]) {
      await page.setViewportSize({ width: vpW, height: vpH });
      await click('[data-route="dashboard"]');
      await show('#dash-primary-cta');
      await check(`dashboard ${vpW}x${vpH}`);
      const heroCheck = await page.evaluate(() => {
        const btn = document.getElementById('dash-primary-cta');
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          bottom: Math.round(r.bottom),
          innerHeight: window.innerHeight,
          clickable: Boolean(hit && (hit === btn || btn.contains(hit))),
        };
      });
      assert.ok(heroCheck.clickable, `primary CTA must be clickable at ${vpW}x${vpH}`);
      assert.ok(heroCheck.bottom <= heroCheck.innerHeight, `primary CTA bottom ${heroCheck.bottom} must be above fold ${heroCheck.innerHeight} at ${vpW}x${vpH}`);
    }

    await page.setViewportSize({ width: 390, height: 860 });
    for (const route of ['dashboard', 'flashcards', 'exam', 'mistakes', 'library']) {
      await click(`[data-route="${route}"]`);
      await show({ dashboard: '#dash-hero-action', flashcards: '#fc-front-content', exam: '#btn-exam-start',
        mistakes: '#mis-search', library: '[data-lib-tab]' }[route]);
      await check('mobile ' + route);
      await shot('mobile-' + route);
    }

    // Rendering is bounded, but the search must cover the full collection.
    await page.setViewportSize({ width: 1420, height: 930 });
    const large = Array.from({ length: 1000 }, (_, i) => ({ front: "bulk_" + i, back: "answer_" + i }));
    await store.addCards({ deckId: "big", cards: large });
    writeFileSync(store.mistakesJsonPath, JSON.stringify(large.map(({ front, back }, i) => ({
      id: "m" + i, course: "ML", question: front, topic: "bulk", mastery: 1, correctKey: back,
    }))));
    for (const [route, row, search, count] of [
      ["mistakes", ".mistake-card", "#mis-search", 30],
      ["flashcards", "[data-b-edit]", "#browser-search", 80],
    ]) {
      await click(`[data-route="${route}"]`);
      if (route === "flashcards") {
        await show("#btn-fc-reveal");
        await click("#fc-btn-browser");
      }
      await show(row);
      assert.equal(await page.locator(row).count(), count);
      await first(search).fill("bulk_999");
      await page.waitForFunction(sel => document.querySelectorAll(sel).length === 1, row);
      assert.equal(await page.evaluate(() => "#" + document.activeElement.id), search);
    }

    // Simulate a throttled background timer and a reload after the focus deadline.
    // S02: deadline expiration transitions directly to pending self-grade (no auto-0 / no auto-mistake).
    const mistakesBeforeTimeout = store.loadMistakes().length;
    await click('[data-route="exam"]');
    await click("#btn-exam-start");
    await show("#exam-q-answer");
    await page.evaluate(() => { const start = Date.now(); Date.now = () => start + 1_300_000; });
    await show("#btn-grade-submit");
    assert.equal(store.loadMistakes().length, mistakesBeforeTimeout);
    // Cleanly abandon the timed-out exam draft via secondary confirmation modal before next reload check.
    await click("#btn-grade-cancel");
    await show("#btn-exam-confirm-abandon");
    await click("#btn-exam-confirm-abandon");
    await show("#btn-exam-start");
    await page.evaluate(() => sessionStorage.setItem("ai_study_pomo", JSON.stringify({
      running: true, targetEndMs: new Date().getTime() - 15000,
      startedAt: new Date(new Date().getTime() - 1515000).toISOString(), mode: "focus", totalSec: 1500, remainingSec: 8,
    })));
    await page.reload();
    await waitFor(() => store.state.studySessions.length === 1);
    await page.reload();
    await show("#btn-exam-start");
    assert.equal(store.state.studySessions.length, 1);
    assert.equal(store.state.studySessions[0].minutes, 25);

    // Double-click-style file URLs for both standalone exporters, with local fonts.
    const flashcards = path.join(studyRoot, "flashcards");
    cpSync(path.join(APP, "vendor/katex"), path.join(studyRoot, "app/vendor/katex"), { recursive: true });
    const file = path.join(flashcards, "offline.html");
    writeFileSync(file, store.exportDeck("ML", "html").body);
    await page.goto(pathToFileURL(file).href);
    await show(".cloze-blank");
    await page.keyboard.press("Space");
    await show(".cloze-revealed .katex");
    if (pluginsRoot) {
      const MCP = path.resolve(pluginsRoot, "ai-finals-coach/runtime/ai-study-mcp.mjs");
      const req = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "flashcard_deck_build", arguments: { deckName: "offline-mcp", cards: [card] },
      }};
      execFileSync(process.execPath, [MCP], {
        env: { ...process.env, AI_STUDY_ROOT: studyRoot, AI_STUDY_WORKBENCH: path.dirname(APP) }, input: JSON.stringify(req) + "\n", windowsHide: true,
      });
      await page.goto(pathToFileURL(path.join(flashcards, "offline-mcp.html")).href);
      await click(".cloze-pill");
      await show(".cloze-pill .katex");
      console.log("PASS: paired MCP offline page");
    } else {
      console.log("SKIP: optional MCP page (set AI_STUDY_PLUGINS to its checkout)");
    }
    assert.deepEqual(issues, []);
    console.log("PASS: five views, two viewports, 1000-item lists, timers, offline HTML, zero browser issues");
  } finally {
    await browser?.close();
    await instance.stop();
    rmSync(studyRoot, { recursive: true, force: true });
  }
}

// The driver is a test-only tool in a separate directory. Never silently pass without running.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const require = createRequire(import.meta.url);
  const driver = process.argv[2] ? path.resolve(process.argv[2]) : "playwright-core";
  let chromium;
  try {
    ({ chromium } = require(driver));
  } catch (cause) {
    throw new Error("Install playwright-core outside the checkout, then pass its directory as the first argument. See README.md.", { cause });
  }
  await runBrowserSmoke(chromium);
}
