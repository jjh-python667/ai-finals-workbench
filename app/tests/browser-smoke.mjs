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
    const page = await browser.newPage({ viewport: { width: 1420, height: 930 } });
    page.setDefaultTimeout(8000);
    page.on("pageerror", e => issues.push(e.message));
    page.on("console", m => { if (["error", "warning"].includes(m.type())) issues.push(m.text()); });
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
    await show('.kpi-card');
    assert.ok(page.url().startsWith(url));
    assert.match(await page.title(), /AI 期末冲刺工作台/);
    assert.ok(!await page.locator('#btn-retry-route').count());
    await check('dashboard');
    await shot('dashboard');
    await click('#btn-settings');
    await first('#set-daily-new').fill('0');
    await first('#set-ahead').fill('0');
    await click('#btn-save-settings');
    await waitFor(() => store.state.settings.dailyNewLimit === 0 && store.state.settings.learnAheadMin === 0);
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });
    await click('#btn-settings');
    await first('#set-daily-new').fill('50');
    await first('#set-ahead').fill('20');
    await click('#btn-save-settings');
    await page.waitForSelector('#modal-root.hidden', { state: 'attached' });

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
    await first('#fc-feynman-input').press('Control+z');
    await page.waitForTimeout(100);
    assert.equal(store.state.cards[id].fsrs.reps,1);
    await page.reload();
    await show('#btn-fc-undo');
    await click('#btn-fc-undo');
    await waitFor(() => store.state.cards[id].fsrs.reps === 0);
    await show('#fc-front-content .cloze-pill');
    await click('[data-mode-btn="cram"]');
    await show('#btn-fc-reveal');
    await click('#btn-fc-reveal');
    await click('[data-rate="4"]');
    await waitFor(() => store.state.reviewLogs.length === 1);
    assert.equal(store.state.cards[id].fsrs.reps,0);

    // Grade one answer as partial and leave the other blank.
    await click('#btn-theme-cycle');
    await page.waitForSelector('html[data-theme="paper"]');
    await click('[data-route="exam"]');
    await click('#btn-exam-start');
    await show('#exam-q-answer');
    assert.equal(await page.locator('#exam-q-front [data-cloze]').count(),0);
    await check('exam');
    await first('#exam-q-answer').fill('example');
    await click('#btn-exam-finish');
    await click('[data-set-score][data-val="0.5"]');
    await click('#btn-grade-submit');
    await show('#btn-res-mistakes');
    assert.equal(store.state.examHistory[0].score,25);
    assert.equal(store.loadMistakes().length,2);
    await click('#btn-res-mistakes');
    await show('#mis-search');
    await check('mistakes');
    await first('#mis-search').fill('梯度');
    await page.waitForFunction(() => document.querySelectorAll(".mistake-card").length  ===  1);
    assert.equal(await page.evaluate(() => document.activeElement.id),'mis-search');
    await click('[data-go-card]');
    await show('#fc-front-content');
    assert.match(await first('#fc-front-content').innerText(),/梯度/);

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
    await click('[data-lib-tab="memory"]');
    await page.getByText('SVM', { exact: false }).first().waitFor();
    await click('[data-lib-tab="extract"]');
    await click('#btn-extract-existing');
    await show('#ex-commit-cards');
    await show('#lib-content .katex');
    await click('#ex-commit-cards');
    await waitFor(() => Object.keys(store.state.cards).length > 2);
    await click('[data-route="dashboard"]');
    await show('.kpi-card');
    await click('#pomo-toggle-btn');
    await page.waitForTimeout(1100);
    assert.notEqual(await first('#pomo-time').innerText(),'25:00');
    await page.reload();
    await show('.kpi-card');
    await click('#pomo-toggle-btn');

    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of ['dashboard', 'flashcards', 'exam', 'mistakes', 'library']) {
      await click(`[data-route="${route}"]`);
      await show({ dashboard: '.kpi-card', flashcards: '#fc-front-content', exam: '#btn-exam-start',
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
    await click('[data-route="exam"]');
    await click("#btn-exam-start");
    await show("#exam-q-answer");
    await page.evaluate(() => { const start = Date.now(); Date.now = () => start + 1_300_000; });
    await show("#btn-grade-submit");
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
