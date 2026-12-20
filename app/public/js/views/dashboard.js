import {
  escapeHtml,
  renderHeatmapSvg,
  renderForecastSvg,
  renderRetentionBarsHtml,
  formatExamCountdown,
  mountRichContent,
} from '../render.js';
import { bindFinals, gradeButton, launchPlanTask, openCheatSheetModal } from './finals.js';

function formatCountdownMMSS(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export async function mountDashboard(container, ctx) {
  const savedUi = ctx.getRouteUiState('dashboard');
  const dashState = {
    tempBudgetMin: savedUi.tempBudgetMin ?? null, // null -> use saved dailyStudyMinutes
    pinnedCourseId: savedUi.pinnedCourseId || '',
    deferredCourseIds: Array.isArray(savedUi.deferredCourseIds) ? [...savedUi.deferredCourseIds] : [],
    taskCursor: Number(savedUi.taskCursor || 0),
    kpiExpanded: Boolean(savedUi.kpiExpanded),
    advisorOpen: Boolean(savedUi.advisorOpen),
    advisorQuery: savedUi.advisorQuery || '只剩 20 分钟先救哪科？',
    advisorResult: null,
    advisorLoading: false,
    finalsPlan: null,
  };

  function persistDashUi() {
    ctx.saveRouteUiState('dashboard', {
      tempBudgetMin: dashState.tempBudgetMin,
      pinnedCourseId: dashState.pinnedCourseId,
      deferredCourseIds: dashState.deferredCourseIds,
      taskCursor: dashState.taskCursor,
      kpiExpanded: dashState.kpiExpanded,
      advisorOpen: dashState.advisorOpen,
      advisorQuery: dashState.advisorQuery,
    });
  }

  async function loadPlanPreview() {
    const qs = new URLSearchParams();
    if (dashState.tempBudgetMin != null) qs.set('todayBudgetMin', String(dashState.tempBudgetMin));
    if (dashState.pinnedCourseId) qs.set('pinnedCourseId', dashState.pinnedCourseId);
    if (dashState.deferredCourseIds.length > 0) qs.set('deferredCourseIds', dashState.deferredCourseIds.join(','));
    const qStr = qs.toString();
    try {
      const res = await ctx.api(`/api/finals/plan${qStr ? `?${qStr}` : ''}`);
      dashState.finalsPlan = res?.finals || ctx.store.bootstrap?.finals || null;
    } catch (_) {
      dashState.finalsPlan = ctx.store.bootstrap?.finals || null;
    }
  }

  async function openDemoPracticeModal() {
    try {
      const res = await ctx.api('/api/study/demo-sample');
      const samples = Array.isArray(res?.cards) ? res.cards : Array.isArray(res?.samples) ? res.samples : [];
      if (!samples.length) {
        ctx.toast('示例题库暂不可用', 'warning');
        return;
      }
      let idx = 0;
      let revealed = false;
      ctx.openModal({
        title: '🧪 隔离示例体验（不写入正式统计与错题本）',
        wide: true,
        bodyHtml: `<div id="demo-sample-stage"></div>`,
        footerHtml: `<button type="button" class="btn btn-ghost" data-modal-close>结束体验</button>`,
        onMount(modalEl) {
          const host = modalEl.querySelector('#demo-sample-stage');
          const paint = () => {
            const item = samples[idx];
            host.innerHTML = `
              <div class="status-banner status-banner-info" style="margin-bottom:12px;">
                <span>示例第 ${idx + 1} / ${samples.length} 题 · ${escapeHtml(item.course || '合成例题')}（本体验完全隔离，不修改真实 FSRS 进度或历史成绩）</span>
              </div>
              <div id="demo-q-front" class="fc-front" style="margin-bottom:12px;"></div>
              ${
                revealed
                  ? `<hr class="fc-divider" />
                     <div id="demo-q-back" class="fc-back" style="margin-top:10px;"></div>`
                  : ''
              }
              <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;">
                ${
                  !revealed
                    ? `<button type="button" class="btn btn-primary" id="demo-reveal">查看标准推导</button>`
                    : `<button type="button" class="btn btn-primary" id="demo-next">${idx + 1 < samples.length ? '下一道示例题 →' : '重新体验'}</button>`
                }
                <button type="button" class="btn btn-secondary" id="demo-import-own">导入我的讲义</button>
              </div>
            `;
            mountRichContent(host.querySelector('#demo-q-front'), item.front, { clozeMode: revealed ? 'back' : 'front' });
            if (revealed) mountRichContent(host.querySelector('#demo-q-back'), item.back, { clozeMode: 'back' });
            host.querySelector('#demo-reveal')?.addEventListener('click', () => {
              revealed = true;
              paint();
            });
            host.querySelector('#demo-next')?.addEventListener('click', () => {
              idx = (idx + 1) % samples.length;
              revealed = false;
              paint();
            });
            host.querySelector('#demo-import-own')?.addEventListener('click', () => {
              ctx.closeModal();
              ctx.navigate('library', { section: 'extract' });
            });
          };
          paint();
        },
      });
    } catch (err) {
      ctx.toast(`读取示例失败：${err.message}`, 'error');
    }
  }

  async function runAdvisorQuery() {
    const q = dashState.advisorQuery.trim() || '只剩 20 分钟先救哪科？';
    dashState.advisorLoading = true;
    render();
    try {
      const minutesAvailable = dashState.tempBudgetMin ?? Number(ctx.store.bootstrap?.settings?.dailyStudyMinutes || 20);
      const res = await ctx.api('/api/advisor/query', {
        method: 'POST',
        body: {
          query: q,
          question: q,
          availableMinutes: minutesAvailable,
          minutesAvailable,
          allowModel: false,
        },
      });
      dashState.advisorResult = res;
    } catch (err) {
      ctx.toast(`本地学习建议生成失败：${err.message}`, 'error');
    } finally {
      dashState.advisorLoading = false;
      render();
    }
  }

  async function refreshAll() {
    await ctx.refreshBootstrap({ silent: true }).catch(() => {});
    await loadPlanPreview();
    if (container.isConnected && ctx.store.route === 'dashboard') {
      render();
    }
  }

  function buildPrimaryAction(sum, week) {
    const activeDraft = sum.activeExamDraft;
    if (activeDraft) {
      const remSec = activeDraft.deadlineMs
        ? Math.max(0, Math.ceil((Number(activeDraft.deadlineMs) - Date.now()) / 1000))
        : Number(activeDraft.remainingSec || 0);
      const phaseLabel =
        activeDraft.phase === 'grading'
          ? '继续待判分模拟考 · 草稿已保存'
          : `继续第 ${Number(activeDraft.currentIndex || 0) + 1} 题 · 剩余 ${formatCountdownMMSS(remSec)} · 草稿已保存`;
      return {
        type: 'resume_exam',
        headline: activeDraft.title || '继续未完成模拟考',
        reason: phaseLabel,
        cta: '继续作答',
        minutes: Math.max(1, Math.ceil(remSec / 60)),
      };
    }

    const todayTasks = Array.isArray(week?.days?.[0]?.tasks) ? week.days[0].tasks : [];
    if (todayTasks.length > 0) {
      const idx = dashState.taskCursor % todayTasks.length;
      const task = todayTasks[idx];
      const countText = task.itemCount ? `预计 ${task.itemCount} 项` : '';
      const remText = task.unscheduledRemainder > 0 ? `，还欠 ${task.unscheduledRemainder} 项留待后续` : '';
      return {
        type: 'plan_task',
        task,
        headline: `先练「${task.name}」· ${task.label}`,
        reason: task.reason || `优先巩固 ${task.name}（${countText}${remText}）`,
        cta: `立即开始 (${task.minutes} 分钟)`,
        minutes: task.minutes,
        itemCount: task.itemCount,
        remainder: task.unscheduledRemainder || 0,
        totalChoices: todayTasks.length,
      };
    }

    if (sum.totalCards === 0 && sum.totalMistakes === 0) {
      return {
        type: 'empty_lib',
        headline: '本地牌组为空，2 步即可开始冲刺',
        reason: '可以先用隔离示例体验主动回忆与推导判分，或直接导入一份课程讲义自动生成闪卡。',
        cta: '用示例练一次',
        minutes: 5,
      };
    }

    if (sum.due === 0 && sum.newCards > 0) {
      return {
        type: 'learn_new',
        headline: `今日到期已清零，可学 ${sum.newCards} 张新卡`,
        reason: '到期复习已完成，适合趁热推进新考点、提前预习或休息。',
        cta: `学新卡 (${Math.min(10, sum.newCards)} 张)`,
        minutes: 15,
      };
    }

    return {
      type: 'all_clear',
      headline: '今日到期复习已全部完成',
      reason: '可以提前预习近期将到期卡片、做一场 15 分钟闭卷小测，或安心休息。',
      cta: '提前预习卡片',
      minutes: 15,
    };
  }

  function render() {
    const sum = ctx.getSummaryNormalized();
    const courses = ctx.getCoursesArray();
    const decks = ctx.getDecksArray();
    const week = dashState.finalsPlan || ctx.store.bootstrap?.finals || null;
    const heatmap = ctx.store.bootstrap?.heatmap || {};
    const heatDays = heatmap.days || heatmap.past168 || heatmap.history || heatmap.activity || [];
    const forecast = heatmap.forecast || heatmap.forecast14 || heatmap.next14Days || ctx.store.bootstrap?.forecast || [];
    const retentionDist = ctx.store.bootstrap?.retentionDist || [];
    const crunchOn = ctx.store.bootstrap?.settings?.examCrunchMode !== false;
    const syncConflicts = Array.isArray(ctx.store.bootstrap?.syncConflicts) ? ctx.store.bootstrap.syncConflicts : [];
    const savedDailyBudget = Number(ctx.store.bootstrap?.settings?.dailyStudyMinutes || week?.savedBudget || week?.budget || 120);
    const activeBudget = dashState.tempBudgetMin ?? savedDailyBudget;
    const primary = buildPrimaryAction(sum, week);

    const endClock = new Date(Date.now() + (primary.minutes || 15) * 60_000);
    const estEndStr = `${String(endClock.getHours()).padStart(2, '0')}:${String(endClock.getMinutes()).padStart(2, '0')}`;

    const courseStats = new Map();
    for (const d of decks) {
      if (!d.courseId) continue;
      const prev = courseStats.get(d.courseId) || { due: 0, total: 0 };
      prev.due += Number(d.due ?? d.dueCount ?? 0);
      prev.total += Number(d.total ?? d.cardCount ?? 0);
      courseStats.set(d.courseId, prev);
    }

    const sortedCourses = [...courses].sort((a, b) => {
      const da = a.examDate ? new Date(a.examDate).getTime() : Number.POSITIVE_INFINITY;
      const db = b.examDate ? new Date(b.examDate).getTime() : Number.POSITIVE_INFINITY;
      return da - db;
    });

    const presets = [15, 30, 60];

    container.innerHTML = `
      <div class="view-stack">
        ${
          syncConflicts.length > 0 || sum.pendingCourseConfirmations > 0
            ? `<section class="status-banner status-banner-warn" id="dash-p0-alerts">
                <div>
                  ${syncConflicts.length > 0 ? `<div>⚠️ 有 <strong>${syncConflicts.length}</strong> 张卡片同步冲突（已保留本地覆盖与 FSRS）。</div>` : ''}
                  ${sum.pendingCourseConfirmations > 0 ? `<div>⚠️ 有 <strong>${sum.pendingCourseConfirmations}</strong> 道旧错题等待确认课程归属。</div>` : ''}
                </div>
                <div class="status-banner-actions">
                  ${syncConflicts.length > 0 ? `<button type="button" class="btn btn-secondary btn-xs" id="dash-open-sync-conflicts">复核同步冲突</button>` : ''}
                  ${sum.pendingCourseConfirmations > 0 ? `<button type="button" class="btn btn-secondary btn-xs" id="dash-review-legacy-mistakes">去确认课程归属</button>` : ''}
                </div>
              </section>`
            : ''
        }

        <!-- S09 First-Fold Hero: Continue / Today Duration / Recommended Next Step + 1-Click Start -->
        <section class="hero-action-card" id="dash-hero-action" aria-label="立即开始今日学习">
          <div class="hero-budget-row">
            <span class="hero-budget-label">今天有多久（仅本次生效，不改默认 ${savedDailyBudget} 分）</span>
            <div class="hero-budget-pills" role="group" aria-label="选择本次可用时长">
              ${presets
                .map(
                  (m) =>
                    `<button type="button" class="chip-btn ${dashState.tempBudgetMin === m ? 'active' : ''}" data-temp-budget="${m}">${m} 分钟</button>`
                )
                .join('')}
              <button type="button" class="chip-btn ${dashState.tempBudgetMin == null ? 'active' : ''}" data-temp-budget="default">默认 ${savedDailyBudget}分</button>
              <button type="button" class="chip-btn ${dashState.tempBudgetMin != null && !presets.includes(dashState.tempBudgetMin) ? 'active' : ''}" id="btn-temp-budget-custom">自定义</button>
            </div>
          </div>

          <div class="hero-main-row">
            <div class="hero-copy">
              <div class="hero-kicker">
                <span class="badge badge-accent">${primary.type === 'resume_exam' ? '未完任务续做' : '现在最值得做的一件事'}</span>
                <span class="mono-num" style="font-size:12px;color:var(--text-secondary);">预计 ${estEndStr} 结束${primary.itemCount ? ` · 可做 ${primary.itemCount} 题` : ''}${primary.remainder ? ` · 余 ${primary.remainder}` : ''}</span>
              </div>
              <h1 class="hero-title">${escapeHtml(primary.headline)}</h1>
              <p class="hero-reason">${escapeHtml(primary.reason)}</p>
            </div>

            <div class="hero-cta-col">
              <button type="button" class="btn btn-primary btn-lg" id="dash-primary-cta">${escapeHtml(primary.cta)}</button>
              <div class="hero-sub-actions">
                ${
                  primary.type === 'resume_exam'
                    ? `<button type="button" class="btn btn-ghost btn-xs" id="dash-alt-15min">改做 15 分钟短练</button>`
                    : primary.type === 'plan_task'
                      ? `<button type="button" class="btn btn-ghost btn-xs" id="dash-swap-task">换一项</button>
                         <button type="button" class="btn btn-ghost btn-xs" id="dash-defer-course">暂缓这门</button>
                         <button type="button" class="btn btn-ghost btn-xs" id="dash-mastered-quiz">我已掌握，先测一题</button>`
                      : primary.type === 'empty_lib'
                        ? `<button type="button" class="btn btn-secondary btn-xs" id="dash-import-material">导入一份资料</button>`
                        : `<button type="button" class="btn btn-ghost btn-xs" id="dash-alt-15min">15 分钟模拟小测</button>`
                }
                ${
                  dashState.deferredCourseIds.length > 0
                    ? `<button type="button" class="btn btn-subtle btn-xs" id="dash-reset-deferred">恢复已暂缓 (${dashState.deferredCourseIds.length})</button>`
                    : ''
                }
              </div>
            </div>
          </div>

          <!-- S10 Exact-Filter Quick Entry Strip (Compact & Keyboard Accessible) -->
          <div class="kpi-compact-strip" role="region" aria-label="今日精准复习入口">
            <button type="button" class="kpi-pill kpi-pill-accent" data-jump="flashcards-due">
              <span>今日待复习</span><strong class="mono-num">${sum.due}</strong>
            </button>
            <button type="button" class="kpi-pill" data-jump="flashcards-new">
              <span>今日可学新卡</span><strong class="mono-num">${sum.newCards}</strong>
            </button>
            <button type="button" class="kpi-pill kpi-pill-danger" data-jump="mistakes-danger">
              <span>高危错题</span><strong class="mono-num">${sum.highRiskMistakes}</strong>
            </button>
            <button type="button" class="kpi-pill kpi-pill-warn" data-jump="flashcards-leeches">
              <span>顽固卡</span><strong class="mono-num">${sum.leeches}</strong>
            </button>
            <button type="button" class="kpi-pill" id="dash-toggle-kpis" aria-expanded="${dashState.kpiExpanded ? 'true' : 'false'}">
              <span>专注 ${sum.todayFocusMin}分 · 打卡 ${sum.streak}天</span>
              <span>${dashState.kpiExpanded ? '收起 ▲' : '详情 ▼'}</span>
            </button>
            <button type="button" class="kpi-pill" id="dash-toggle-advisor" aria-expanded="${dashState.advisorOpen ? 'true' : 'false'}">
              <span>🧭 20 分钟本地建议</span>
            </button>
          </div>
        </section>

        <!-- Expandable 6 KPI Detail Cards (Preserved for users who want full metrics) -->
        <section class="grid-6 ${dashState.kpiExpanded ? '' : 'hidden'}" id="dash-kpi-details" aria-label="核心学习指标">
          <button type="button" class="kpi-card kpi-accent clickable" data-jump="flashcards-due" title="点击开始今日到期复习">
            <span class="kpi-label">今日待复习 <span>→</span></span>
            <span class="kpi-value mono-num">${sum.due}</span>
            <span class="kpi-sub">今日已刷 ${sum.todayReviews} 次</span>
          </button>
          <button type="button" class="kpi-card clickable" data-jump="flashcards-new" title="点击学习新卡">
            <span class="kpi-label">今日可学新卡</span>
            <span class="kpi-value mono-num">${sum.newCards}</span>
            <span class="kpi-sub">总计 ${sum.totalCards} 张闪卡</span>
          </button>
          <div class="kpi-card kpi-success">
            <span class="kpi-label">连续打卡</span>
            <span class="kpi-value mono-num">${sum.streak}<span style="font-size:14px;font-weight:600;margin-left:3px;">天</span></span>
            <span class="kpi-sub">历史最长 ${sum.longestStreak} 天</span>
          </div>
          <button type="button" class="kpi-card kpi-warning clickable" data-jump="flashcards-leeches" title="点击专项攻克顽固卡">
            <span class="kpi-label">顽固卡 (Leech)</span>
            <span class="kpi-value mono-num">${sum.leeches}</span>
            <span class="kpi-sub">反复遗忘需重点拆解</span>
          </button>
          <button type="button" class="kpi-card kpi-danger clickable" data-jump="mistakes-danger" title="点击查看高危错题">
            <span class="kpi-label">高危错题</span>
            <span class="kpi-value mono-num">${sum.highRiskMistakes}</span>
            <span class="kpi-sub">掌握度 ≤ 2（共 ${sum.totalMistakes} 题）</span>
          </button>
          <div class="kpi-card kpi-violet">
            <span class="kpi-label">今日专注</span>
            <span class="kpi-value mono-num">${sum.todayFocusMin}<span style="font-size:14px;font-weight:600;margin-left:3px;">分钟</span></span>
            <span class="kpi-sub">番茄钟自动记入热力图</span>
          </div>
        </section>

        <!-- S18 Local 3-Layer Smart Advisor Panel (Zero Outbound, Preview-Only) -->
        ${
          dashState.advisorOpen
            ? `<section class="panel" id="dash-advisor-panel" style="display:flex;flex-direction:column;gap:12px;">
                <div class="section-head">
                  <div>
                    <h2 class="section-title">🧭 本地智能学习建议（纯离线 · 零外发）</h2>
                    <p class="section-sub">第一层基于本地计划与错题统计排序，第二层检索已授权本地讲义并标出依据，绝不自动改分或写入记录。</p>
                  </div>
                  <span class="badge badge-success">外部模型已关闭 · 0 网络外发</span>
                </div>
                <form id="advisor-form" style="display:flex;gap:8px;flex-wrap:wrap;">
                  <input type="text" id="advisor-query-input" class="input input-sm" style="flex:1;min-width:220px;" value="${escapeHtml(dashState.advisorQuery)}" placeholder="如：只剩 20 分钟先救哪科？/ 查一下注意力缩放原文" />
                  <button type="submit" class="btn btn-primary btn-sm" ${dashState.advisorLoading ? 'disabled' : ''}>${dashState.advisorLoading ? '分析中…' : '获取本地建议'}</button>
                </form>
                ${
                  dashState.advisorResult
                    ? `<div class="grade-box" id="advisor-result-box" style="display:flex;flex-direction:column;gap:8px;">
                        <div style="font-weight:600;">${escapeHtml(dashState.advisorResult.answer || dashState.advisorResult.layers?.plan?.recommendation || '已生成本地建议')}</div>
                        ${
                          Array.isArray(dashState.advisorResult.evidence) && dashState.advisorResult.evidence.length > 0
                            ? `<div style="font-size:12.5px;color:var(--text-secondary);">依据：${escapeHtml(dashState.advisorResult.evidence.join('；'))}</div>`
                            : ''
                        }
                        ${
                          dashState.advisorResult.missingEvidence
                            ? `<div class="badge badge-warning" style="align-self:flex-start;">${escapeHtml(dashState.advisorResult.layers?.localSearch?.missingNotice || '本地资料中找不到依据，请先导入相关讲义')}</div>`
                            : ''
                        }
                        ${
                          Array.isArray(dashState.advisorResult.citations) && dashState.advisorResult.citations.length > 0
                            ? `<div style="display:flex;flex-direction:column;gap:6px;">
                                <div style="font-size:12px;font-weight:600;color:var(--text-secondary);">本地资料检索原文：</div>
                                ${dashState.advisorResult.citations
                                  .slice(0, 3)
                                  .map(
                                    (c) => `<div class="file-item" style="flex-direction:column;align-items:flex-start;gap:4px;">
                                      <span class="badge badge-subtle">${escapeHtml(c.sourceRef || c.relPath || '本地资料')}</span>
                                      <div style="font-size:12.5px;">${escapeHtml(c.snippet || '')}</div>
                                    </div>`
                                  )
                                  .join('')}
                               </div>`
                            : ''
                        }
                        ${
                          Array.isArray(dashState.advisorResult.conflicts) && dashState.advisorResult.conflicts.length > 0
                            ? `<div class="week-warning">⚠️ 检测到资料口径差异：${escapeHtml(dashState.advisorResult.conflicts.join('；'))}</div>`
                            : ''
                        }
                        ${
                          dashState.advisorResult.promptInjectionNeutralized
                            ? `<div style="font-size:11.5px;color:var(--text-muted);">🛡️ 已忽略讲义中的疑似指令文本，仅作为学习内容引用。</div>`
                            : ''
                        }
                      </div>`
                    : ''
                }
              </section>`
            : ''
        }

        <!-- Desktop 2-Column Primary Layout: Left = Today's Plan; Right = Upcoming Exams & Progress -->
        <div class="dash-main-grid">
          <div class="dash-left-col">
            <section class="panel" id="finals-week" hidden></section>

            <!-- Quick Launch Strip -->
            <section class="grid-2" aria-label="快速冲刺入口">
              <button type="button" class="launch-card" data-launch="fsrs">
                <span class="launch-icon">🚀</span>
                <div>
                  <div class="launch-title">FSRS 到期复习</div>
                  <div class="launch-desc">精准复习 ${sum.due} 张到期卡</div>
                </div>
              </button>
              <button type="button" class="launch-card" data-launch="cram">
                <span class="launch-icon">🔥</span>
                <div>
                  <div class="launch-title">考前冲刺 (Cram)</div>
                  <div class="launch-desc">默认不改长期排期，支持冻序刷题</div>
                </div>
              </button>
              <button type="button" class="launch-card" data-launch="exam">
                <span class="launch-icon">📝</span>
                <div>
                  <div class="launch-title">15 分钟闭卷小测</div>
                  <div class="launch-desc">自动保存草稿、自评与错题回流</div>
                </div>
              </button>
              <button type="button" class="launch-card" data-launch="extract">
                <span class="launch-icon">📄</span>
                <div>
                  <div class="launch-title">导入讲义提炼闪卡</div>
                  <div class="launch-desc">分步审核来源页码与公式候选</div>
                </div>
              </button>
            </section>
          </div>

          <div class="dash-right-col">
            <!-- Exam Countdown Board -->
            <section class="panel">
              <div class="section-head" style="margin-bottom:14px;">
                <div>
                  <h2 class="section-title">📅 近期考试与进度</h2>
                  <p class="section-sub">
                    ${crunchOn ? '已开启考前自适应封顶，临考自动收紧复习间隔。' : '可在右上角设置中开启考前自适应封顶模式。'}
                  </p>
                </div>
                <button type="button" class="btn btn-ghost btn-sm" id="dash-manage-courses">管理课程 →</button>
              </div>

              ${
                sortedCourses.length === 0
                  ? `<div class="empty-state" style="padding:22px;">
                      <p class="empty-desc">暂未录入课程考期，可先直接刷卡，或逐门补充课程。</p>
                      <button type="button" class="btn btn-primary btn-sm" id="dash-empty-add-course">添加一门课程</button>
                     </div>`
                  : `<div style="display:flex;flex-direction:column;gap:12px;">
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

                              ${gradeButton(c)}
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

                              <div class="course-meta-row" style="margin-top:auto;padding-top:4px;gap:6px;flex-wrap:wrap;">
                                <span class="mono-num">到期 ${st.due} · 新卡 ${st.newCards} · 共 ${st.total} 卡</span>
                                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                                  <button type="button" class="btn btn-ghost btn-xs" data-cheat-sheet="${escapeHtml(c.id)}" title="导出离线可打印考前最后一页（默认不含个人作答与考场）">📄 考前最后一页</button>
                                  <button type="button" class="btn btn-subtle btn-xs" data-study-course="${escapeHtml(c.id)}">仅练本课到期</button>
                                </div>
                              </div>
                            </article>
                          `;
                        })
                        .join('')}
                    </div>`
              }
            </section>
          </div>
        </div>

        <!-- Secondary Trends: Heatmap + 14-day Forecast & Retention -->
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

    bindFinals(container, ctx, refreshAll, week, {
      pinnedCourseId: dashState.pinnedCourseId,
      onPinCourse: async (cid) => {
        dashState.pinnedCourseId = cid;
        dashState.taskCursor = 0;
        persistDashUi();
        await loadPlanPreview();
        render();
      },
    });

    // Temp session duration selector (NEVER mutates settings.dailyStudyMinutes!)
    container.querySelectorAll('[data-temp-budget]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const val = btn.dataset.tempBudget;
        dashState.tempBudgetMin = val === 'default' ? null : Number(val);
        dashState.taskCursor = 0;
        persistDashUi();
        await loadPlanPreview();
        render();
      });
    });

    container.querySelector('#btn-temp-budget-custom')?.addEventListener('click', () => {
      ctx.openModal({
        title: '⏱ 设置本次可用学习时长（仅本次）',
        bodyHtml: `
          <label class="field-label">
            <span>本次计划投入分钟数（5–300，不会修改每日默认设置）</span>
            <input type="number" id="custom-temp-min" class="input" min="5" max="300" value="${activeBudget}" />
          </label>
        `,
        footerHtml: `
          <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
          <button type="button" class="btn btn-primary" id="btn-apply-temp-min">应用到本次</button>
        `,
        onMount(modalEl, close) {
          modalEl.querySelector('#btn-apply-temp-min')?.addEventListener('click', async () => {
            const v = Math.max(5, Math.min(300, Math.round(Number(modalEl.querySelector('#custom-temp-min').value) || 20)));
            dashState.tempBudgetMin = v;
            dashState.taskCursor = 0;
            persistDashUi();
            close();
            await loadPlanPreview();
            render();
          });
        },
      });
    });

    // Hero primary CTA & alternatives
    container.querySelector('#dash-primary-cta')?.addEventListener('click', () => {
      if (primary.type === 'resume_exam') {
        ctx.navigate('exam');
      } else if (primary.type === 'plan_task') {
        launchPlanTask(primary.task, ctx, { withTimer: true });
      } else if (primary.type === 'empty_lib') {
        openDemoPracticeModal();
      } else if (primary.type === 'learn_new') {
        ctx.navigate('flashcards', { mode: 'fsrs', filter: 'new' });
      } else {
        ctx.navigate('flashcards', { mode: 'fsrs', filter: 'ahead' });
      }
    });

    container.querySelector('#dash-alt-15min')?.addEventListener('click', () =>
      ctx.navigate('exam', { quick: '15' })
    );
    container.querySelector('#dash-import-material')?.addEventListener('click', () =>
      ctx.navigate('library', { section: 'extract' })
    );
    container.querySelector('#dash-swap-task')?.addEventListener('click', () => {
      dashState.taskCursor += 1;
      persistDashUi();
      render();
    });
    container.querySelector('#dash-defer-course')?.addEventListener('click', async () => {
      const cid = primary.task?.courseId;
      if (!cid) return;
      if (!dashState.deferredCourseIds.includes(cid)) {
        dashState.deferredCourseIds.push(cid);
      }
      dashState.taskCursor = 0;
      persistDashUi();
      await loadPlanPreview();
      render();
    });
    container.querySelector('#dash-reset-deferred')?.addEventListener('click', async () => {
      dashState.deferredCourseIds = [];
      dashState.taskCursor = 0;
      persistDashUi();
      await loadPlanPreview();
      render();
    });
    container.querySelector('#dash-mastered-quiz')?.addEventListener('click', () => {
      const cid = primary.task?.courseId || '';
      ctx.navigate('exam', { course: cid, quick: '10' });
    });

    container.querySelector('#dash-toggle-kpis')?.addEventListener('click', () => {
      dashState.kpiExpanded = !dashState.kpiExpanded;
      persistDashUi();
      render();
    });

    container.querySelector('#dash-toggle-advisor')?.addEventListener('click', () => {
      dashState.advisorOpen = !dashState.advisorOpen;
      persistDashUi();
      render();
      if (dashState.advisorOpen && !dashState.advisorResult) {
        runAdvisorQuery();
      }
    });

    container.querySelector('#advisor-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      dashState.advisorQuery = container.querySelector('#advisor-query-input')?.value || '';
      persistDashUi();
      runAdvisorQuery();
    });

    // P0 alert buttons
    container.querySelector('#dash-open-sync-conflicts')?.addEventListener('click', () => {
      ctx.openSyncConflictsModal?.(syncConflicts);
    });
    container.querySelector('#dash-review-legacy-mistakes')?.addEventListener('click', () =>
      ctx.navigate('mistakes', { pendingConfirm: '1' })
    );

    // S10 Exact filter jumps (both compact strip and expanded KPI cards)
    container.querySelectorAll('[data-jump="flashcards-due"]').forEach((el) =>
      el.addEventListener('click', () => ctx.navigate('flashcards', { mode: 'fsrs', filter: 'due' }))
    );
    container.querySelectorAll('[data-jump="flashcards-new"]').forEach((el) =>
      el.addEventListener('click', () => ctx.navigate('flashcards', { mode: 'fsrs', filter: 'new' }))
    );
    container.querySelectorAll('[data-jump="flashcards-leeches"]').forEach((el) =>
      el.addEventListener('click', () => ctx.navigate('flashcards', { mode: 'cram', onlyLeeches: '1' }))
    );
    container.querySelectorAll('[data-jump="mistakes-danger"]').forEach((el) =>
      el.addEventListener('click', () => ctx.navigate('mistakes', { maxMastery: '2' }))
    );

    container.querySelector('[data-launch="fsrs"]')?.addEventListener('click', () =>
      ctx.navigate('flashcards', { mode: 'fsrs', filter: 'due' })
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

    container.querySelectorAll('[data-cheat-sheet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openCheatSheetModal(ctx, btn.dataset.cheatSheet);
      });
    });

    container.querySelectorAll('[data-study-course]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ctx.navigate('flashcards', { course: btn.dataset.studyCourse, mode: 'fsrs', filter: 'due' });
      });
    });

    container.querySelectorAll('[data-open-deck]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ctx.navigate('flashcards', { deck: btn.dataset.openDeck, mode: btn.dataset.deckMode || 'fsrs' });
      });
    });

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
          await refreshAll();
        } catch (err) {
          ctx.toast(`更新考试日期失败：${err.message}`, 'error');
        }
      });
    });
  }

  await refreshAll();
}
