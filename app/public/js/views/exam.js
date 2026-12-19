import {
  escapeHtml,
  mountRichContent,
  renderRichContent,
  renderMath,
  formatDuration,
  formatShortDate,
} from '../render.js';

function normalizeHistory(res) {
  if (Array.isArray(res)) return res;
  return res?.history || res?.examHistory || res?.items || [];
}

function normalizeQuestions(res) {
  if (Array.isArray(res)) return res;
  return res?.exam?.questions || res?.questions || res?.cards || res?.items || [];
}

export async function mountExam(container, ctx) {
  const params = ctx.store.routeParams || {};
  const courses = ctx.getCoursesArray();
  const decks = ctx.getDecksArray();
  const todayStr = new Date().toLocaleDateString('sv-SE').slice(5);

  const state = {
    phase: 'setup', // setup | running | grading | result
    config: {
      title: params.quick ? `AI 期末 ${params.quick} 分钟快速小测 · ${todayStr}` : `AI 期末限时模拟考 · ${todayStr}`,
      courseIds: [],
      deckIds: [],
      count: params.quick ? 10 : 10,
      timeLimitMin: params.quick ? Number(params.quick) || 15 : 20,
      mode: 'mixed',
      includeMistakes: true,
    },
    questions: [],
    answers: {}, // key -> { userAnswer, flagged, score: null | 0 | 0.5 | 1, myError }
    currentIndex: 0,
    remainingSec: 0,
    startedAtMs: 0,
    durationSec: 0,
    timerId: null,
    exportWrongToMistakes: true,
    updateFsrs: true,
    lastResult: null,
    history: [],
    submitting: false,
  };

  function stopTimer() {
    if (state.timerId) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  async function loadHistory() {
    try {
      const res = await ctx.api('/api/exam/history');
      state.history = normalizeHistory(res);
    } catch (_) {
      state.history = ctx.store.bootstrap?.examHistory || [];
    }
  }

  async function startExam() {
    if (state.starting) return;
    state.starting = true;
    try {
      const payload = {
        courseIds: state.config.courseIds.length > 0 ? state.config.courseIds : undefined,
        deckIds: state.config.deckIds.length > 0 ? state.config.deckIds : undefined,
        includeMistakes: state.config.includeMistakes,
        count: Number(state.config.count),
        timeLimitMin: Number(state.config.timeLimitMin),
        mode: state.config.mode,
      };
      const res = await ctx.api('/api/exam/generate', { method: 'POST', body: payload });
      if (!container.isConnected) return;
      const qs = normalizeQuestions(res);
      if (qs.length === 0) {
        ctx.toast('当前筛选范围内没有足够题目，请放宽课程/牌组限制或先添加闪卡', 'warning');
        return;
      }

      state.questions = qs.map((q, idx) => ({
        ...q,
        _key: q.cardId || q.id || `q_${idx}`,
        cardId: q.cardId || q.id || null,
        front: q.front || q.question || '',
        back: q.back || q.correctKey || q.answer || '',
      }));
      state.answers = Object.create(null);
      for (const q of state.questions) {
        state.answers[q._key] = { userAnswer: '', flagged: false, score: null, myError: '' };
      }
      state.currentIndex = 0;
      state.remainingSec = Number(res.exam.timeLimitMin) * 60;
      const duration = state.remainingSec;
      state.startedAtMs = Date.now();
      state.phase = 'running';

      stopTimer();
      state.timerId = window.setInterval(() => {
        state.remainingSec = Math.max(0, duration - Math.floor((Date.now() - state.startedAtMs) / 1000));
        updateTimerDom();
        if (state.remainingSec <= 0) {
          stopTimer();
          ctx.toast('⏰ 模拟考时间到！已自动进入对照判分环节', 'warning', { durationMs: 4200 });
          enterGrading();
        }
      }, 1000);

      render();
    } catch (err) {
      ctx.toast(`生成试卷失败：${err.message}`, 'error');
    } finally {
      state.starting = false;
    }
  }

  function updateTimerDom() {
    const el = container.querySelector('#exam-countdown');
    if (!el) return;
    const mm = String(Math.floor(state.remainingSec / 60)).padStart(2, '0');
    const ss = String(state.remainingSec % 60).padStart(2, '0');
    el.textContent = `${mm}:${ss}`;
    el.classList.toggle('warn', state.remainingSec <= 180 && state.remainingSec > 60);
    el.classList.toggle('danger', state.remainingSec <= 60);
  }

  function enterGrading() {
    stopTimer();
    state.durationSec = Math.min(state.config.timeLimitMin * 60, Math.max(1, Math.round((Date.now() - state.startedAtMs) / 1000)));
    state.phase = 'grading';
    render();
  }

  function computeGradeSummary() {
    let graded = 0;
    let totalPoints = 0;
    let correct = 0;
    let partial = 0;
    let wrong = 0;
    for (const q of state.questions) {
      const a = state.answers[q._key];
      if (a && a.score !== null) {
        graded++;
        totalPoints += a.score;
        if (a.score === 1) correct++;
        else if (a.score === 0.5) partial++;
        else wrong++;
      }
    }
    const total = state.questions.length || 1;
    const scorePct = Math.round((totalPoints / total) * 100);
    return { graded, total: state.questions.length, correct, partial, wrong, scorePct };
  }

  async function submitExam() {
    if (state.submitting) return;
    const summary = computeGradeSummary();
    if (summary.graded < summary.total) {
      const ok = window.confirm(`还有 ${summary.total - summary.graded} 道题未判分，未判分题将按「0 分（不会）」计算，确定提交吗？`);
      if (!ok) return;
    }

    state.submitting = true;
    try {
      const answersPayload = state.questions.map((q) => {
        const a = state.answers[q._key] || {};
        return {
          cardId: q.cardId,
          mistakeId: q.mistakeId || undefined,
          front: q.front,
          back: q.back,
          course: q.course || undefined,
          topic: q.topic || undefined,
          courseId: q.courseId || undefined,
          score: a.score === null ? 0 : a.score,
          userAnswer: a.userAnswer || '',
          myError: a.myError || undefined,
        };
      });

      const res = await ctx.api('/api/exam/submit', {
        method: 'POST',
        body: {
          title: state.config.title.trim() || `AI 期末模拟考 · ${todayStr}`,
          courseIds: state.config.courseIds,
          durationSec: state.durationSec,
          answers: answersPayload,
          exportWrongToMistakes: state.exportWrongToMistakes,
          updateFsrs: state.updateFsrs,
        },
      });

      const finalSummary = computeGradeSummary();
      const rec = res?.examRecord || res?.exam || res?.record || {};
      state.lastResult = {
        ...finalSummary,
        correct: rec.correctCount ?? finalSummary.correct,
        partial: rec.partialCount ?? finalSummary.partial,
        wrong: rec.wrongCount ?? finalSummary.wrong,
        score: rec.score ?? res?.score ?? finalSummary.scorePct,
        exportedMistakes: res?.exportedMistakes ?? rec.exportedMistakes ?? (state.exportWrongToMistakes ? finalSummary.wrong + finalSummary.partial : 0),
        durationSec: state.durationSec,
        title: rec.title || state.config.title,
      };
      state.phase = 'result';

      ctx.toast(
        state.lastResult.exportedMistakes > 0
          ? `✅ 模拟考已提交！得分 ${state.lastResult.score} 分，已自动回流 ${state.lastResult.exportedMistakes} 道错题`
          : `✅ 模拟考已提交！得分 ${state.lastResult.score} 分`,
        'success',
        { durationMs: 4200 }
      );
      await ctx.refreshBootstrap({ silent: true }).catch(() => {});
      await loadHistory();
      render();
    } catch (err) {
      ctx.toast(`提交失败：${err.message}`, 'error');
    } finally {
      state.submitting = false;
    }
  }

  function renderHistorySection() {
    if (state.history.length === 0) {
      return `
        <section class="panel">
          <div class="section-head">
            <div>
              <h2 class="section-title">📈 历史模拟考成绩</h2>
              <p class="section-sub">完成首场模拟考后，这里将记录你的分数趋势与错题回流统计。</p>
            </div>
          </div>
        </section>
      `;
    }

    const sortedAsc = [...state.history].sort((a, b) =>
      String(a.finishedAt || '').localeCompare(String(b.finishedAt || ''))
    );
    const recent = sortedAsc.slice(-12);
    const recentDesc = [...sortedAsc].reverse().slice(0, 20);
    const barMax = 100;
    const barsHtml = recent
      .map((item) => {
        const sc = Math.max(0, Math.min(100, Number(item.score ?? 0)));
        const color = sc >= 85 ? 'var(--success)' : sc >= 65 ? 'var(--accent)' : 'var(--danger)';
        const tip = `${item.title || '模拟考'} · ${sc} 分 (${formatShortDate(item.finishedAt)})`;
        return `
          <div style="flex:1;min-width:26px;display:flex;flex-direction:column;align-items:center;gap:4px;" data-tip="${escapeHtml(tip)}">
            <span class="mono-num" style="font-size:11px;color:var(--text-secondary);">${sc}</span>
            <div style="width:100%;max-width:34px;height:86px;background:var(--bg-subtle);border-radius:7px;display:flex;align-items:flex-end;overflow:hidden;">
              <div style="width:100%;height:${(sc / barMax) * 100}%;background:${color};border-radius:7px 7px 0 0;"></div>
            </div>
            <span style="font-size:10.5px;color:var(--text-muted);">${escapeHtml(String(item.finishedAt || '').slice(5, 10) || '—')}</span>
          </div>
        `;
      })
      .join('');

    return `
      <section class="panel" style="display:flex;flex-direction:column;gap:16px;">
        <div class="section-head">
          <div>
            <h2 class="section-title">📈 历史模拟考趋势（共 ${state.history.length} 场）</h2>
            <p class="section-sub">检验限时闭卷状态下的真实召回率与薄弱点收敛情况</p>
          </div>
        </div>

        <div style="display:flex;align-items:flex-end;gap:10px;padding:10px 12px;background:var(--bg-elevated);border-radius:12px;overflow-x:auto;">
          ${barsHtml}
        </div>

        <div style="overflow-x:auto;">
          <table class="data-table">
            <thead>
              <tr>
                <th>试卷名称</th>
                <th>得分</th>
                <th>掌握分布 (对 / 半对 / 错)</th>
                <th>耗时</th>
                <th>回流错题</th>
                <th>完成时间</th>
              </tr>
            </thead>
            <tbody>
              ${recentDesc
                .map((h) => {
                  const sc = Number(h.score ?? 0);
                  const tone = sc >= 85 ? 'success' : sc >= 65 ? 'accent' : 'danger';
                  return `
                    <tr>
                      <td style="font-weight:600;">${escapeHtml(h.title || '限时模拟考')}</td>
                      <td><span class="badge badge-${tone} mono-num">${sc} 分</span></td>
                      <td class="mono-num">
                        <span style="color:var(--success)">✓ ${h.correctCount ?? 0}</span> /
                        <span style="color:var(--warning)">◐ ${h.partialCount ?? 0}</span> /
                        <span style="color:var(--danger)">✗ ${h.wrongCount ?? 0}</span>
                        <span style="color:var(--text-muted)">(共 ${h.totalQuestions ?? 0} 题)</span>
                      </td>
                      <td class="mono-num">${formatDuration(h.durationSec)}</td>
                      <td class="mono-num">${h.exportedMistakes ?? 0} 题</td>
                      <td class="mono-num" style="color:var(--text-muted);">${formatShortDate(h.finishedAt)}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderSetup() {
    const counts = [5, 10, 20, 30];
    const times = [10, 15, 20, 45];
    const modes = [
      { id: 'mixed', label: '综合混合 (mixed)' },
      { id: 'formula', label: '公式与推导优先 (formula)' },
      { id: 'cloze', label: '概念挖空优先 (cloze)' },
    ];

    container.innerHTML = `
      <div class="view-stack">
        <section class="panel" style="display:flex;flex-direction:column;gap:18px;">
          <div class="section-head">
            <div>
              <h2 class="section-title">📝 发起限时闭卷模拟考</h2>
              <p class="section-sub">脱离提示与间隔预览，在真实倒计时下默写公式与推导，考后对照答案自评并将错题一键写入错题本</p>
            </div>
          </div>

          <div class="grid-2">
            <label class="field-label">
              <span>本场试卷标题</span>
              <input id="exam-title" class="input" type="text" value="${escapeHtml(state.config.title)}" />
            </label>
            <label class="field-label">
              <span>命题偏好</span>
              <select id="exam-mode" class="input">
                ${modes
                  .map(
                    (m) => `<option value="${m.id}" ${state.config.mode === m.id ? 'selected' : ''}>${escapeHtml(m.label)}</option>`
                  )
                  .join('')}
              </select>
            </label>
          </div>

          <div class="grid-2">
            <div class="field-label">
              <span>题量选择</span>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${counts
                  .map(
                    (n) =>
                      `<button type="button" class="chip-btn ${state.config.count === n ? 'active' : ''}" data-ex-count="${n}">${n} 题</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div class="field-label">
              <span>考试限时</span>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${times
                  .map(
                    (m) =>
                      `<button type="button" class="chip-btn ${state.config.timeLimitMin === m ? 'active' : ''}" data-ex-time="${m}">${m} 分钟</button>`
                  )
                  .join('')}
              </div>
            </div>
          </div>

          ${
            courses.length > 0
              ? `<div class="field-label">
                  <span>考查课程（不选则默认全部课程）</span>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    ${courses
                      .map((c) => {
                        const active = state.config.courseIds.includes(c.id);
                        return `<button type="button" class="chip-btn ${active ? 'active' : ''}" data-ex-course="${escapeHtml(c.id)}">${escapeHtml(c.name)}</button>`;
                      })
                      .join('')}
                  </div>
                 </div>`
              : ''
          }

          ${
            decks.length > 0
              ? `<div class="field-label">
                  <span>指定来源牌组（可选，不选则从全部牌组抽题）</span>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    ${decks
                      .map((d) => {
                        const active = state.config.deckIds.includes(d.id);
                        return `<button type="button" class="chip-btn ${active ? 'active' : ''}" data-ex-deck="${escapeHtml(d.id)}">${escapeHtml(d.deckName || d.id)} (${Number(d.total ?? d.cardCount ?? 0)})</button>`;
                      })
                      .join('')}
                  </div>
                 </div>`
              : ''
          }

          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding-top:6px;border-top:1px solid var(--border-subtle);">
            <label class="toggle-inline">
              <input type="checkbox" id="exam-inc-mistakes" ${state.config.includeMistakes ? 'checked' : ''} />
              <span>优先混入错题本中的高危错题进行突击复测</span>
            </label>
            <button type="button" class="btn btn-primary btn-lg" id="btn-exam-start">🚀 生成试卷并开始计时</button>
          </div>
        </section>

        ${renderHistorySection()}
      </div>
    `;

    container.querySelector('#exam-title')?.addEventListener('input', (e) => {
      state.config.title = e.target.value;
    });
    container.querySelector('#exam-mode')?.addEventListener('change', (e) => {
      state.config.mode = e.target.value;
    });
    container.querySelector('#exam-inc-mistakes')?.addEventListener('change', (e) => {
      state.config.includeMistakes = e.target.checked;
    });

    container.querySelectorAll('[data-ex-count]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.config.count = Number(btn.dataset.exCount);
        renderSetup();
      });
    });
    container.querySelectorAll('[data-ex-time]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.config.timeLimitMin = Number(btn.dataset.exTime);
        renderSetup();
      });
    });
    container.querySelectorAll('[data-ex-course]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.exCourse;
        if (state.config.courseIds.includes(id)) {
          state.config.courseIds = state.config.courseIds.filter((x) => x !== id);
        } else {
          state.config.courseIds = [...state.config.courseIds, id];
        }
        renderSetup();
      });
    });
    container.querySelectorAll('[data-ex-deck]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.exDeck;
        if (state.config.deckIds.includes(id)) {
          state.config.deckIds = state.config.deckIds.filter((x) => x !== id);
        } else {
          state.config.deckIds = [...state.config.deckIds, id];
        }
        renderSetup();
      });
    });

    container.querySelector('#btn-exam-start')?.addEventListener('click', startExam);
  }

  function renderRunning() {
    const q = state.questions[state.currentIndex];
    const ans = state.answers[q._key];
    const answeredCount = state.questions.filter((item) => (state.answers[item._key]?.userAnswer || '').trim()).length;
    const mm = String(Math.floor(state.remainingSec / 60)).padStart(2, '0');
    const ss = String(state.remainingSec % 60).padStart(2, '0');

    container.innerHTML = `
      <div class="view-stack" style="max-width:980px;margin:0 auto;">
        <div class="exam-sticky-bar">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <strong>${escapeHtml(state.config.title)}</strong>
            <span class="badge badge-subtle mono-num">第 ${state.currentIndex + 1} / ${state.questions.length} 题</span>
            <span class="badge badge-accent mono-num">已作答 ${answeredCount} / ${state.questions.length}</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <span id="exam-countdown" class="exam-timer mono-num">${mm}:${ss}</span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-exam-finish">交卷进入判分</button>
          </div>
        </div>

        <section class="panel panel-tight">
          <div class="q-nav-grid">
            ${state.questions
              .map((item, idx) => {
                const a = state.answers[item._key];
                const cls = [
                  'q-pill',
                  'mono-num',
                  idx === state.currentIndex ? 'current' : '',
                  (a?.userAnswer || '').trim() ? 'answered' : '',
                  a?.flagged ? 'flagged' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return `<button type="button" class="${cls}" data-q-jump="${idx}">${idx + 1}</button>`;
              })
              .join('')}
          </div>
        </section>

        <article class="panel" style="display:flex;flex-direction:column;gap:16px;">
          <div class="section-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="badge badge-accent mono-num">Q${state.currentIndex + 1}</span>
              ${(q.tags || []).slice(0, 4).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}
            </div>
            <button type="button" class="chip-btn warn ${ans.flagged ? 'active' : ''}" id="btn-q-flag">
              🚩 ${ans.flagged ? '已标记待复查' : '标记待复查'}
            </button>
          </div>

          <div id="exam-q-front" class="fc-front"></div>

          <label class="field-label">
            <span>你的作答 / 推导草稿（交卷后将与标准 KaTeX 解析并排对照判分）</span>
            <textarea id="exam-q-answer" class="input" style="min-height:145px;" placeholder="在此写下你的核心公式、关键步骤或结论要点…">${escapeHtml(ans.userAnswer)}</textarea>
          </label>

          <div style="display:flex;justify-content:space-between;align-items:center;padding-top:6px;">
            <button type="button" class="btn btn-ghost" id="btn-q-prev" ${state.currentIndex === 0 ? 'disabled' : ''}>← 上一题</button>
            ${
              state.currentIndex < state.questions.length - 1
                ? `<button type="button" class="btn btn-primary" id="btn-q-next">下一题 →</button>`
                : `<button type="button" class="btn btn-success" id="btn-q-finish-last">完成并交卷判分 ✓</button>`
            }
          </div>
        </article>
      </div>
    `;

    mountRichContent(container.querySelector('#exam-q-front'), q.front, { clozeMode: 'exam' });
    updateTimerDom();

    container.querySelector('#exam-q-answer')?.addEventListener('input', (e) => {
      ans.userAnswer = e.target.value;
      const pill = container.querySelector(`[data-q-jump="${state.currentIndex}"]`);
      if (pill) pill.classList.toggle('answered', Boolean(ans.userAnswer.trim()));
    });

    container.querySelector('#btn-q-flag')?.addEventListener('click', () => {
      ans.flagged = !ans.flagged;
      renderRunning();
    });

    container.querySelectorAll('[data-q-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.currentIndex = Number(btn.dataset.qJump);
        renderRunning();
      });
    });

    container.querySelector('#btn-q-prev')?.addEventListener('click', () => {
      state.currentIndex = Math.max(0, state.currentIndex - 1);
      renderRunning();
    });
    container.querySelector('#btn-q-next')?.addEventListener('click', () => {
      state.currentIndex = Math.min(state.questions.length - 1, state.currentIndex + 1);
      renderRunning();
    });

    const confirmFinish = () => {
      const unanswered = state.questions.length - state.questions.filter((item) => (state.answers[item._key]?.userAnswer || '').trim()).length;
      if (unanswered > 0 && !window.confirm(`还有 ${unanswered} 题未填写草稿，确定现在交卷进入判分吗？`)) {
        return;
      }
      enterGrading();
    };
    container.querySelector('#btn-exam-finish')?.addEventListener('click', confirmFinish);
    container.querySelector('#btn-q-finish-last')?.addEventListener('click', confirmFinish);
  }

  function renderGrading() {
    const sum = computeGradeSummary();
    container.innerHTML = `
      <div class="view-stack" style="max-width:1040px;margin:0 auto;">
        <div class="exam-sticky-bar">
          <div>
            <strong>📋 对照标准答案自评判分</strong>
            <div style="font-size:12px;color:var(--text-secondary);">
              已判 <span class="mono-num">${sum.graded}/${sum.total}</span> ·
              实时得分 <strong class="mono-num" style="color:var(--accent);">${sum.scorePct} 分</strong> ·
              用时 ${formatDuration(state.durationSec)}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <label class="toggle-inline" style="font-size:12.5px;">
              <input type="checkbox" id="gr-export-mistakes" ${state.exportWrongToMistakes ? 'checked' : ''} />
              <span>错题/半对一键写入错题本</span>
            </label>
            <label class="toggle-inline" style="font-size:12.5px;">
              <input type="checkbox" id="gr-update-fsrs" ${state.updateFsrs ? 'checked' : ''} />
              <span>同步更新 FSRS-5</span>
            </label>
            <button type="button" class="btn btn-primary btn-sm" id="btn-grade-submit">✅ 提交成绩并保存</button>
          </div>
        </div>

        ${state.questions
          .map((q, idx) => {
            const a = state.answers[q._key];
            const needsErrorNote = a.score === 0 || a.score === 0.5;
            return `
              <article class="grade-card" data-grade-key="${escapeHtml(q._key)}">
                <div class="section-head">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="badge badge-accent mono-num">第 ${idx + 1} 题</span>
                    ${a.flagged ? `<span class="badge badge-warning">🚩 考中标记</span>` : ''}
                    ${(q.tags || []).slice(0, 3).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}
                  </div>
                  <div class="grade-actions">
                    <button type="button" class="grade-btn ${a.score === 1 ? 'active-1' : ''}" data-set-score="${escapeHtml(q._key)}" data-val="1">✓ 完全掌握 (1分)</button>
                    <button type="button" class="grade-btn ${a.score === 0.5 ? 'active-05' : ''}" data-set-score="${escapeHtml(q._key)}" data-val="0.5">◐ 半对 (0.5分)</button>
                    <button type="button" class="grade-btn ${a.score === 0 ? 'active-0' : ''}" data-set-score="${escapeHtml(q._key)}" data-val="0">✗ 不会 (0分)</button>
                  </div>
                </div>

                <div class="rich-content" style="font-size:15.5px;font-weight:500;">${renderRichContent(q.front, { clozeMode: 'back' })}</div>

                <div class="grade-compare">
                  <div class="grade-box">
                    <div class="grade-box-label">✍️ 你的作答</div>
                    <div style="white-space:pre-wrap;font-size:13.5px;color:${a.userAnswer.trim() ? 'var(--text-primary)' : 'var(--text-muted)'};">${escapeHtml(a.userAnswer.trim() || '（未填写作答草稿）')}</div>
                  </div>
                  <div class="grade-box">
                    <div class="grade-box-label">✅ 标准解析 (KaTeX)</div>
                    <div class="rich-content" style="font-size:14px;">${renderRichContent(q.back, { clozeMode: 'back' })}</div>
                    ${
                      Array.isArray(q.steps) && q.steps.length > 0
                        ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border-subtle);font-size:13px;">
                            ${q.steps.map((s, si) => `<div style="margin:3px 0;"><strong>步骤 ${si + 1}：</strong>${renderRichContent(s, { clozeMode: 'back' })}</div>`).join('')}
                           </div>`
                        : ''
                    }
                  </div>
                </div>

                ${
                  needsErrorNote
                    ? `<label class="field-label">
                        <span style="color:var(--danger);">错因复盘备注（将随本题自动写入 mistakes.json）</span>
                        <input type="text" class="input input-sm" data-err-note="${escapeHtml(q._key)}" value="${escapeHtml(a.myError)}" placeholder="如：忘记除以 √d_k / 梯度符号写反 / 条件概率分母漏写…" />
                       </label>`
                    : ''
                }
              </article>
            `;
          })
          .join('')}

        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-ghost" id="btn-grade-cancel">放弃本次作答</button>
          <button type="button" class="btn btn-primary btn-lg" id="btn-grade-submit-bottom">✅ 提交模拟考并保存成绩</button>
        </div>
      </div>
    `;

    renderMath(container);

    container.querySelector('#gr-export-mistakes')?.addEventListener('change', (e) => {
      state.exportWrongToMistakes = e.target.checked;
    });
    container.querySelector('#gr-update-fsrs')?.addEventListener('change', (e) => {
      state.updateFsrs = e.target.checked;
    });

    container.querySelectorAll('[data-set-score]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.setScore;
        state.answers[key].score = Number(btn.dataset.val);
        renderGrading();
      });
    });

    container.querySelectorAll('[data-err-note]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        state.answers[inp.dataset.errNote].myError = e.target.value;
      });
    });

    container.querySelector('#btn-grade-submit')?.addEventListener('click', submitExam);
    container.querySelector('#btn-grade-submit-bottom')?.addEventListener('click', submitExam);
    container.querySelector('#btn-grade-cancel')?.addEventListener('click', () => {
      if (window.confirm('确定放弃本次模拟考记录？')) {
        state.phase = 'setup';
        render();
      }
    });
  }

  function renderResult() {
    const r = state.lastResult;
    const score = Number(r?.score ?? 0);
    const tone = score >= 85 ? 'var(--success)' : score >= 65 ? 'var(--accent)' : 'var(--danger)';

    container.innerHTML = `
      <div class="view-stack">
        <section class="panel" style="text-align:center;padding:34px 24px;display:flex;flex-direction:column;align-items:center;gap:14px;">
          <span class="badge badge-accent">模拟考成绩报告</span>
          <h2 style="margin:0;font-size:20px;">${escapeHtml(r?.title || 'AI 期末限时模拟考')}</h2>
          <div class="mono-num" style="font-size:52px;font-weight:800;line-height:1.1;color:${tone};">${score}<span style="font-size:20px;margin-left:4px;">分</span></div>
          <div style="display:flex;gap:18px;flex-wrap:wrap;justify-content:center;font-size:13.5px;color:var(--text-secondary);">
            <span>✓ 完全掌握 <strong class="mono-num" style="color:var(--success)">${r.correct}</strong></span>
            <span>◐ 半对 <strong class="mono-num" style="color:var(--warning)">${r.partial}</strong></span>
            <span>✗ 不会 <strong class="mono-num" style="color:var(--danger)">${r.wrong}</strong></span>
            <span>⏱ 用时 <strong class="mono-num">${formatDuration(r.durationSec)}</strong></span>
            <span>📝 已回流错题 <strong class="mono-num" style="color:var(--accent)">${r.exportedMistakes}</strong> 道</span>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:8px;">
            <button type="button" class="btn btn-primary" id="btn-res-mistakes">📕 去错题本专项复盘</button>
            <button type="button" class="btn btn-secondary" id="btn-res-again">🔄 再考一套</button>
            <button type="button" class="btn btn-ghost" id="btn-res-dash">返回总览</button>
          </div>
        </section>

        ${renderHistorySection()}
      </div>
    `;

    container.querySelector('#btn-res-mistakes')?.addEventListener('click', () => ctx.navigate('mistakes', { maxMastery: '2' }));
    container.querySelector('#btn-res-again')?.addEventListener('click', () => {
      state.phase = 'setup';
      render();
    });
    container.querySelector('#btn-res-dash')?.addEventListener('click', () => ctx.navigate('dashboard'));
  }

  function render() {
    if (state.phase === 'running') renderRunning();
    else if (state.phase === 'grading') renderGrading();
    else if (state.phase === 'result') renderResult();
    else renderSetup();
  }

  await loadHistory();
  render();

  return () => {
    stopTimer();
  };
}
