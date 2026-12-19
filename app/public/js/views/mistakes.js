import {
  escapeHtml,
  rememberSearch,
  renderRichContent,
  renderMath,
  formatShortDate,
} from '../render.js';

const MASTERY_LABELS = {
  1: '1 · 极易错',
  2: '2 · 模糊',
  3: '3 · 基本懂',
  4: '4 · 较熟练',
  5: '5 · 彻底掌握',
};

function normalizeMistakes(res) {
  if (Array.isArray(res)) return res;
  return res?.mistakes || res?.items || [];
}

export async function mountMistakes(container, ctx) {
  const params = ctx.store.routeParams || {};

  const state = {
    allMistakes: [],
    filtered: [],
    courseFilter: params.course || '',
    onlyHighRisk: params.maxMastery === '2' || params.onlyHighRisk === '1',
    query: '',
    loading: true,
  };

  let requestId = 0;
  let qTimer;
  let visible = 30;

  function filterMistakes() {
    const q = state.query.trim().toLowerCase();
    state.filtered = state.allMistakes.filter(m => {
      if (state.onlyHighRisk && Number(m.mastery ?? 1) > 2) return false;
      if (state.courseFilter && m.course !== state.courseFilter) return false;
      return !q || [m.course, m.topic, m.question, m.myError, m.correctKey, m.tags].join(' ').toLowerCase().includes(q);
    });
    visible = 30;
    render();
  }

  async function loadMistakes() {
    const request = ++requestId;
    try {
      const data = await ctx.api('/api/mistakes');
      if (request !== requestId) return;
      state.allMistakes = normalizeMistakes(data);
    } catch (err) {
      ctx.toast(`加载错题本失败：${err.message}`, 'error');
    }
    state.loading = false;
    filterMistakes();
  }

  function openMistakeFormModal(existing = null) {
    const isEdit = Boolean(existing);
    const courses = ctx.getCoursesArray();
    const courseNames = Array.from(
      new Set([...courses.map((c) => c.name), ...state.allMistakes.map((m) => m.course).filter(Boolean)])
    );

    const bodyHtml = `
      <div class="grid-2">
        <label class="field-label">
          <span>所属课程 *</span>
          <input id="mf-course" class="input input-sm" list="mf-course-list" value="${escapeHtml(existing?.course || state.courseFilter || courses[0]?.name || '')}" placeholder="如：深度学习 / 概率统计" />
          <datalist id="mf-course-list">
            ${courseNames.map((n) => `<option value="${escapeHtml(n)}"></option>`).join('')}
          </datalist>
        </label>
        <label class="field-label">
          <span>考点 / 主题 *</span>
          <input id="mf-topic" class="input input-sm" value="${escapeHtml(existing?.topic || '')}" placeholder="如：贝叶斯公式 / 反向传播 Jacobian" />
        </label>
      </div>
      <label class="field-label">
        <span>题目 / 问题核心（支持 $LaTeX$ 公式）*</span>
        <textarea id="mf-question" class="input" style="min-height:85px;">${escapeHtml(existing?.question || '')}</textarea>
      </label>
      <label class="field-label">
        <span>我的错因 / 踩坑点 *</span>
        <textarea id="mf-error" class="input" style="min-height:76px;" placeholder="记录当时为什么写错、漏了什么前提条件…">${escapeHtml(existing?.myError || '')}</textarea>
      </label>
      <label class="field-label">
        <span>正确解法 / 关键公式（支持 $LaTeX$ 公式）*</span>
        <textarea id="mf-key" class="input" style="min-height:92px;">${escapeHtml(existing?.correctKey || '')}</textarea>
      </label>
      <div class="grid-2">
        <label class="field-label">
          <span>当前掌握度 (1–5)</span>
          <select id="mf-mastery" class="input input-sm">
            ${[1, 2, 3, 4, 5]
              .map(
                (v) =>
                  `<option value="${v}" ${Number(existing?.mastery ?? 1) === v ? 'selected' : ''}>${MASTERY_LABELS[v]}</option>`
              )
              .join('')}
          </select>
        </label>
        <label class="field-label">
          <span>标签（逗号分隔，选填）</span>
          <input id="mf-tags" class="input input-sm" value="${escapeHtml((existing?.tags || []).join(', '))}" placeholder="公式推导, 易错点" />
        </label>
      </div>
    `;

    const footerHtml = `
      <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="btn-mf-save">${isEdit ? '保存修改' : '记录错题'}</button>
    `;

    ctx.openModal({
      title: isEdit ? '✏️ 编辑错题' : '➕ 新增错题（同步写入 mistakes.json 与 mistakes.md）',
      bodyHtml,
      footerHtml,
      onMount(modalEl, close) {
        modalEl.querySelector('#btn-mf-save').addEventListener('click', async () => {
          const payload = {
            course: modalEl.querySelector('#mf-course').value.trim(),
            topic: modalEl.querySelector('#mf-topic').value.trim(),
            question: modalEl.querySelector('#mf-question').value.trim(),
            myError: modalEl.querySelector('#mf-error').value.trim(),
            correctKey: modalEl.querySelector('#mf-key').value.trim(),
            mastery: Number(modalEl.querySelector('#mf-mastery').value) || 1,
            tags: modalEl
              .querySelector('#mf-tags')
              .value.split(/[,，]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          };
          if (!payload.course || !payload.question) {
            ctx.toast('请至少填写「所属课程」和「题目内容」', 'warning');
            return;
          }
          try {
            if (isEdit) {
              await ctx.api(`/api/mistakes/${encodeURIComponent(existing.id)}`, {
                method: 'PATCH',
                body: payload,
              });
              ctx.toast('错题已更新', 'success');
            } else {
              await ctx.api('/api/mistakes', {
                method: 'POST',
                body: { ...payload, source: 'manual' },
              });
              ctx.toast('✅ 错题已保存并同步渲染 mistakes.md', 'success');
            }
            close();
            ctx.refreshBootstrap({ silent: true }).catch(() => {});
            await loadMistakes();
          } catch (err) {
            ctx.toast(`保存失败：${err.message}`, 'error');
          }
        });
      },
    });
  }

  async function updateMastery(id, mastery) {
    try {
      await ctx.api(`/api/mistakes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { mastery },
      });
      const item = state.filtered.find((m) => m.id === id);
      if (item) item.mastery = mastery;
      const allItem = state.allMistakes.find((m) => m.id === id);
      if (allItem) allItem.mastery = mastery;
      ctx.toast(`掌握度已更新为「${MASTERY_LABELS[mastery]}」`, 'success', { durationMs: 1800 });
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      filterMistakes();
    } catch (err) {
      ctx.toast(`更新掌握度失败：${err.message}`, 'error');
    }
  }

  async function convertToCard(id) {
    try {
      const res = await ctx.api(`/api/mistakes/${encodeURIComponent(id)}/to-card`, { method: 'POST' });
      const cardId = res?.card?.id || res?.cardId || res?.mistake?.cardId || 'linked';
      const m = state.filtered.find((x) => x.id === id);
      if (m) m.cardId = cardId;
      const ma = state.allMistakes.find((x) => x.id === id);
      if (ma) ma.cardId = cardId;
      ctx.toast('⚡ 已转为 FSRS 闪卡并建立双向关联！', 'success', {
        actionLabel: '立即去刷错题卡',
        onAction: () => ctx.navigate('flashcards', { card: cardId, mode: 'cram' }),
      });
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      render();
    } catch (err) {
      ctx.toast(`转换闪卡失败：${err.message}`, 'error');
    }
  }

  async function deleteMistake(id) {
    if (!window.confirm('确定删除这条错题？将同步更新 mistakes.json 与 mistakes.md。')) return;
    try {
      await ctx.api(`/api/mistakes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      ctx.toast('已删除错题', 'info');
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      await loadMistakes();
    } catch (err) {
      ctx.toast(`删除失败：${err.message}`, 'error');
    }
  }

  function render() {
    const restoreSearch = rememberSearch(container, 'mis-search');
    const all = state.allMistakes;
    const highRiskCount = all.filter((m) => Number(m.mastery ?? 1) <= 2).length;
    const masteredCount = all.filter((m) => Number(m.mastery ?? 1) >= 4).length;
    const linkedCardCount = all.filter((m) => Boolean(m.cardId)).length;

    const courseChoices = Array.from(
      new Set([
        ...ctx.getCoursesArray().map((c) => c.name),
        ...all.map((m) => m.course).filter(Boolean),
      ])
    );

    container.innerHTML = `
      <div class="view-stack">
        <!-- KPI Summary -->
        <section class="grid-4">
          <div class="kpi-card">
            <span class="kpi-label">累计错题</span>
            <span class="kpi-value mono-num">${all.length}</span>
            <span class="kpi-sub">与 Codex 插件 <code>mistakes.json</code> 双向同步</span>
          </div>
          <div class="kpi-card kpi-danger clickable" id="kpi-filter-risk">
            <span class="kpi-label">高危薄弱 (≤ 2星)</span>
            <span class="kpi-value mono-num">${highRiskCount}</span>
            <span class="kpi-sub">考前必须清零的高失分点</span>
          </div>
          <div class="kpi-card kpi-success">
            <span class="kpi-label">已攻克 (≥ 4星)</span>
            <span class="kpi-value mono-num">${masteredCount}</span>
            <span class="kpi-sub">占总错题 ${all.length > 0 ? Math.round((masteredCount / all.length) * 100) : 0}%</span>
          </div>
          <div class="kpi-card kpi-accent clickable" id="kpi-go-mistake-cards">
            <span class="kpi-label">已纳入 FSRS 队列</span>
            <span class="kpi-value mono-num">${linkedCardCount}</span>
            <span class="kpi-sub">点击直接去刷错题闪卡 →</span>
          </div>
        </section>

        <!-- Filter & Action Toolbar -->
        <section class="toolbar-bar">
          <div class="toolbar-group">
            <select id="mis-course-sel" class="input input-sm" style="width:auto;min-width:140px;" aria-label="按课程筛选错题">
              <option value="">全部课程</option>
              ${courseChoices
                .map(
                  (name) =>
                    `<option value="${escapeHtml(name)}" ${name === state.courseFilter ? 'selected' : ''}>${escapeHtml(name)}</option>`
                )
                .join('')}
            </select>

            <button type="button" class="chip-btn warn ${state.onlyHighRisk ? 'active' : ''}" id="mis-chip-risk">
              🔥 仅看高危 (掌握度 ≤ 2)
            </button>

            <input type="search" id="mis-search" class="input input-sm" style="width:230px;" placeholder="搜索考点、题目或错因…" value="${escapeHtml(state.query)}" />
          </div>

          <div class="toolbar-group">
            <button type="button" class="btn btn-primary btn-sm" id="mis-btn-add">➕ 新增错题</button>
          </div>
        </section>

        <!-- Mistakes List -->
        <section style="display:flex;flex-direction:column;gap:14px;">
          ${
            state.loading
              ? `<div class="loading-shell" style="min-height:220px;"><div class="spinner"></div><p>正在读取错题本…</p></div>`
              : state.filtered.length === 0
                ? `<div class="empty-state">
                    <div class="empty-icon">📕</div>
                    <h3 class="empty-title">${all.length === 0 ? '错题本目前干干净净' : '当前筛选条件下没有匹配的错题'}</h3>
                    <p class="empty-desc">刷闪卡时按 <kbd>M</kbd>、限时模拟考交卷自动回流、或点击上方「新增错题」都会自动汇总到这里并同步到 <code>mistakes.md</code>。</p>
                    <button type="button" class="btn btn-primary btn-sm" id="mis-empty-add">记录第一道错题</button>
                   </div>`
                : state.filtered.slice(0, visible)
                    .map((m) => {
                      const mastery = Math.max(1, Math.min(5, Number(m.mastery ?? 1)));
                      const isHighRisk = mastery <= 2;
                      const sourceMap = {
                        mock_exam: '模拟考回流',
                        flashcard: '闪卡转入',
                        manual: '手动录入',
                      };
                      const sourceText = sourceMap[m.source] || m.source || '';
                      return `
                        <article class="mistake-card ${isHighRisk ? 'high-risk' : ''}">
                          <div class="section-head">
                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                              <span class="badge badge-accent">${escapeHtml(m.course || '未分类')}</span>
                              <strong style="font-size:15px;">${escapeHtml(m.topic || '未命名考点')}</strong>
                              ${isHighRisk ? `<span class="badge badge-danger">高危</span>` : ''}
                              ${sourceText ? `<span class="badge badge-subtle">${escapeHtml(sourceText)}</span>` : ''}
                              ${(m.tags || []).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}
                            </div>

                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                              <span style="font-size:12px;color:var(--text-secondary);">掌握度</span>
                              <div class="mastery-picker" role="group" aria-label="设置掌握度 1 到 5">
                                ${[1, 2, 3, 4, 5]
                                  .map((star) => {
                                    const filled = star <= mastery;
                                    const cls = filled
                                      ? mastery <= 2
                                        ? 'filled-low'
                                        : mastery >= 4
                                          ? 'filled-high'
                                          : 'filled'
                                      : '';
                                    return `<button type="button" class="mastery-star ${cls}" data-set-mastery="${escapeHtml(m.id)}" data-val="${star}" title="${MASTERY_LABELS[star]}">${filled ? '★' : '☆'}</button>`;
                                  })
                                  .join('')}
                              </div>
                            </div>
                          </div>

                          <div class="rich-content" style="font-size:15px;">${renderRichContent(m.question || '', { clozeMode: 'back' })}</div>

                          <div class="mistake-blocks">
                            <div class="callout-error">
                              <div class="callout-label" style="color:var(--danger);">❌ 我的错因</div>
                              <div class="rich-content" style="font-size:13.5px;">${renderRichContent(m.myError || '（未填写错因）', { clozeMode: 'back' })}</div>
                            </div>
                            <div class="callout-key">
                              <div class="callout-label" style="color:var(--success);">✅ 正确思路与关键结论</div>
                              <div class="rich-content" style="font-size:13.5px;">${renderRichContent(m.correctKey || '（未填写解析）', { clozeMode: 'back' })}</div>
                            </div>
                          </div>

                          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding-top:6px;border-top:1px solid var(--border-subtle);">
                            <span style="font-size:12px;color:var(--text-muted);" class="mono-num">更新于 ${formatShortDate(m.updatedAt || m.createdAt)}</span>
                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                              ${
                                m.cardId
                                  ? `<button type="button" class="btn btn-subtle btn-xs" data-go-card="${escapeHtml(m.cardId)}">✓ 已关联 FSRS 闪卡 · 去刷题</button>`
                                  : `<button type="button" class="btn btn-primary btn-xs" data-to-card="${escapeHtml(m.id)}">⚡ 一键转为 FSRS 闪卡</button>`
                              }
                              <button type="button" class="btn btn-ghost btn-xs" data-edit-mis="${escapeHtml(m.id)}">✏️ 编辑</button>
                              <button type="button" class="btn btn-danger btn-xs" data-del-mis="${escapeHtml(m.id)}">🗑 删除</button>
                            </div>
                          </div>
                        </article>
                      `;
                    })
                    .join('')
          }
        </section>
      </div>
    `;

    restoreSearch();
    if (state.filtered.length > visible) {
      const more = document.createElement('button');
      more.className = 'btn btn-secondary';
      more.textContent = `继续显示（已显示 ${visible} / ${state.filtered.length} 道）`;
      more.onclick = () => { visible += 30; render(); };
      container.append(more);
    }
    renderMath(container);

    // Events
    container.querySelector('#kpi-filter-risk')?.addEventListener('click', () => {
      state.onlyHighRisk = !state.onlyHighRisk;
      filterMistakes();
    });
    container.querySelector('#kpi-go-mistake-cards')?.addEventListener('click', () => {
      ctx.navigate('flashcards', { onlyMistakes: '1', mode: 'fsrs' });
    });

    container.querySelector('#mis-course-sel')?.addEventListener('change', (e) => {
      state.courseFilter = e.target.value;
      filterMistakes();
    });
    container.querySelector('#mis-chip-risk')?.addEventListener('click', () => {
      state.onlyHighRisk = !state.onlyHighRisk;
      filterMistakes();
    });

    container.querySelector('#mis-search')?.addEventListener('input', (e) => {
      state.query = e.target.value;
      window.clearTimeout(qTimer);
      qTimer = window.setTimeout(filterMistakes, 180);
    });

    container.querySelector('#mis-btn-add')?.addEventListener('click', () => openMistakeFormModal(null));
    container.querySelector('#mis-empty-add')?.addEventListener('click', () => openMistakeFormModal(null));

    container.querySelectorAll('[data-set-mastery]').forEach((btn) => {
      btn.addEventListener('click', () => updateMastery(btn.dataset.setMastery, Number(btn.dataset.val)));
    });
    container.querySelectorAll('[data-to-card]').forEach((btn) => {
      btn.addEventListener('click', () => convertToCard(btn.dataset.toCard));
    });
    container.querySelectorAll('[data-go-card]').forEach((btn) => {
      btn.addEventListener('click', () => ctx.navigate('flashcards', { card: btn.dataset.goCard, mode: 'cram' }));
    });
    container.querySelectorAll('[data-edit-mis]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = state.filtered.find((m) => m.id === btn.dataset.editMis);
        if (target) openMistakeFormModal(target);
      });
    });
    container.querySelectorAll('[data-del-mis]').forEach((btn) => {
      btn.addEventListener('click', () => deleteMistake(btn.dataset.delMis));
    });
  }

  await loadMistakes();
  return () => window.clearTimeout(qTimer);
}
