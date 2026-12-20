import { escapeHtml as esc, renderRichContent, renderMath } from '../render.js';

export function openCheatSheetModal(ctx, courseId, courseName = '') {
  const courseObj = courseId ? ctx.getCourseById(courseId) : null;
  const label = courseObj?.name || courseName || courseId || '课程';
  if (!courseId) {
    ctx.toast('请先选择具体课程以生成考前最后一页', 'warning');
    return;
  }

  ctx.openModal({
    title: `📄 考前最后一页 · ${label}`,
    wide: true,
    bodyHtml: `<div id="cheat-sheet-host"><div class="loading-shell" style="min-height:180px;"><div class="spinner"></div><p>正在生成离线考前速查页…</p></div></div>`,
    footerHtml: `
      <button type="button" class="btn btn-secondary btn-sm" id="btn-cs-download" disabled>📥 下载离线 HTML（可打印）</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-cs-print" disabled>🖨️ 打印预览</button>
      <button type="button" class="btn btn-ghost" data-modal-close>关闭</button>
    `,
    async onMount(modalEl) {
      const host = modalEl.querySelector('#cheat-sheet-host');
      const btnDl = modalEl.querySelector('#btn-cs-download');
      const btnPrint = modalEl.querySelector('#btn-cs-print');
      try {
        const res = await ctx.api(`/api/courses/${encodeURIComponent(courseId)}/cheat-sheet`);
        if (!host.isConnected) return;
        const formulas = Array.isArray(res?.formulas) ? res.formulas : [];
        const weakChapters = Array.isArray(res?.weakChapters) ? res.weakChapters : [];
        const excluded = Array.isArray(res?.privacy?.excludedFields) && res.privacy.excludedFields.length > 0
          ? res.privacy.excludedFields.join('、')
          : '个人作答、错因自述、考场、真实姓名与本机私有路径';

        host.innerHTML = `
          <div class="status-banner status-banner-info" id="cheat-sheet-privacy-banner" style="margin-bottom:12px;">
            <div>
              <strong>🔒 隐私保护已默认开启</strong>
              <div style="color:var(--text-secondary);margin-top:2px;">本速查页默认不含：${esc(excluded)}。所有公式答案默认折叠，离线打印可读。</div>
            </div>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
            <span class="badge badge-accent mono-num">易错公式 / 高危考点 ${formulas.length} 条</span>
            <span class="badge badge-warning mono-num">考纲待补缺口 ${weakChapters.length} 章</span>
          </div>

          ${
            weakChapters.length > 0
              ? `<section class="grade-box" style="margin-bottom:12px;">
                  <div class="grade-box-label">📌 考纲未完成缺口</div>
                  <ul style="margin:0;padding-left:18px;font-size:13px;">
                    ${weakChapters
                      .map((ch) => `<li><strong>${esc(ch.title || ch)}</strong>${ch.weight ? ` <span class="badge badge-subtle">${esc(ch.weight)}</span>` : ''}</li>`)
                      .join('')}
                  </ul>
                 </section>`
              : ''
          }

          ${
            formulas.length === 0
              ? `<div class="empty-state" style="padding:22px;"><p class="empty-desc">本课程目前没有高危公式或薄弱考点记录。</p></div>`
              : `<div style="display:flex;flex-direction:column;gap:10px;">
                  ${formulas
                    .map(
                      (item, idx) => `
                      <article class="grade-box" style="display:flex;flex-direction:column;gap:6px;">
                        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;">
                          <strong>${idx + 1}. ${esc(item.topic || '核心公式')}</strong>
                          ${item.sourceRef ? `<span class="badge badge-subtle">📚 ${esc(item.sourceRef)}</span>` : ''}
                        </div>
                        <div class="rich-content" style="font-size:14.5px;">${renderRichContent(item.question || '', { clozeMode: 'exam' })}</div>
                        <details class="cs-answer-details">
                          <summary style="cursor:pointer;font-size:12.5px;color:var(--accent);font-weight:600;">展开参考结论 / 公式</summary>
                          <div class="rich-content" style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-subtle);font-size:14px;">${renderRichContent(item.answer || '', { clozeMode: 'back' })}</div>
                        </details>
                      </article>
                    `
                    )
                    .join('')}
                 </div>`
          }
        `;
        renderMath(host);
        btnDl.disabled = false;
        btnPrint.disabled = false;

        btnDl.addEventListener('click', async () => {
          try {
            await ctx.apiDownload(
              `/api/courses/${encodeURIComponent(courseId)}/cheat-sheet?format=html`,
              `考前最后一页-${label}.html`
            );
            ctx.toast('已导出 100% 离线可打印的考前最后一页 HTML', 'success');
          } catch (err) {
            ctx.toast(`导出失败：${err.message}`, 'error');
          }
        });

        btnPrint.addEventListener('click', async () => {
          try {
            const resp = await fetch(`/api/courses/${encodeURIComponent(courseId)}/cheat-sheet?format=html&print=1`);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const htmlText = await resp.text();
            const iframe = document.createElement('iframe');
            iframe.style.position = 'fixed';
            iframe.style.width = '0';
            iframe.style.height = '0';
            iframe.style.border = '0';
            iframe.srcdoc = htmlText;
            iframe.onload = () => {
              try {
                iframe.contentWindow?.focus();
                iframe.contentWindow?.print();
              } catch (_) {}
              window.setTimeout(() => iframe.remove(), 2000);
            };
            document.body.appendChild(iframe);
          } catch (err) {
            ctx.toast(`打印预览失败：${err.message}`, 'error');
          }
        });
      } catch (err) {
        host.innerHTML = `<div class="status-banner status-banner-danger">生成考前最后一页失败：${esc(err.message)}</div>`;
      }
    },
  });
}

export function requiredScore(target, regular, weight) {
  if (!Number.isFinite(weight) || weight <= 0) return null;
  // Round up to the next whole exam point, allowing for decimal coursework marks.
  return Math.max(0, Math.ceil((target * 100 - regular * (100 - weight)) / weight - 1e-9));
}

function scoreText(points, weight = 60, regular = 0, target = 90) {
  if (!Number.isFinite(weight) || weight <= 0) {
    return regular >= target ? '期末权重 0%，平时分已达标' : '期末权重 0%，无法靠卷面提分';
  }
  if (points > 100) return `卷面满分也无法达到（需 ${points} 分）`;
  return points === 0 ? '加权成绩已足够' : `卷面至少 ${points} 分`;
}

export function gradeButton(c) {
  const weight = c.finalWeight !== undefined && c.finalWeight !== null ? Number(c.finalWeight) : 60;
  const result =
    c.regularScore == null
      ? '测算卷面分'
      : scoreText(requiredScore(c.targetScore, c.regularScore, weight), weight, Number(c.regularScore), Number(c.targetScore || 90));
  const slot = [c.examTime, c.examRoom].filter(Boolean).join(' · ') || '时间与考场';
  return `<button type="button" class="btn btn-ghost btn-xs grade-link" data-grade="${esc(c.id)}">${esc(slot)} · ${result} →</button>`;
}

function openGrades(ctx, c, reload) {
  const initialWeight = c.finalWeight !== undefined && c.finalWeight !== null ? Number(c.finalWeight) : 60;
  ctx.openModal({
    title: `${c.name} · 考试安排与分数测算`,
    bodyHtml: `<form id="grade-form" class="grade-form">
      <div class="grid-2">
        <label class="field-label">开考时间
          <input class="input" name="examTime" type="time" value="${esc(c.examTime || '')}"></label>
        <label class="field-label">考场
          <input class="input" name="examRoom" maxlength="100" value="${esc(c.examRoom || '')}" placeholder="教学楼与教室"></label>
      </div>
      <label class="field-label">平时成绩（百分制）
        <input class="input" name="regular" type="number" min="0" max="100" step="0.01" placeholder="输入平时分" value="${esc(c.regularScore ?? '')}"></label>
      <label class="field-label">期末占总评（%，0 表示无期末卷面权重）
        <input class="input" name="weight" type="number" min="0" max="100" required value="${initialWeight}"></label>
      <label class="field-label">目标总评（分）
        <input class="input" name="goal" type="number" min="50" max="100" required step="0.01" value="${Number(c.targetScore || 90)}"></label>
      <output aria-live="polite"></output>
      <p class="section-sub">公式：总评 = 平时分 × (1 - 期末占比) + 卷面分 × 期末占比，所需卷面分采用向上取整（Math.ceil）。测算仅为参考，不构成保过承诺；留空平时成绩可清除测算。</p>
      <button type="submit" class="btn btn-primary">保存到本课程</button>
    </form>`,
    onMount(root, close) {
      const form = root.querySelector('form');
      const { regular, weight, goal } = form.elements;
      const update = () => {
        const w = Number(weight.value);
        const r = Number(regular.value);
        const g = Number(goal.value);
        if (regular.value === '' || !form.checkValidity()) {
          form.querySelector('output').textContent = '填入平时成绩与占比，即可查看目标分和及格线。';
          return;
        }
        if (w === 0) {
          form.querySelector('output').textContent =
            `期末占比为 0%（平时占比 100%），当前加权总评固定为 ${r} 分。\n` +
            `目标 ${g} 分 → ${r >= g ? '平时分已达标' : '不可达（卷面权重为 0%）'}`;
          return;
        }
        const score = (target) => scoreText(requiredScore(target, r, w), w, r, target);
        form.querySelector('output').textContent =
          `权重：平时 ${100 - w}% + 期末 ${w}%（向上取整）\n` +
          `总评 ${goal.value} 分 → ${score(g)}\n` +
          `总评 60 分 → ${score(60)}`;
      };
      form.addEventListener('input', update);
      update();
      form.onsubmit = async (e) => {
        e.preventDefault();
        const btn = form.querySelector('button');
        btn.disabled = true;
        try {
          await ctx.api(`/api/courses/${encodeURIComponent(c.id)}`, {
            method: 'PATCH',
            body: {
              examTime: form.elements.examTime.value,
              examRoom: form.elements.examRoom.value,
              regularScore: regular.value || null,
              finalWeight: +weight.value,
              targetScore: +goal.value,
            },
          });
          if (root.isConnected) close();
          await reload();
        } catch (err) {
          ctx.toast(err.message, 'error');
          btn.disabled = false;
        }
      };
    },
  });
}

function exportPlan(week) {
  const lines = [`期末周复习清单 · 每天 ${week.budget} 分钟 · 今天已专注 ${week.focused} 分钟`];
  for (const day of week.days) {
    lines.push('', `${day.date}    ${day.minutes} 分钟`);
    if (day.exams.length) lines.push(`考试  ${day.exams.join('、')}`);
    for (const conflict of day.conflicts || []) lines.push(`同一时间开考  ${conflict}`);
    for (const warn of day.warnings || []) lines.push(`提醒  ${warn}`);
    for (const task of day.tasks) {
      const countInfo = task.itemCount ? ` · 预计 ${task.itemCount} 项` : '';
      const remInfo = task.unscheduledRemainder > 0 ? `（余 ${task.unscheduledRemainder} 项留待后续）` : '';
      lines.push(`□  ${task.minutes} 分钟  ${task.name}  ${task.label}${countInfo}${remInfo}`);
    }
    if (day.shortfalls?.length) lines.push(`时间不足  ${day.shortfalls.join('、')}`);
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\uFEFF', lines.join('\r\n')], { type: 'text/plain;charset=utf-8' }));
  a.download = `期末周-${week.days[0].date}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function launchPlanTask(task, ctx, { withTimer = false } = {}) {
  if (!task) return;
  if (withTimer) {
    if (ctx.startStudyBlock(task) === false) return;
  }
  const course = task.courseId;
  const scope = task.scope || {};
  if (task.kind === 'mistakes') {
    ctx.navigate('mistakes', { courseId: course, maxMastery: '2' });
    return;
  }
  if (task.kind === 'exam') {
    ctx.navigate('exam', { course, quick: String(Math.min(45, Math.max(10, Number(task.minutes) || 15))) });
    return;
  }
  if (task.kind === 'materials') {
    ctx.navigate('library', { section: 'extract', course });
    return;
  }
  if (task.kind === 'new') {
    ctx.navigate('flashcards', { course, mode: 'fsrs', filter: 'new', limit: scope.limit || task.itemCount || '' });
    return;
  }
  if (task.kind === 'fsrs') {
    ctx.navigate('flashcards', { course, mode: 'fsrs', filter: 'due', limit: scope.limit || task.itemCount || '' });
    return;
  }
  if (task.kind === 'chapter') {
    ctx.navigate('library', { section: 'courses', course });
    return;
  }
  ctx.navigate('flashcards', { course, mode: scope.mode || 'fsrs', filter: scope.filter || '' });
}

export function bindFinals(container, ctx, reload, weekOverride = null, { pinnedCourseId = '', onPinCourse = null } = {}) {
  const week = weekOverride || ctx.store.bootstrap.finals;
  const root = container.querySelector('#finals-week');
  container.querySelectorAll('[data-grade]').forEach((b) => {
    b.onclick = () => openGrades(ctx, ctx.getCourseById(b.dataset.grade), reload);
  });
  if (!week || !root) return;
  root.hidden = false;
  const isTempBudget = Boolean(week.temporaryBudgetActive ?? week.isTemporaryBudget);
  const savedBudget = Number(week.savedBudget ?? week.budget ?? 120);
  const todayRemainingBudget = isTempBudget
    ? Number(week.todayBudget ?? week.budget ?? 15)
    : Math.max(0, Number(week.budget ?? savedBudget) - Number(week.focused ?? 0));

  root.innerHTML = `<div class="section-head">
    <div>
      <h2 class="section-title">📅 七天冲刺排期</h2>
      <p class="section-sub">
        今天已专注 ${week.focused} 分钟 · 还可安排 ${todayRemainingBudget} 分钟
        ${isTempBudget ? ` · <strong style="color:var(--accent);">仅本次临时 ${todayRemainingBudget} 分钟（默认每日 ${savedBudget} 分钟不变）</strong>` : ''}
      </p>
    </div>
    <form class="week-controls">
      <label>默认每天 <input class="input input-sm" id="week-budget" type="number" required min="15" max="600" value="${savedBudget}" aria-label="每日复习分钟数"> 分钟</label>
      <button class="btn btn-subtle btn-sm">保存默认并重排</button>
      <button type="button" class="btn btn-ghost btn-sm" id="week-export">导出清单</button>
    </form>
  </div>
  <div class="week-days" aria-label="选择计划日期">
    ${week.days
      .map(
        (d, i) => `<button type="button" data-day="${i}" aria-pressed="${i === 0}">
      <strong>${i ? d.date.slice(5).replace('-', '/') : '今天'}</strong>
      <span>${d.minutes} 分</span>${d.exams.length ? `<em>${d.exams.length} 考</em>` : ''}
    </button>`
      )
      .join('')}
  </div>
  <div id="week-tasks" aria-live="polite"></div>
  <p class="section-sub">按考期临近程度、最近错误、到期量与章节权重排定。预估耗时标有“预计”，仅预览不改学习记录，计时不自动标章节掌握。</p>`;

  root.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.submitter;
    if (btn) btn.disabled = true;
    try {
      await ctx.api('/api/settings', { method: 'PATCH', body: { dailyStudyMinutes: +root.querySelector('#week-budget').value } });
      await reload();
    } catch (err) {
      ctx.toast(err.message, 'error');
      if (btn) btn.disabled = false;
    }
  };
  root.querySelector('#week-export').onclick = () => exportPlan(week);

  const list = root.querySelector('#week-tasks');
  const buttons = root.querySelectorAll('[data-day]');
  const actions = { fsrs: '去复习', new: '学新卡', exam: '去小测', mistakes: '去订正', chapter: '去章节', materials: '导入讲义' };

  function show(index) {
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(i === index)));
    const day = week.days[index];
    const warnings = Array.isArray(day.warnings) ? day.warnings : [];
    const conflicts = Array.isArray(day.conflicts) ? day.conflicts : [];
    const shortfalls = Array.isArray(day.shortfalls) ? day.shortfalls : [];
    list.innerHTML = `
      ${day.exams.length ? `<div class="week-warning">当日考试 · ${esc(day.exams.join('、'))}</div>` : ''}
      ${conflicts.map((text) => `<div class="week-warning">⚠️ 同一时间开考 · ${esc(text)}</div>`).join('')}
      ${warnings.map((text) => `<div class="week-warning">ℹ️ ${esc(text)}</div>`).join('')}
      ${shortfalls.length ? `<div class="week-warning">⏳ 考前时间不足 · ${esc(shortfalls.join('、'))} 仍有任务未排完</div>` : ''}
      ${
        day.tasks.length
          ? day.tasks
              .map((task, i) => {
                const countBadge =
                  task.itemCount > 0
                    ? `<span class="badge badge-subtle mono-num">${task.isEstimated ? '预计 ' : ''}${task.itemCount} 项${task.unscheduledRemainder > 0 ? ` · 余 ${task.unscheduledRemainder}` : ''}</span>`
                    : '';
                const pinned = pinnedCourseId && pinnedCourseId === task.courseId;
                return `<div class="week-row">
                  <strong class="mono-num">${task.minutes} 分</strong>
                  <div>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <b>${esc(task.name)}</b>
                      <span class="week-left">${task.left == null ? '待定考试日期' : task.left ? `距考试 ${task.left} 天` : '今天考试'}</span>
                      ${countBadge}
                      ${pinned ? `<span class="badge badge-accent">已置顶</span>` : ''}
                    </div>
                    <div class="week-label">${esc(task.label)}${task.reason ? ` · ${esc(task.reason)}` : ''}</div>
                  </div>
                  ${
                    index
                      ? ''
                      : `<div class="week-actions">
                          <button type="button" class="btn btn-sm btn-subtle" data-focus="${i}">专注并开始</button>
                          <button type="button" class="btn btn-sm btn-ghost" data-task="${i}">${actions[task.kind] || '开始'}</button>
                          ${onPinCourse && task.courseId ? `<button type="button" class="btn btn-xs btn-ghost" data-pin-course="${esc(task.courseId)}" title="置顶/取消置顶该科目">${pinned ? '取消置顶' : '锁定此科'}</button>` : ''}
                        </div>`
                  }
                </div>`;
              })
              .join('')
          : `<p class="section-sub">${!index && !isTempBudget && week.focused >= savedBudget ? '今日专注目标已完成，可以休息或加练新卡。' : '没有待排任务，可在课程与资料库补充课程、考纲或闪卡。'}</p>`
      }`;

    const extra = [...list.querySelectorAll('.week-row')].slice(4);
    if (extra.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-ghost btn-xs week-more';
      let expanded = false;
      function toggle() {
        for (const row of extra) row.hidden = !expanded;
        more.setAttribute('aria-expanded', String(expanded));
        more.textContent = expanded ? '收起任务' : `展开其余 ${extra.length} 项 · ${day.minutes} 分钟共 ${day.tasks.length} 项`;
      }
      more.onclick = () => {
        expanded = !expanded;
        toggle();
      };
      list.append(more);
      toggle();
    }

    list.querySelectorAll('[data-focus]').forEach((b) => {
      b.onclick = () => {
        const task = day.tasks[+b.dataset.focus];
        launchPlanTask(task, ctx, { withTimer: true });
      };
    });
    list.querySelectorAll('[data-task]').forEach((b) => {
      b.onclick = () => {
        const task = day.tasks[+b.dataset.task];
        launchPlanTask(task, ctx, { withTimer: false });
      };
    });
    list.querySelectorAll('[data-pin-course]').forEach((b) => {
      b.onclick = () => {
        const cid = b.dataset.pinCourse;
        onPinCourse?.(pinnedCourseId === cid ? '' : cid);
      };
    });
  }

  buttons.forEach((b, i) => {
    b.onclick = () => show(i);
  });
  show(0);
}
