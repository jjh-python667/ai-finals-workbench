import {
  escapeHtml,
  rememberSearch,
  renderRichContent,
  renderMath,
  formatShortDate,
} from '../render.js';
import { openCheatSheetModal } from './finals.js';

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

const ERROR_CATEGORY_PRESETS = ['概念混淆', '维度', '符号', '条件遗漏', '计算', '时间不足'];

function needsCourseConfirm(m) {
  return Boolean(
    m?.needsCourseConfirmation ||
    (m?.courseMigrationStatus && m.courseMigrationStatus !== 'matched' && m.courseMigrationStatus !== 'confirmed')
  );
}

function downloadJsonFile(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

export async function mountMistakes(container, ctx) {
  const params = ctx.store.routeParams || {};

  function resolveInitialCourseFilter() {
    const courses = ctx.getCoursesArray();
    if (params.courseId) return params.courseId;
    if (params.pendingConfirm === '1') return '__pending__';
    if (params.course) {
      const byId = courses.find((c) => c.id === params.course);
      if (byId) return byId.id;
      const byName = courses.filter((c) => c.name === params.course);
      if (byName.length === 1) return byName[0].id;
      return `legacy:${params.course}`;
    }
    return '';
  }

  const savedUi = ctx.getRouteUiState('mistakes');
  const hasExplicitParams = Boolean(params.courseId || params.course || params.maxMastery || params.onlyHighRisk || params.pendingConfirm);
  const state = {
    allMistakes: [],
    filtered: [],
    courseFilter: hasExplicitParams ? resolveInitialCourseFilter() : (savedUi.courseFilter ?? ''),
    onlyHighRisk: hasExplicitParams ? (params.maxMastery === '2' || params.onlyHighRisk === '1') : Boolean(savedUi.onlyHighRisk),
    query: hasExplicitParams ? '' : (savedUi.query || ''),
    loading: true,
    redoQueue: null, // active closed-book high-risk redo session preserving current filters
  };

  function persistMistakeFilters() {
    ctx.saveRouteUiState('mistakes', {
      courseFilter: state.courseFilter,
      onlyHighRisk: state.onlyHighRisk,
      query: state.query,
    });
  }

  let requestId = 0;
  let qTimer;
  let visible = 30;

  function resolveCourseName(m) {
    if (m?.courseId) {
      const c = ctx.getCourseById(m.courseId);
      if (c?.name) return c.name;
    }
    return m?.course || m?.legacyCourseName || '未分类';
  }

  function filterMistakes() {
    persistMistakeFilters();
    const q = state.query.trim().toLowerCase();
    state.filtered = state.allMistakes.filter((m) => {
      if (state.onlyHighRisk && Number(m.mastery ?? 1) > 2) return false;
      if (state.courseFilter === '__pending__') {
        if (!needsCourseConfirm(m)) return false;
      } else if (state.courseFilter.startsWith('legacy:')) {
        const legacyName = state.courseFilter.slice('legacy:'.length);
        if (m.courseId || (m.course || m.legacyCourseName || '') !== legacyName) return false;
      } else if (state.courseFilter) {
        if (m.courseId !== state.courseFilter) return false;
      }
      if (!q) return true;
      const resolvedCourse = resolveCourseName(m);
      return [
        resolvedCourse,
        m.course,
        m.legacyCourseName,
        m.topic,
        m.question,
        m.myError,
        m.correctKey,
        Array.isArray(m.tags) ? m.tags.join(' ') : m.tags,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q);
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

  async function confirmLegacyCourse(mistakeId, courseId) {
    if (!courseId) {
      ctx.toast('请先选择目标课程', 'warning');
      return;
    }
    const courseObj = ctx.getCourseById(courseId);
    try {
      await ctx.api(`/api/mistakes/${encodeURIComponent(mistakeId)}/confirm-course`, {
        method: 'POST',
        body: { courseId },
      });
      ctx.toast(`已确认归属课程「${courseObj?.name || courseId}」`, 'success');
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      await loadMistakes();
    } catch (err) {
      ctx.toast(`确认课程归属失败：${err.message}`, 'error');
    }
  }

  function openMistakeFormModal(existing = null) {
    const isEdit = Boolean(existing);
    const courses = ctx.getCoursesArray();
    const initialCourseId =
      existing?.courseId ||
      (!state.courseFilter.startsWith('legacy:') && state.courseFilter !== '__pending__' ? state.courseFilter : '') ||
      courses[0]?.id ||
      '';
    const isCustom = !initialCourseId && Boolean(existing?.course);

    const bodyHtml = `
      <div class="grid-2">
        <label class="field-label">
          <span>所属课程 *</span>
          <select id="mf-course-id" class="input input-sm">
            ${courses
              .map(
                (c) =>
                  `<option value="${escapeHtml(c.id)}" ${!isCustom && c.id === initialCourseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
              )
              .join('')}
            <option value="__custom__" ${isCustom || courses.length === 0 ? 'selected' : ''}>自定义 / 暂不关联课程</option>
          </select>
          <input id="mf-course-custom" class="input input-sm ${isCustom || courses.length === 0 ? '' : 'hidden'}" style="margin-top:6px;" value="${escapeHtml(isCustom ? existing?.course || '' : '')}" placeholder="输入自定义课程名称…" />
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
        <span>第一次错在哪一行 / 哪一步</span>
        <input id="mf-first-line" class="input input-sm" value="${escapeHtml(existing?.firstErrorLine || '')}" placeholder="如：第 2 步矩阵相乘把内维 128 与外维 64 搞反" />
      </label>
      <div class="field-label">
        <span>错因分类（点击预置或自填）</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
          ${ERROR_CATEGORY_PRESETS.map(
            (cat) => `<button type="button" class="chip-btn ${(existing?.errorTags || []).includes(cat) ? 'active' : ''}" data-preset-err-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`
          ).join('')}
        </div>
        <input id="mf-error-tag" class="input input-sm" value="${escapeHtml((existing?.errorTags || [])[0] || '')}" placeholder="可点选上方分类或自定义错因标签…" />
      </div>
      <label class="field-label">
        <span>当时为什么写错 / 踩坑点 *</span>
        <textarea id="mf-error" class="input" style="min-height:70px;" placeholder="记录当时为什么写错、漏了什么前提条件…">${escapeHtml(existing?.whyWrong || existing?.myError || '')}</textarea>
      </label>
      <label class="field-label">
        <span>正确依据 / 关键公式（支持 $LaTeX$ 公式）*</span>
        <textarea id="mf-key" class="input" style="min-height:86px;">${escapeHtml(existing?.correctBasis || existing?.correctKey || '')}</textarea>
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
        const courseSel = modalEl.querySelector('#mf-course-id');
        const customInput = modalEl.querySelector('#mf-course-custom');
        courseSel?.addEventListener('change', () => {
          customInput.classList.toggle('hidden', courseSel.value !== '__custom__');
        });
        modalEl.querySelectorAll('[data-preset-err-cat]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const val = btn.dataset.presetErrCat;
            modalEl.querySelector('#mf-error-tag').value = val;
            modalEl.querySelectorAll('[data-preset-err-cat]').forEach((b) => b.classList.toggle('active', b === btn));
          });
        });

        modalEl.querySelector('#btn-mf-save').addEventListener('click', async () => {
          const pickedId = courseSel.value;
          const courseObj = pickedId && pickedId !== '__custom__' ? ctx.getCourseById(pickedId) : null;
          const courseName = courseObj ? courseObj.name : customInput.value.trim();
          const firstErrorLine = modalEl.querySelector('#mf-first-line').value.trim();
          const errTag = modalEl.querySelector('#mf-error-tag').value.trim();
          const myError = modalEl.querySelector('#mf-error').value.trim();
          const correctKey = modalEl.querySelector('#mf-key').value.trim();
          const payload = {
            courseId: courseObj ? courseObj.id : null,
            course: courseName,
            needsCourseConfirmation: courseObj ? false : undefined,
            topic: modalEl.querySelector('#mf-topic').value.trim(),
            question: modalEl.querySelector('#mf-question').value.trim(),
            firstErrorLine,
            whyWrong: myError,
            myError,
            correctBasis: correctKey,
            correctKey,
            errorTags: errTag ? [errTag] : [],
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
      ctx.toast(
        res?.reused ? '🔄 已同步更新关联的 FSRS 闪卡（未重复建卡）' : '⚡ 已转为 FSRS 闪卡并建立双向关联！',
        'success',
        {
          actionLabel: '立即去刷错题卡',
          onAction: () => ctx.navigate('flashcards', { card: cardId, mode: 'cram' }),
        }
      );
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      render();
    } catch (err) {
      ctx.toast(`转换闪卡失败：${err.message}`, 'error');
    }
  }

  async function openRedoModal(items, { variantMode = false } = {}) {
    if (!items || items.length === 0) {
      ctx.toast('当前筛选范围内没有可重做的高危错题', 'warning');
      return;
    }
    let idx = 0;
    let hintUsed = false;
    let revealed = false;
    let userAnswer = '';
    let activeVariant = null;
    let completedStats = { indep: 0, hinted: 0, wrong: 0 };

    async function loadVariantIfNeeded(m) {
      activeVariant = null;
      if (!variantMode) return;
      try {
        const res = await ctx.api(`/api/mistakes/${encodeURIComponent(m.id)}/variant`, { method: 'POST', body: {} });
        activeVariant = res?.variant || res;
      } catch (_) {
        activeVariant = null;
      }
    }

    await loadVariantIfNeeded(items[0]);

    ctx.openModal({
      title: variantMode ? '🔁 变式推导再练（不改原题记录）' : `🎯 高危错题闭卷重做（共 ${items.length} 题）`,
      wide: true,
      bodyHtml: `<div id="mis-redo-stage"></div>`,
      footerHtml: `<button type="button" class="btn btn-ghost" data-modal-close>返回当前筛选列表</button>`,
      onMount(modalEl, close) {
        const host = modalEl.querySelector('#mis-redo-stage');
        const paint = () => {
          if (idx >= items.length) {
            host.innerHTML = `
              <div class="empty-state" style="padding:28px;">
                <div class="empty-icon">✅</div>
                <h3 class="empty-title">本轮错题闭卷重做完成</h3>
                <p class="empty-desc">独立通过 ${completedStats.indep} 题 · 提示后完成 ${completedStats.hinted} 题 · 仍需回访 ${completedStats.wrong} 题。返回后将保持你原有的课程与筛选条件。</p>
                <button type="button" class="btn btn-primary" id="redo-done-close">返回原筛选列表</button>
              </div>
            `;
            host.querySelector('#redo-done-close')?.addEventListener('click', () => {
              close();
              loadMistakes();
            });
            return;
          }
          const m = items[idx];
          const promptText = activeVariant?.question || activeVariant?.front || m.question;
          const answerText = activeVariant?.correctKey || activeVariant?.back || m.correctBasis || m.correctKey;
          const hintText = activeVariant?.firstErrorHint || m.firstErrorLine || m.whyWrong || m.myError || '先核对公式维度与前提条件';

          host.innerHTML = `
            <div style="display:flex;flex-direction:column;gap:12px;">
              <div class="section-head">
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                  <span class="badge badge-accent mono-num">第 ${idx + 1} / ${items.length} 题</span>
                  <span class="badge badge-subtle">${escapeHtml(resolveCourseName(m))} · ${escapeHtml(m.topic || '')}</span>
                  ${activeVariant ? `<span class="badge badge-violet">变式题（原题答案不变）</span>` : ''}
                  ${m.sourceRef ? `<span class="badge badge-subtle">📚 ${escapeHtml(m.sourceRef)}</span>` : ''}
                </div>
                ${!revealed ? `<button type="button" class="btn btn-ghost btn-xs" id="redo-hint-btn">💡 ${hintUsed ? '已查看首处易错提示' : '查看首处错误提示'}</button>` : ''}
              </div>

              <div class="grade-box rich-content" style="font-size:15.5px;">${renderRichContent(promptText, { clozeMode: revealed ? 'back' : 'exam' })}</div>

              ${hintUsed ? `<div class="fc-hint-box">💡 易错定位：${escapeHtml(hintText)}</div>` : ''}

              <label class="field-label">
                <span>你的闭卷推导 / 结论（采用用户确认评分，不以字符串相等误判等价推导）</span>
                <textarea id="redo-user-ans" class="input" style="min-height:90px;" placeholder="写出关键推导步骤、矩阵维度或结论…">${escapeHtml(userAnswer)}</textarea>
              </label>

              ${
                !revealed
                  ? `<button type="button" class="btn btn-primary" id="redo-reveal">核对标准推导与依据</button>`
                  : `<div class="callout-key">
                       <div class="callout-label" style="color:var(--success);">✅ 标准正确依据</div>
                       <div class="rich-content" style="font-size:14px;">${renderRichContent(answerText, { clozeMode: 'back' })}</div>
                     </div>
                     <div style="display:flex;gap:8px;flex-wrap:wrap;">
                       <button type="button" class="btn btn-success btn-sm" id="redo-pass-indep" ${hintUsed ? 'disabled' : ''}>✓ 独立做对</button>
                       <button type="button" class="btn btn-subtle btn-sm" id="redo-pass-hinted">💡 提示后做对</button>
                       <button type="button" class="btn btn-danger btn-sm" id="redo-fail">✗ 仍不会（记入尝试）</button>
                     </div>`
              }
            </div>
          `;
          renderMath(host);
          host.querySelector('#redo-user-ans')?.addEventListener('input', (e) => {
            userAnswer = e.target.value;
          });
          host.querySelector('#redo-hint-btn')?.addEventListener('click', () => {
            hintUsed = true;
            paint();
          });
          host.querySelector('#redo-reveal')?.addEventListener('click', () => {
            revealed = true;
            paint();
          });
          const submitAttempt = async ({ passed, usedHint }) => {
            try {
              await ctx.api(`/api/mistakes/${encodeURIComponent(m.id)}/attempts`, {
                method: 'POST',
                body: {
                  passed,
                  hintUsed: usedHint,
                  userAnswer: userAnswer.trim(),
                  firstErrorLine: !passed ? (m.firstErrorLine || '重做仍未独立通过') : undefined,
                  variantOf: activeVariant ? m.id : undefined,
                  updateMastery: true,
                },
              });
              ctx.recordPracticeOutcome?.({
                courseId: m.courseId, mode: 'mistakes', filter: m.mastery <= 2 ? 'high_risk' : '',
                independent: !usedHint, passed,
              });
              if (passed && !usedHint) completedStats.indep++;
              else if (passed) completedStats.hinted++;
              else completedStats.wrong++;
              idx++;
              hintUsed = false;
              revealed = false;
              userAnswer = '';
              if (idx < items.length) await loadVariantIfNeeded(items[idx]);
              paint();
            } catch (err) {
              ctx.toast(`记录重做尝试失败：${err.message}`, 'error');
            }
          };
          host.querySelector('#redo-pass-indep')?.addEventListener('click', () => submitAttempt({ passed: true, usedHint: false }));
          host.querySelector('#redo-pass-hinted')?.addEventListener('click', () => submitAttempt({ passed: true, usedHint: true }));
          host.querySelector('#redo-fail')?.addEventListener('click', () => submitAttempt({ passed: false, usedHint: hintUsed }));
        };
        paint();
      },
    });
  }

  async function openDerivationMicroLabModal() {
    try {
      const res = await ctx.api('/api/practice/templates');
      const templates = Array.isArray(res?.templates) ? res.templates : [];
      if (!templates.length) {
        ctx.toast('暂无推导模板', 'warning');
        return;
      }
      let activeIdx = 0;
      let useVariant = false;
      let revealed = false;
      ctx.openModal({
        title: '📐 数学与 AI 核心推导微测（维度 / 贝叶斯 / 注意力缩放）',
        wide: true,
        bodyHtml: `<div id="deriv-lab-host"></div>`,
        footerHtml: `<button type="button" class="btn btn-ghost" data-modal-close>关闭</button>`,
        onMount(modalEl) {
          const host = modalEl.querySelector('#deriv-lab-host');
          const paint = () => {
            const tpl = templates[activeIdx];
            const problem = useVariant && tpl.variant ? tpl.variant : tpl;
            host.innerHTML = `
              <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
                ${templates
                  .map(
                    (t, i) =>
                      `<button type="button" class="chip-btn ${i === activeIdx ? 'active' : ''}" data-deriv-tpl="${i}">${escapeHtml(t.title || t.topic || `模板 ${i + 1}`)}</button>`
                  )
                  .join('')}
                ${tpl.variant ? `<button type="button" class="btn btn-subtle btn-xs" id="deriv-toggle-variant">${useVariant ? '切回原例题' : '🔁 切换变式题'}</button>` : ''}
              </div>
              <div class="grade-box rich-content" style="font-size:15.5px;margin-bottom:10px;">${renderRichContent(problem.question || problem.front, { clozeMode: 'back' })}</div>
              ${problem.firstErrorDiagnosis ? `<div class="fc-hint-box" style="margin-bottom:10px;">🎯 首个常见错误定位：${escapeHtml(problem.firstErrorDiagnosis)}</div>` : ''}
              ${
                revealed
                  ? `<div class="callout-key"><div class="callout-label" style="color:var(--success);">✅ 推导与正确结果</div><div class="rich-content">${renderRichContent(problem.correctKey || problem.back, { clozeMode: 'back' })}</div></div>`
                  : `<button type="button" class="btn btn-primary btn-sm" id="deriv-reveal">显示标准推导（用户自评确认）</button>`
              }
            `;
            renderMath(host);
            host.querySelectorAll('[data-deriv-tpl]').forEach((btn) => {
              btn.addEventListener('click', () => {
                activeIdx = Number(btn.dataset.derivTpl);
                useVariant = false;
                revealed = false;
                paint();
              });
            });
            host.querySelector('#deriv-toggle-variant')?.addEventListener('click', () => {
              useVariant = !useVariant;
              revealed = false;
              paint();
            });
            host.querySelector('#deriv-reveal')?.addEventListener('click', () => {
              revealed = true;
              paint();
            });
          };
          paint();
        },
      });
    } catch (err) {
      ctx.toast(`加载推导微测失败：${err.message}`, 'error');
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
    const courses = ctx.getCoursesArray();
    const highRiskCount = all.filter((m) => Number(m.mastery ?? 1) <= 2).length;
    const masteredCount = all.filter((m) => Number(m.mastery ?? 1) >= 4).length;
    const linkedCardCount = all.filter((m) => Boolean(m.cardId)).length;
    const pendingConfirmItems = all.filter((m) => needsCourseConfirm(m));
    const legacyUnmappedNames = Array.from(
      new Set(all.filter((m) => !m.courseId && (m.course || m.legacyCourseName)).map((m) => m.course || m.legacyCourseName))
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

        ${
          pendingConfirmItems.length > 0
            ? `<section class="status-banner status-banner-warn" id="mis-legacy-banner" role="status">
                <div>
                  <strong>⚠️ 有 ${pendingConfirmItems.length} 道旧错题的课程归属待确认</strong>
                  <div style="color:var(--text-secondary);margin-top:2px;">因旧记录无课程 ID 或存在同名/未匹配课程，已保留原始课程名称，避免错误归类。请下方逐条核对或先导出备份。</div>
                </div>
                <div class="status-banner-actions">
                  <button type="button" class="btn btn-secondary btn-xs" id="mis-filter-pending">${state.courseFilter === '__pending__' ? '显示全部课程' : `仅看待确认 (${pendingConfirmItems.length})`}</button>
                  <button type="button" class="btn btn-ghost btn-xs" id="mis-export-legacy">📤 导出旧错题备份</button>
                </div>
              </section>`
            : ''
        }

        <!-- Filter & Action Toolbar -->
        <section class="toolbar-bar">
          <div class="toolbar-group">
            <select id="mis-course-sel" class="input input-sm" style="width:auto;min-width:150px;" aria-label="按课程筛选错题">
              <option value="">全部课程</option>
              ${courses
                .map(
                  (c) =>
                    `<option value="${escapeHtml(c.id)}" ${c.id === state.courseFilter ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
                )
                .join('')}
              ${
                pendingConfirmItems.length > 0
                  ? `<option value="__pending__" ${state.courseFilter === '__pending__' ? 'selected' : ''}>⚠️ 待确认课程归属 (${pendingConfirmItems.length})</option>`
                  : ''
              }
              ${legacyUnmappedNames
                .map((name) => {
                  const val = `legacy:${name}`;
                  return `<option value="${escapeHtml(val)}" ${val === state.courseFilter ? 'selected' : ''}>未关联：${escapeHtml(name)}</option>`;
                })
                .join('')}
            </select>

            <button type="button" class="chip-btn warn ${state.onlyHighRisk ? 'active' : ''}" id="mis-chip-risk">
              🔥 仅看高危 (掌握度 ≤ 2)
            </button>

            <input type="search" id="mis-search" class="input input-sm" style="width:230px;" placeholder="搜索考点、题目或错因…" value="${escapeHtml(state.query)}" />
          </div>

          <div class="toolbar-group">
            <button type="button" class="btn btn-ghost btn-sm" id="mis-btn-cheat-sheet" title="按所选课程导出考前最后一页（默认不含个人作答与考场）">📄 考前最后一页</button>
            <button type="button" class="btn btn-secondary btn-sm" id="mis-btn-redo-highrisk" title="闭卷重做当前筛选出的高危错题，完成后返回原筛选">🎯 一键闭卷重做高危</button>
            <button type="button" class="btn btn-ghost btn-sm" id="mis-btn-deriv-lab">📐 推导微测</button>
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
                      const pendingConfirm = needsCourseConfirm(m);
                      const resolvedCourse = resolveCourseName(m);
                      const sourceMap = {
                        mock_exam: '模拟考回流',
                        flashcard: '闪卡转入',
                        manual: '手动录入',
                      };
                      const sourceText = sourceMap[m.source] || m.source || '';
                      const candidateIds = Array.isArray(m.courseCandidates)
                        ? m.courseCandidates.map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean)
                        : Array.isArray(m.candidateCourseIds)
                          ? m.candidateCourseIds
                          : [];
                      const reasonLabels = {
                        ambiguous_name: '存在同名课程，需人工指定',
                        unmapped_name: '未找到对应课程 ID',
                        cross_course_conflict: '课程名称与已有记录存在跨课冲突',
                      };
                      const confirmReason = reasonLabels[m.courseConfirmationReason] || m.courseMigrationReason || m.courseConfirmationReason || '';
                      const selectableCourses = candidateIds.length > 0
                        ? [...courses.filter((c) => candidateIds.includes(c.id)), ...courses.filter((c) => !candidateIds.includes(c.id))]
                        : courses;
                      return `
                        <article class="mistake-card ${isHighRisk ? 'high-risk' : ''}" data-mistake-id="${escapeHtml(m.id)}" data-course-id="${escapeHtml(m.courseId || '')}">
                          <div class="section-head">
                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                              <span class="badge badge-accent">${escapeHtml(resolvedCourse)}</span>
                              ${pendingConfirm ? `<span class="badge badge-warning">待确认课程</span>` : ''}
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

                          ${
                            pendingConfirm && selectableCourses.length > 0
                              ? `<div class="course-confirm-bar">
                                  <span>原课程字段：<strong>${escapeHtml(m.legacyCourseName || m.course || '未知')}</strong>${confirmReason ? `（${escapeHtml(confirmReason)}）` : ''}</span>
                                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                    <select class="input input-sm" style="width:auto;" data-confirm-course-sel="${escapeHtml(m.id)}" aria-label="选择归属课程">
                                      <option value="">选择课程…</option>
                                      ${selectableCourses
                                        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}${candidateIds.includes(c.id) ? '（候选）' : ''}</option>`)
                                        .join('')}
                                    </select>
                                    <button type="button" class="btn btn-primary btn-xs" data-confirm-course-btn="${escapeHtml(m.id)}">确认归属</button>
                                  </div>
                                </div>`
                              : ''
                          }

                          <div class="rich-content" style="font-size:15px;">${renderRichContent(m.question || '', { clozeMode: 'back' })}</div>

                          <div class="mistake-blocks">
                            <div class="callout-error">
                              <div class="callout-label" style="color:var(--danger);">❌ 我的错因${m.firstErrorLine ? ` · 首错：${escapeHtml(m.firstErrorLine)}` : ''}</div>
                              <div class="rich-content" style="font-size:13.5px;">${renderRichContent(m.whyWrong || m.myError || '（未填写错因）', { clozeMode: 'back' })}</div>
                            </div>
                            <div class="callout-key">
                              <div class="callout-label" style="color:var(--success);">✅ 正确依据与关键结论</div>
                              <div class="rich-content" style="font-size:13.5px;">${renderRichContent(m.correctBasis || m.correctKey || '（未填写解析）', { clozeMode: 'back' })}</div>
                            </div>
                          </div>

                          ${
                            Array.isArray(m.attempts) && m.attempts.length > 0
                              ? `<div style="font-size:12px;color:var(--text-secondary);display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                                  <span class="badge badge-subtle mono-num">历次尝试 ${m.attempts.length} 次</span>
                                  <span class="badge badge-success mono-num">独立通过 ${Number(m.independentPassCount ?? m.masterySummary?.independent ?? 0)}</span>
                                  <span class="badge badge-warning mono-num">提示后通过 ${Number(m.hintedPassCount ?? m.masterySummary?.hinted ?? 0)}</span>
                                  ${Number(m.independentPassCount ?? 0) === 0 ? `<span>（尚无独立闭卷通过记录，建议继续回访）</span>` : ''}
                                 </div>`
                              : ''
                          }

                          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding-top:6px;border-top:1px solid var(--border-subtle);">
                            <span style="font-size:12px;color:var(--text-muted);" class="mono-num">更新于 ${formatShortDate(m.updatedAt || m.createdAt)}${m.sourceRef ? ` · 📚 ${escapeHtml(m.sourceRef)}` : ''}</span>
                            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                              <button type="button" class="btn btn-subtle btn-xs" data-redo-single="${escapeHtml(m.id)}">🎯 闭卷重做</button>
                              <button type="button" class="btn btn-ghost btn-xs" data-redo-variant="${escapeHtml(m.id)}">🔁 变式再做</button>
                              ${
                                m.cardId
                                  ? `<button type="button" class="btn btn-subtle btn-xs" data-go-card="${escapeHtml(m.cardId)}">✓ 已关联闪卡</button>
                                     <button type="button" class="btn btn-ghost btn-xs" data-to-card="${escapeHtml(m.id)}" title="同步更新已关联闪卡，不重复建卡">🔄 更新关联卡</button>`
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

    container.querySelector('#mis-filter-pending')?.addEventListener('click', () => {
      state.courseFilter = state.courseFilter === '__pending__' ? '' : '__pending__';
      filterMistakes();
    });
    container.querySelector('#mis-export-legacy')?.addEventListener('click', () => {
      const stamp = new Date().toISOString().slice(0, 10);
      downloadJsonFile(`mistakes-legacy-backup-${stamp}.json`, pendingConfirmItems);
      ctx.toast('已导出待确认错题 JSON 备份', 'success');
    });

    container.querySelector('#mis-course-sel')?.addEventListener('change', (e) => {
      state.courseFilter = e.target.value;
      filterMistakes();
    });
    container.querySelector('#mis-chip-risk')?.addEventListener('click', () => {
      state.onlyHighRisk = !state.onlyHighRisk;
      filterMistakes();
    });

    let searchComposing = false;
    const misSearchEl = container.querySelector('#mis-search');
    misSearchEl?.addEventListener('compositionstart', () => { searchComposing = true; });
    misSearchEl?.addEventListener('compositionend', (e) => {
      searchComposing = false;
      state.query = e.target.value;
      window.clearTimeout(qTimer);
      qTimer = window.setTimeout(filterMistakes, 150);
    });
    misSearchEl?.addEventListener('input', (e) => {
      state.query = e.target.value;
      if (searchComposing || e.isComposing) return;
      window.clearTimeout(qTimer);
      qTimer = window.setTimeout(filterMistakes, 180);
    });

    container.querySelector('#mis-btn-cheat-sheet')?.addEventListener('click', () => {
      const targetCourseId =
        state.courseFilter && !state.courseFilter.startsWith('legacy:') && state.courseFilter !== '__pending__'
          ? state.courseFilter
          : ctx.getCoursesArray()[0]?.id || '';
      openCheatSheetModal(ctx, targetCourseId);
    });
    container.querySelector('#mis-btn-redo-highrisk')?.addEventListener('click', () => {
      const highRiskPool = state.filtered.filter((m) => Number(m.mastery ?? 1) <= 2);
      openRedoModal(highRiskPool.length > 0 ? highRiskPool : state.filtered.slice(0, 5));
    });
    container.querySelector('#mis-btn-deriv-lab')?.addEventListener('click', openDerivationMicroLabModal);
    container.querySelector('#mis-btn-add')?.addEventListener('click', () => openMistakeFormModal(null));
    container.querySelector('#mis-empty-add')?.addEventListener('click', () => openMistakeFormModal(null));

    container.querySelectorAll('[data-redo-single]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = state.allMistakes.find((m) => m.id === btn.dataset.redoSingle);
        if (target) openRedoModal([target], { variantMode: false });
      });
    });
    container.querySelectorAll('[data-redo-variant]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = state.allMistakes.find((m) => m.id === btn.dataset.redoVariant);
        if (target) openRedoModal([target], { variantMode: true });
      });
    });

    container.querySelectorAll('[data-confirm-course-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.confirmCourseBtn;
        const sel = container.querySelector(`[data-confirm-course-sel="${CSS.escape(id)}"]`);
        confirmLegacyCourse(id, sel?.value || '');
      });
    });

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
