import {
  escapeHtml,
  renderHeatmapSvg,
  renderForecastSvg,
  renderRetentionBarsHtml,
  formatExamCountdown,
} from '../render.js';

export async function mountDashboard(container, ctx) {
  await ctx.refreshBootstrap({ silent: true }).catch(() => {});

  const sum = ctx.getSummaryNormalized();
  const courses = ctx.getCoursesArray();
  const decks = ctx.getDecksArray();
  const heatmap = ctx.store.bootstrap?.heatmap || {};
  const heatDays = heatmap.days || heatmap.past168 || heatmap.history || heatmap.activity || [];
  const forecast = heatmap.forecast || heatmap.forecast14 || heatmap.next14Days || ctx.store.bootstrap?.forecast || [];
  const retentionDist = ctx.store.bootstrap?.retentionDist || [];
  const crunchOn = ctx.store.bootstrap?.settings?.examCrunchMode !== false;

  // Map per-course card stats if available from decks or summary
  const courseStats = new Map();
  for (const d of decks) {
    if (!d.courseId) continue;
    const prev = courseStats.get(d.courseId) || { due: 0, total: 0 };
    prev.due += Number(d.due ?? d.dueCount ?? 0);
    prev.total += Number(d.total ?? d.cardCount ?? 0);
    courseStats.set(d.courseId, prev);
  }

  // Sort courses: upcoming exam dates first, then unset
  const sortedCourses = [...courses].sort((a, b) => {
    const da = a.examDate ? new Date(a.examDate).getTime() : Number.POSITIVE_INFINITY;
    const db = b.examDate ? new Date(b.examDate).getTime() : Number.POSITIVE_INFINITY;
    return da - db;
  });

  container.innerHTML = `
    <div class="view-stack">
      <!-- Hero KPI Strip -->
      <section class="grid-6" aria-label="核心学习指标">
        <div class="kpi-card kpi-accent clickable" data-jump="flashcards-due" title="点击开始今日到期复习">
          <span class="kpi-label">今日待复习 <span>→</span></span>
          <span class="kpi-value mono-num">${sum.due}</span>
          <span class="kpi-sub">今日已刷 ${sum.todayReviews} 次</span>
        </div>
        <div class="kpi-card clickable" data-jump="flashcards-new" title="点击学习新卡">
          <span class="kpi-label">今日可学新卡</span>
          <span class="kpi-value mono-num">${sum.newCards}</span>
          <span class="kpi-sub">总计 ${sum.totalCards} 张闪卡</span>
        </div>
        <div class="kpi-card kpi-success">
          <span class="kpi-label">连续打卡</span>
          <span class="kpi-value mono-num">${sum.streak}<span style="font-size:14px;font-weight:600;margin-left:3px;">天</span></span>
          <span class="kpi-sub">历史最长 ${sum.longestStreak} 天</span>
        </div>
        <div class="kpi-card kpi-warning clickable" data-jump="flashcards-leeches" title="点击专项攻克顽固卡">
          <span class="kpi-label">顽固卡 (Leech)</span>
          <span class="kpi-value mono-num">${sum.leeches}</span>
          <span class="kpi-sub">反复遗忘需重点拆解</span>
        </div>
        <div class="kpi-card kpi-danger clickable" data-jump="mistakes-danger" title="点击查看高危错题">
          <span class="kpi-label">高危错题</span>
          <span class="kpi-value mono-num">${sum.highRiskMistakes}</span>
          <span class="kpi-sub">掌握度 ≤ 2（共 ${sum.totalMistakes} 题）</span>
        </div>
        <div class="kpi-card kpi-violet">
          <span class="kpi-label">今日专注</span>
          <span class="kpi-value mono-num">${sum.todayFocusMin}<span style="font-size:14px;font-weight:600;margin-left:3px;">分钟</span></span>
          <span class="kpi-sub">番茄钟自动记入热力图</span>
        </div>
      </section>

      <!-- Quick Launch Strip -->
      <section class="grid-4" aria-label="快速冲刺入口">
        <button type="button" class="launch-card" data-launch="fsrs">
          <span class="launch-icon">🚀</span>
          <div>
            <div class="launch-title">开始今日 FSRS 复习</div>
            <div class="launch-desc">按遗忘曲线科学调度 ${sum.due} 张到期卡</div>
          </div>
        </button>
        <button type="button" class="launch-card" data-launch="cram">
          <span class="launch-icon">🔥</span>
          <div>
            <div class="launch-title">考前高频/错题冲刺 (Cram)</div>
            <div class="launch-desc">不限间隔高强度强化刷题与费曼自检</div>
          </div>
        </button>
        <button type="button" class="launch-card" data-launch="exam">
          <span class="launch-icon">📝</span>
          <div>
            <div class="launch-title">发起 15 分钟模拟小测</div>
            <div class="launch-desc">限时作答、对照判分、错题一键回流</div>
          </div>
        </button>
        <button type="button" class="launch-card" data-launch="extract">
          <span class="launch-icon">📄</span>
          <div>
            <div class="launch-title">导入讲义自动提炼闪卡</div>
            <div class="launch-desc">解析 PDF/PPTX/DOCX/MD 自动抽公式造卡</div>
          </div>
        </button>
      </section>

      <!-- Exam Countdown Board -->
      <section class="panel">
        <div class="section-head" style="margin-bottom:14px;">
          <div>
            <h2 class="section-title">📅 考试倒计时看板</h2>
            <p class="section-sub">
              直接点击日期框设定考试时间；${crunchOn ? '已开启考前自适应封顶，临考自动收紧复习间隔。' : '可在右上角设置中开启考前自适应封顶模式。'}
            </p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="dash-manage-courses">管理课程与大纲 →</button>
        </div>

        ${
          sortedCourses.length === 0
            ? `<div class="empty-state" style="padding:26px;">
                <p class="empty-desc">暂无课程记录，前往「课程与资料库」添加你的期末考试科目吧。</p>
                <button type="button" class="btn btn-primary btn-sm" id="dash-empty-add-course">添加课程</button>
               </div>`
            : `<div class="grid-3">
                ${sortedCourses
                  .map((c) => {
                    const cd = formatExamCountdown(c.examDate);
                    const chapters = Array.isArray(c.chapters) ? c.chapters : [];
                    const doneCount = chapters.filter((ch) => ch.done).length;
                    const pct = chapters.length > 0 ? Math.round((doneCount / chapters.length) * 100) : 0;
                    const st =
                      c.totalCards !== undefined
                        ? { due: Number(c.dueCards ?? 0), newCards: Number(c.newCards ?? 0), total: Number(c.totalCards ?? 0) }
                        : { ...(courseStats.get(c.id) || { due: 0, total: 0 }), newCards: 0 };
                    const accent = c.color || 'var(--accent)';
                    return `
                      <article class="course-card" data-course-id="${escapeHtml(c.id)}">
                        <div class="course-stripe" style="background:${escapeHtml(accent)}"></div>
                        <div class="course-card-head">
                          <div>
                            <h3 class="course-name">${escapeHtml(c.name)}</h3>
                            <div class="course-code">${escapeHtml(c.code || c.id)} · 目标 ${Number(c.targetScore || 90)} 分</div>
                          </div>
                          <span class="badge badge-${cd.tone} mono-num">${escapeHtml(cd.text)}</span>
                        </div>

                        <div class="course-date-row">
                          <span>考试日期</span>
                          <input type="date" class="date-inline-input" data-exam-date-for="${escapeHtml(c.id)}" value="${escapeHtml(c.examDate ? String(c.examDate).slice(0, 10) : '')}" aria-label="${escapeHtml(c.name)} 考试日期" />
                        </div>

                        <div>
                          <div class="course-meta-row" style="margin-bottom:5px;">
                            <span>考纲章节进度</span>
                            <span class="mono-num">${doneCount} / ${chapters.length} (${pct}%)</span>
                          </div>
                          <div class="progress-track">
                            <div class="progress-fill" style="width:${pct}%;background:${escapeHtml(accent)}"></div>
                          </div>
                        </div>

                        <div class="course-meta-row" style="margin-top:auto;padding-top:4px;">
                          <span class="mono-num">到期 ${st.due} · 新卡 ${st.newCards} · 共 ${st.total} 卡</span>
                          <button type="button" class="btn btn-subtle btn-xs" data-study-course="${escapeHtml(c.id)}">去刷本课到期卡</button>
                        </div>
                      </article>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </section>

      <!-- Heatmap + 14-day Forecast & Retention -->
      <section class="grid-2-wide">
        <div class="panel">
          <div class="section-head" style="margin-bottom:10px;">
            <div>
              <h2 class="section-title">🟩 24 周复习与专注热力图</h2>
              <p class="section-sub">过去 168 天每日刷卡次数与番茄专注强度（悬停方格查看详情）</p>
            </div>
            <span class="badge badge-success mono-num">连续 ${sum.streak} 天</span>
          </div>
          <div class="chart-wrap">
            ${renderHeatmapSvg(heatDays)}
          </div>
          <div class="heatmap-legend">
            <span>累计打卡记录同步自本地 <code>study_state.json</code></span>
            <span class="legend-scale">
              <span>少</span>
              <span class="legend-swatch" style="background:var(--heat-0)"></span>
              <span class="legend-swatch" style="background:var(--heat-1)"></span>
              <span class="legend-swatch" style="background:var(--heat-2)"></span>
              <span class="legend-swatch" style="background:var(--heat-3)"></span>
              <span class="legend-swatch" style="background:var(--heat-4)"></span>
              <span>多</span>
            </span>
          </div>
        </div>

        <div class="panel" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <div class="section-head" style="margin-bottom:6px;">
              <div>
                <h2 class="section-title">📊 未来 14 天 FSRS 负荷预测</h2>
                <p class="section-sub">基于当前记忆稳定性推算每日预计到期复习量</p>
              </div>
            </div>
            ${renderForecastSvg(forecast)}
          </div>

          <div style="border-top:1px solid var(--border-subtle);padding-top:12px;">
            <h3 style="margin:0 0 4px;font-size:13.5px;font-weight:700;">🎯 记忆可提取性 / 掌握度分布</h3>
            ${renderRetentionBarsHtml(retentionDist)}
          </div>
        </div>
      </section>

      <!-- Decks Snapshot -->
      ${
        decks.length > 0
          ? `<section class="panel">
              <div class="section-head" style="margin-bottom:12px;">
                <div>
                  <h2 class="section-title">🃏 本地同步牌组</h2>
                  <p class="section-sub">自动与 <code>Study/flashcards/</code> 保持无损双向同步</p>
                </div>
                <button type="button" class="btn btn-ghost btn-sm" id="dash-go-decks">进入闪卡刷题 →</button>
              </div>
              <div class="grid-3">
                ${decks
                  .map((d) => {
                    const total = Number(d.total ?? d.cardCount ?? 0);
                    const due = Number(d.due ?? d.dueCount ?? 0);
                    const newC = Number(d.new ?? d.newCount ?? 0);
                    const avgR = d.avgRetrievability != null ? `${Math.round(Number(d.avgRetrievability) * 100)}%` : '—';
                    return `
                      <div class="file-item" style="flex-direction:column;align-items:stretch;gap:8px;">
                        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                          <strong style="font-size:14px;">${escapeHtml(d.deckName || d.id)}</strong>
                          <span class="badge ${due > 0 ? 'badge-accent' : 'badge-success'} mono-num">${due > 0 ? `到期 ${due}` : '今日已清'}</span>
                        </div>
                        <div style="font-size:12px;color:var(--text-secondary);display:flex;justify-content:space-between;">
                          <span class="mono-num">共 ${total} 张 · 新卡 ${newC}</span>
                          <span class="mono-num">平均提取率 ${avgR}</span>
                        </div>
                        <div style="display:flex;gap:8px;">
                          <button type="button" class="btn btn-primary btn-xs" style="flex:1;" data-open-deck="${escapeHtml(d.id)}" data-deck-mode="fsrs">FSRS 复习</button>
                          <button type="button" class="btn btn-ghost btn-xs" data-open-deck="${escapeHtml(d.id)}" data-deck-mode="cram">冲刺刷题</button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            </section>`
          : ''
      }
    </div>
  `;

  // Event bindings
  container.querySelector('[data-jump="flashcards-due"]')?.addEventListener('click', () =>
    ctx.navigate('flashcards', { mode: 'fsrs' })
  );
  container.querySelector('[data-jump="flashcards-new"]')?.addEventListener('click', () =>
    ctx.navigate('flashcards', { mode: 'fsrs' })
  );
  container.querySelector('[data-jump="flashcards-leeches"]')?.addEventListener('click', () =>
    ctx.navigate('flashcards', { mode: 'cram', onlyLeeches: '1' })
  );
  container.querySelector('[data-jump="mistakes-danger"]')?.addEventListener('click', () =>
    ctx.navigate('mistakes', { maxMastery: '2' })
  );

  container.querySelector('[data-launch="fsrs"]')?.addEventListener('click', () =>
    ctx.navigate('flashcards', { mode: 'fsrs' })
  );
  container.querySelector('[data-launch="cram"]')?.addEventListener('click', () =>
    ctx.navigate('flashcards', { mode: 'cram' })
  );
  container.querySelector('[data-launch="exam"]')?.addEventListener('click', () =>
    ctx.navigate('exam', { quick: '15' })
  );
  container.querySelector('[data-launch="extract"]')?.addEventListener('click', () =>
    ctx.navigate('library', { section: 'extract' })
  );

  container.querySelector('#dash-manage-courses')?.addEventListener('click', () =>
    ctx.navigate('library', { section: 'courses' })
  );
  container.querySelector('#dash-empty-add-course')?.addEventListener('click', () =>
    ctx.navigate('library', { section: 'courses' })
  );
  container.querySelector('#dash-go-decks')?.addEventListener('click', () =>
    ctx.navigate('flashcards')
  );

  container.querySelectorAll('[data-study-course]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.navigate('flashcards', { course: btn.dataset.studyCourse, mode: 'fsrs' });
    });
  });

  container.querySelectorAll('[data-open-deck]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.navigate('flashcards', { deck: btn.dataset.openDeck, mode: btn.dataset.deckMode || 'fsrs' });
    });
  });

  // Inline 1-click exam date update -> PATCH /api/courses/:id
  container.querySelectorAll('[data-exam-date-for]').forEach((input) => {
    input.addEventListener('change', async () => {
      const courseId = input.dataset.examDateFor;
      const examDate = input.value || null;
      try {
        await ctx.api(`/api/courses/${encodeURIComponent(courseId)}`, {
          method: 'PATCH',
          body: { examDate },
        });
        ctx.toast(examDate ? `已更新考试日期为 ${examDate}` : '已清除考试日期', 'success');
        await mountDashboard(container, ctx);
      } catch (err) {
        ctx.toast(`更新考试日期失败：${err.message}`, 'error');
      }
    });
  });
}
