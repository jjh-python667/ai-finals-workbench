import {
  escapeHtml,
  rememberSearch,
  mountRichContent,
  renderRichContent,
  renderMath,
  formatIntervalLabel,
  formatNextDueDate,
  formatCardState,
  formatCardType,
  formatShortDate,
  truncatePlain,
} from '../render.js';

function getPreviewForRating(preview, rating) {
  if (!preview) return null;
  const keyMap = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' };
  return preview[rating] || preview[String(rating)] || preview[keyMap[rating]] || null;
}

function normalizeQueueResponse(res) {
  if (Array.isArray(res)) return res;
  return res?.queue || res?.cards || res?.items || [];
}

function normalizeDecksResponse(res, fallback) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.decks)) return res.decks;
  if (res?.decks && typeof res.decks === 'object') {
    return Object.entries(res.decks).map(([id, d]) => ({ id, ...d }));
  }
  return fallback;
}

function normalizeCardsResponse(res) {
  if (Array.isArray(res)) return res;
  return res?.cards || res?.items || [];
}

function formatUndoPreviewText(undoTarget) {
  if (!undoTarget) return '';
  const front = truncatePlain(undoTarget.cardFront || undoTarget.cardId || '上一张卡片', 26);
  const srcParts = [];
  if (undoTarget.deckName) srcParts.push(undoTarget.deckName);
  if (undoTarget.mode === 'cram') {
    srcParts.push(undoTarget.affectedFsrs ? '冲刺(写回)' : '冲刺');
  } else if (undoTarget.source) {
    srcParts.push(undoTarget.source);
  } else {
    srcParts.push('FSRS 复习');
  }
  if (undoTarget.round) srcParts.push(`第 ${undoTarget.round} 轮`);
  return `撤销：${front} · ${srcParts.join(' · ')}`;
}

function readCramPrefs() {
  try {
    const raw = sessionStorage.getItem('ai_study_cram_prefs_v1');
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return null;
}

function saveCramPrefs(prefs) {
  try {
    sessionStorage.setItem('ai_study_cram_prefs_v1', JSON.stringify(prefs));
  } catch (_) {}
}

export async function mountFlashcards(container, ctx) {
  const params = ctx.store.routeParams || {};
  const savedCram = readCramPrefs();
  const initialReschedule = params.reschedule === '1' || params.reschedule === 'true'
    ? true
    : params.reschedule === '0' || params.reschedule === 'false'
      ? false
      : Boolean(savedCram?.affectFsrsInCram);

  const savedUi = ctx.getRouteUiState('flashcards');
  const hasExplicitFilter = Boolean(params.filter || params.deck || params.course || params.tag || params.card || params.onlyLeeches || params.onlyMistakes);
  const validQueueFilters = new Set(['all', 'due', 'new', 'high_risk', 'ahead']);
  const initialQueueFilter = validQueueFilters.has(params.filter)
    ? params.filter
    : !hasExplicitFilter && validQueueFilters.has(savedUi.queueFilter)
      ? savedUi.queueFilter
      : 'all';

  const state = {
    decks: ctx.getDecksArray(),
    mode: params.mode === 'cram' ? 'cram' : 'fsrs',
    queueFilter: initialQueueFilter,
    queueLimit: params.limit ? Math.max(1, Math.min(200, Number(params.limit) || 60)) : null,
    emptyReason: null,
    emptyMessage: '',
    emptyAlternatives: [],
    affectFsrsInCram: initialReschedule,
    cramSessionId: params.cramSessionId || (params.mode === 'cram' && !params.card ? savedCram?.cramSessionId || null : null),
    cramSession: null,
    cramCursor: 0,
    nextCursor: null,
    singleCard: params.card || '',
    deckId: params.deck || (!hasExplicitFilter ? savedUi.deckId || '' : ''),
    courseId: params.course || (!hasExplicitFilter ? savedUi.courseId || '' : ''),
    tag: params.tag || (!hasExplicitFilter ? savedUi.tag || '' : ''),
    onlyLeeches: params.onlyLeeches === '1' || params.onlyLeeches === 'true',
    onlyMistakes: params.onlyMistakes === '1' || params.onlyMistakes === 'true',
    queue: [],
    currentIndex: 0,
    revealed: false,
    showHint: false,
    showFeynman: false,
    feynmanText: '',
    firstStepPrompt: '',
    revealedSteps: 1,
    cardShownAt: Date.now(),
    submitting: false,
    undoToken: ctx.store.bootstrap?.summary?.undoTarget?.undoToken || ctx.store.bootstrap?.summary?.undoToken || null,
    undoTarget: ctx.store.bootstrap?.summary?.undoTarget || ctx.store.bootstrap?.summary?.undoPreview || null,
    undoBuryToken: null,
    undoRejectedMsg: '',
    sessionRatings: [],
    browserLimit: 80,
    sessionStats: { reviewed: 0, passed: 0, totalMs: 0 },
    browserOpen: false,
    browserFilter: 'all',
    browserQuery: '',
    browserCards: [],
    allTags: [],
    loadingQueue: true,
  };

  function persistRouteFilters() {
    ctx.saveRouteUiState('flashcards', {
      queueFilter: state.queueFilter,
      deckId: state.deckId,
      courseId: state.courseId,
      tag: state.tag,
    });
  }

  function persistCramSettings() {
    saveCramPrefs({
      affectFsrsInCram: state.affectFsrsInCram,
      cramSessionId: state.cramSessionId,
      deckId: state.deckId,
      courseId: state.courseId,
      tag: state.tag,
      onlyLeeches: state.onlyLeeches,
      onlyMistakes: state.onlyMistakes,
    });
  }

  function applyUndoInfo(res) {
    if (!res) return;
    const target = res.undoTarget ?? res.undoPreview ?? res.latestUndo ?? undefined;
    if (target !== undefined) {
      state.undoTarget = target || null;
      state.undoToken = target?.undoToken || res.undoToken || null;
    } else if ('undoToken' in res) {
      state.undoToken = res.undoToken || null;
      if (!state.undoToken) state.undoTarget = null;
    }
  }

  async function refreshDecks() {
    try {
      const res = await ctx.api('/api/decks');
      state.decks = normalizeDecksResponse(res, ctx.getDecksArray());
    } catch (_) {
      state.decks = ctx.getDecksArray();
    }
  }

  let queueRequest = 0;
  let browserRequest = 0;
  let searchTimer;
  async function loadQueue(silent = false, cursorOrOffset = null, { resetSession = false } = {}) {
    const request = ++queueRequest;
    state.loadingQueue = true;
    state.undoRejectedMsg = '';
    if (!silent) render();
    try {
      const qs = new URLSearchParams();
      qs.set('mode', state.mode);
      if (state.mode === 'fsrs' && state.queueFilter && state.queueFilter !== 'all') {
        qs.set('filter', state.queueFilter);
      }
      if (state.deckId) qs.set('deckId', state.deckId);
      if (state.courseId) qs.set('courseId', state.courseId);
      if (state.tag) qs.set('tag', state.tag);
      if (state.onlyLeeches) qs.set('onlyLeeches', '1');
      if (state.onlyMistakes) qs.set('onlyMistakes', '1');
      qs.set('limit', String(state.queueLimit || (state.mode === 'cram' ? 200 : 60)));
      persistRouteFilters();
      if (state.mode === 'cram') {
        qs.set('reschedule', state.affectFsrsInCram ? '1' : '0');
        if (resetSession) {
          qs.set('resetSession', '1');
          state.cramSessionId = null;
        } else if (state.cramSessionId) {
          qs.set('cramSessionId', state.cramSessionId);
        }
        if (cursorOrOffset != null) {
          qs.set('cursor', String(cursorOrOffset));
          qs.set('offset', String(cursorOrOffset));
        }
        if (state.singleCard) qs.set('cardId', state.singleCard);
      } else if (cursorOrOffset) {
        qs.set('offset', String(cursorOrOffset));
      }

      const res = await ctx.api(`/api/study/queue?${qs.toString()}`);
      if (request !== queueRequest) return;
      state.queue = normalizeQueueResponse(res);
      state.emptyReason = res.emptyReason || null;
      state.emptyMessage = res.emptyMessage || '';
      state.emptyAlternatives = Array.isArray(res.alternatives) ? res.alternatives : [];
      state.nextOffset = res.nextOffset ?? null;
      state.nextCursor = res.nextCursor ?? res.nextOffset ?? null;
      state.cramCursor = res.cursor ?? 0;
      if (state.mode === 'cram') {
        state.cramSessionId = res.cramSessionId || res.cramSession?.id || state.cramSessionId;
        state.cramSession = res.cramSession || null;
        if (res.cramSession && typeof res.cramSession.reschedule === 'boolean') {
          state.affectFsrsInCram = res.cramSession.reschedule;
        }
        persistCramSettings();
      } else {
        state.cramSession = null;
      }
      applyUndoInfo(res);
      state.currentIndex = 0;
      resetCardViewState();

      // Collect tags from queue for quick filtering
      const tagSet = new Set(state.allTags);
      for (const c of state.queue) {
        if (Array.isArray(c.tags)) c.tags.forEach((t) => tagSet.add(t));
      }
      state.allTags = Array.from(tagSet).sort();
    } catch (err) {
      if (request !== queueRequest) return;
      ctx.toast(`加载复习队列失败：${err.message}`, 'error');
      state.queue = [];
    } finally {
      if (request === queueRequest) {
        state.loadingQueue = false;
        if (silent) renderStageOnly(); else render();
      }
    }
  }

  async function loadBrowserCards() {
    if (!state.browserOpen) return;
    const request = ++browserRequest;
    try {
      const qs = new URLSearchParams();
      if (state.deckId) qs.set('deckId', state.deckId);
      if (state.courseId) qs.set('courseId', state.courseId);
      if (state.tag) qs.set('tag', state.tag);
      if (state.browserFilter) qs.set('filter', state.browserFilter);
      if (state.browserQuery.trim()) qs.set('q', state.browserQuery.trim());
      const res = await ctx.api(`/api/cards?${qs.toString()}`);
      if (request !== browserRequest) return;
      state.browserLimit = 80;
      state.browserCards = normalizeCardsResponse(res);
      const tagSet = new Set(state.allTags);
      for (const c of state.browserCards) {
        if (Array.isArray(c.tags)) c.tags.forEach((t) => tagSet.add(t));
      }
      state.allTags = Array.from(tagSet).sort();
      renderBrowserPanel();
    } catch (err) {
      ctx.toast(`读取卡片列表失败：${err.message}`, 'error');
    }
  }

  function resetCardViewState() {
    state.revealed = false;
    state.showHint = false;
    state.feynmanText = '';
    state.firstStepPrompt = '';
    state.revealedSteps = 0;
    state.cardShownAt = Date.now();
  }

  function currentCard() {
    return state.queue[state.currentIndex] || null;
  }

  function revealAnswer() {
    const card = currentCard();
    if (!card || state.revealed) return;
    state.revealed = true;
    state.revealedSteps = Array.isArray(card.steps) && card.steps.length > 0 ? 1 : 0;
    renderStageOnly();
  }

  async function burySiblings(card) {
    if (!card || state.submitting) return;
    try {
      const res = await ctx.api('/api/study/bury-siblings', {
        method: 'POST',
        body: { cardId: card.id },
      });
      const buriedCount = Number(res?.buriedCount ?? res?.buriedIds?.length ?? 0);
      if (buriedCount === 0) {
        ctx.toast('当前卡片没有同源相邻挖空/姊妹卡可暂缓', 'info');
        return;
      }
      state.undoBuryToken = res.undoBuryToken || res.undoToken || null;
      if (res.undoToken) applyUndoInfo(res);
      const buriedSet = new Set(res.buriedIds || []);
      state.queue = state.queue.filter((c) => !buriedSet.has(c.id));
      ctx.toast(`🌙 已将 ${buriedCount} 张同源相邻卡暂缓至明天（不改 FSRS 参数）`, 'success', {
        durationMs: 5000,
        actionLabel: '撤销暂缓',
        onAction: () => unburySiblings(state.undoBuryToken),
      });
      renderStageOnly();
    } catch (err) {
      ctx.toast(`暂缓同源卡失败：${err.message}`, 'error');
    }
  }

  async function unburySiblings(token = state.undoBuryToken) {
    if (!token) return;
    try {
      await ctx.api('/api/study/unbury-siblings', {
        method: 'POST',
        body: { undoBuryToken: token },
      });
      state.undoBuryToken = null;
      ctx.toast('↩ 已撤销同源卡暂缓', 'info');
      await loadQueue();
    } catch (err) {
      ctx.toast(`撤销暂缓失败：${err.message}`, 'warning');
    }
  }

  async function submitRating(rating) {
    const card = currentCard();
    if (!card || !state.revealed || state.submitting || state.loadingQueue) return;
    const request = queueRequest;
    state.submitting = true;
    state.undoRejectedMsg = '';
    const durationMs = Math.max(300, Math.min(600000, Date.now() - state.cardShownAt));
    try {
      const filter = state.queueFilter === 'high_risk'
        ? 'high_risk'
        : (card.fsrs?.state === 0 ? 'new' : state.queueFilter);
      const independent = !state.showHint;
      const payload = {
        cardId: card.id,
        rating,
        expectedReps: card.fsrs?.reps ?? 0,
        durationMs,
        mode: state.mode,
        affectFsrs: state.mode === 'fsrs' ? true : state.affectFsrsInCram,
        cramSessionId: state.mode === 'cram' ? state.cramSessionId || undefined : undefined,
        requeue: state.mode === 'cram' && rating === 1 ? true : undefined,
        selfNote: state.feynmanText.trim() || undefined,
      };
      const res = await ctx.api('/api/study/review', { method: 'POST', body: payload });
      applyUndoInfo(res);
      if (res.cramSession) {
        state.cramSession = res.cramSession;
        state.cramSessionId = res.cramSession.id || state.cramSessionId;
        persistCramSettings();
      }
      state.sessionRatings.push({ token: state.undoToken, rating, durationMs });
      state.sessionStats.reviewed += 1;
      if (rating >= 3) state.sessionStats.passed += 1;
      state.sessionStats.totalMs += durationMs;
      ctx.recordPracticeOutcome?.({
        courseId: card.courseId, deckId: card.deckId, mode: payload.mode, token: state.undoToken,
        filter, independent,
        passed: rating >= 3,
      });

      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      if (request !== queueRequest) return;
      if (state.mode === 'fsrs') {
        // Recompute learn-ahead, allowances and previews from the committed state.
        await loadQueue(true);
      } else {
        state.queue.shift();
        if (rating === 1 && res.card) {
          state.queue.splice(Math.min(3, state.queue.length), 0, { ...card, ...res.card, preview: res.preview });
        }
        const nextPageCursor = state.nextCursor ?? state.nextOffset;
        if (!state.queue.length && nextPageCursor != null) {
          await loadQueue(true, nextPageCursor);
        } else {
          resetCardViewState();
          renderStageOnly();
        }
      }
      if (state.browserOpen) loadBrowserCards();
    } catch (err) {
      ctx.toast(`提交评分失败：${err.message}`, 'error');
      if (err.status === 409) await loadQueue();
    } finally {
      state.submitting = false;
    }
  }

  async function handleUndo() {
    if (state.submitting || state.loadingQueue) return;
    if (!state.undoToken) {
      ctx.toast('当前没有可撤销的单卡复习记录（模拟考提交不支持局部撤销）', 'info');
      return;
    }
    state.submitting = true;
    const token = state.undoToken;
    const prevPreview = formatUndoPreviewText(state.undoTarget);
    try {
      const res = await ctx.api('/api/study/undo', { method: 'POST', body: { undoToken: token } });
      ctx.undoPracticeOutcome?.(token);
      applyUndoInfo(res);
      state.undoRejectedMsg = '';
      if (res.cramSession) {
        state.cramSession = res.cramSession;
        state.cramSessionId = res.cramSession.id || state.cramSessionId;
      }
      if (state.sessionRatings.at(-1)?.token === token) {
        const { rating, durationMs } = state.sessionRatings.pop();
        state.sessionStats.reviewed--;
        if (rating >= 3) state.sessionStats.passed--;
        state.sessionStats.totalMs -= durationMs;
      }
      ctx.toast(
        prevPreview ? `↩ 已${prevPreview}` : '↩ 已撤销上一次复习评分，恢复原有记忆状态',
        'info'
      );
      await ctx.refreshBootstrap({ silent: true }).catch(() => {});
      await loadQueue();
      if (res?.card?.id) {
        const idx = state.queue.findIndex((c) => c.id === res.card.id);
        if (idx > 0) {
          const [found] = state.queue.splice(idx, 1);
          state.queue.unshift(found);
          state.currentIndex = 0;
          renderStageOnly();
        }
      }
      if (state.browserOpen) loadBrowserCards();
    } catch (err) {
      if (err.status === 409 || err.status === 400) {
        state.undoRejectedMsg = err.message || '撤销令牌已失效或已过期，请刷新队列后再操作';
        if (err.data?.latestUndo !== undefined) {
          state.undoTarget = err.data.latestUndo;
          state.undoToken = err.data.latestUndo?.undoToken || null;
        }
        ctx.toast(`撤销未执行：${state.undoRejectedMsg}`, 'warning', {
          durationMs: 4500,
          actionLabel: '刷新队列',
          onAction: () => loadQueue(),
        });
        renderStageOnly();
      } else {
        ctx.toast(`撤销失败：${err.message}`, 'warning');
      }
    } finally {
      state.submitting = false;
    }
  }

  async function sendCardToMistakes(card) {
    if (!card) return;
    const courseObj = ctx.getCourseById(card.courseId);
    const courseName = courseObj?.name || card.courseName || card.tags?.[0] || '人工智能核心课';
    const topic = card.tags?.join(' / ') || card.deckId || '闪卡薄弱点';
    const myError = state.feynmanText.trim() || '刷卡回忆卡壳 / 公式或推导细节不熟练';

    try {
      await ctx.api('/api/mistakes', {
        method: 'POST',
        body: {
          courseId: card.courseId || undefined,
          course: courseName,
          topic,
          question: card.front,
          myError,
          correctKey: card.back,
          mastery: 1,
          tags: Array.isArray(card.tags) ? card.tags : [],
          source: 'flashcard',
          cardId: card.id,
        },
      });
      ctx.toast('📝 已一键加入错题本（同步写入 mistakes.json 与 mistakes.md）', 'success', {
        actionLabel: '查看错题本',
        onAction: () => ctx.navigate('mistakes', card.courseId ? { courseId: card.courseId } : {}),
      });
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
    } catch (err) {
      ctx.toast(`加入错题本失败：${err.message}`, 'error');
    }
  }

  async function toggleSuspendCard(card) {
    if (!card) return;
    const nextSuspended = !card.suspended;
    try {
      await ctx.api(`/api/cards/${encodeURIComponent(card.id)}`, {
        method: 'PATCH',
        body: { suspended: nextSuspended },
      });
      ctx.toast(nextSuspended ? '⏸ 已暂停此卡片（不再进入每日队列）' : '▶ 已恢复此卡片', 'info');
      if (nextSuspended) {
        const idx = state.queue.findIndex((c) => c.id === card.id);
        if (idx >= 0) state.queue.splice(idx, 1);
        resetCardViewState();
        renderStageOnly();
      }
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      if (state.browserOpen) loadBrowserCards();
    } catch (err) {
      ctx.toast(`操作失败：${err.message}`, 'error');
    }
  }

  // ========================================================================
  // Modals: Quick Author / Batch Markdown, Edit Card, Import, Export
  // ========================================================================

  function openAuthorModal() {
    const courses = ctx.getCoursesArray();
    const defaultDeck = state.deckId || state.decks[0]?.id || 'AI-期末自定义速记卡';

    const bodyHtml = `
      <div class="segmented" style="align-self:flex-start;">
        <button type="button" class="active" data-author-tab="md">⚡ Markdown 速写批量制卡</button>
        <button type="button" data-author-tab="single">🧩 单卡精细编辑</button>
      </div>

      <div class="grid-2">
        <label class="field-label">
          <span>目标牌组名称（输入新名自动新建）</span>
          <input type="text" id="auth-deck" class="input input-sm" list="auth-deck-list" value="${escapeHtml(defaultDeck)}" />
          <datalist id="auth-deck-list">
            ${state.decks.map((d) => `<option value="${escapeHtml(d.id)}"></option>`).join('')}
          </datalist>
        </label>
        <label class="field-label">
          <span>所属课程</span>
          <select id="auth-course" class="input input-sm">
            <option value="">自动匹配 / 通用</option>
            ${courses
              .map(
                (c) =>
                  `<option value="${escapeHtml(c.id)}" ${c.id === state.courseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
              )
              .join('')}
          </select>
        </label>
      </div>

      <!-- Tab 1: Markdown Batch -->
      <div id="pane-author-md" class="split-author">
        <div style="display:flex;flex-direction:column;gap:8px;">
          <label class="field-label">
            <span>Obsidian / Mochi 速写语法（支持 <code>Q :: A</code>、<code>==挖空==</code>、<code>{{c1::答案::提示}}</code>、<code>---</code> 分卡、<code>$LaTeX$</code>）</span>
            <textarea id="auth-md-input" class="input" style="min-height:290px;font-family:Consolas,monospace;font-size:12.5px;" placeholder="示例 1（单行速写）：
交叉熵损失公式 :: $$L = -\\sum_i y_i \\log \\hat{y}_i$$ #深度学习

---
示例 2（挖空题）：
Softmax 梯度满足 {{c1::$\\frac{\\partial L}{\\partial z_i} = \\hat{y}_i - y_i$::简洁形式}}，当使用 ==交叉熵损失== 时成立。 #推导

---
示例 3（分步推导）：
如何证明 PCA 第一主成分是协方差矩阵最大特征值对应的特征向量？
?
最大化方差 $w^T \\Sigma w$ 且满足约束 $w^T w = 1$。
推导: 构造拉格朗日函数 $\\mathcal{L}(w,\\lambda) = w^T \\Sigma w - \\lambda(w^T w - 1)$
推导: 对 $w$ 求导并令其为 0，得 $\\Sigma w = \\lambda w$
推导: 代入目标函数 $w^T \\Sigma w = \\lambda$，故取最大特征值对应单位特征向量"></textarea>
          </label>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <span style="font-size:12.5px;font-weight:600;color:var(--text-secondary);">实时 KaTeX & 挖空预览</span>
          <div id="auth-md-preview" class="preview-pane rich-content">
            <p style="color:var(--text-muted);font-size:13px;">在左侧输入内容即可实时预览公式与挖空效果…</p>
          </div>
        </div>
      </div>

      <!-- Tab 2: Single Card -->
      <div id="pane-author-single" class="split-author hidden">
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div class="grid-2">
            <label class="field-label">
              <span>题型</span>
              <select id="auth-s-type" class="input input-sm">
                <option value="basic">基础问答 (basic)</option>
                <option value="cloze">完形填空 (cloze)</option>
                <option value="derivation">分步推导 (derivation)</option>
              </select>
            </label>
            <label class="field-label">
              <span>标签（逗号或空格分隔）</span>
              <input id="auth-s-tags" class="input input-sm" type="text" placeholder="深度学习, 注意力机制" />
            </label>
          </div>
          <label class="field-label">
            <span>正面问题（支持 $...$、$$...$$、{{c1::答案::提示}}、==挖空==）</span>
            <textarea id="auth-s-front" class="input" style="min-height:84px;"></textarea>
          </label>
          <label class="field-label">
            <span>背面标准答案</span>
            <textarea id="auth-s-back" class="input" style="min-height:92px;"></textarea>
          </label>
          <label class="field-label">
            <span>可选提示 (Hint)</span>
            <input id="auth-s-hint" class="input input-sm" type="text" placeholder="按 H 键显示的回忆线索" />
          </label>
          <label class="field-label">
            <span>分步推导步骤（每行一步，选填）</span>
            <textarea id="auth-s-steps" class="input" style="min-height:70px;" placeholder="第一步：写出目标函数...\n第二步：求偏导令其为零..."></textarea>
          </label>
          <label class="field-label">
            <span>来源标注（选填）</span>
            <input id="auth-s-source" class="input input-sm" type="text" placeholder="如：第 4 讲 PPT p.18" />
          </label>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <span style="font-size:12.5px;font-weight:600;color:var(--text-secondary);">实时 KaTeX 卡面预览</span>
          <div id="auth-s-preview" class="preview-pane"></div>
        </div>
      </div>
    `;

    const footerHtml = `
      <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="btn-auth-submit">保存并写入牌组</button>
    `;

    ctx.openModal({
      title: '➕ 速写 / 批量制卡（支持离线 KaTeX 实时预览）',
      bodyHtml,
      footerHtml,
      wide: true,
      onMount(modalEl, close) {
        let activeTab = 'md';
        const paneMd = modalEl.querySelector('#pane-author-md');
        const paneSingle = modalEl.querySelector('#pane-author-single');
        const mdInput = modalEl.querySelector('#auth-md-input');
        const mdPreview = modalEl.querySelector('#auth-md-preview');

        const sFront = modalEl.querySelector('#auth-s-front');
        const sBack = modalEl.querySelector('#auth-s-back');
        const sSteps = modalEl.querySelector('#auth-s-steps');
        const sPreview = modalEl.querySelector('#auth-s-preview');

        const updateMdPreview = () => {
          const val = mdInput.value.trim();
          if (!val) {
            mdPreview.innerHTML = `<p style="color:var(--text-muted);font-size:13px;">在左侧输入内容即可实时预览公式与挖空效果…</p>`;
            return;
          }
          mdPreview.innerHTML = renderRichContent(val, { clozeMode: 'front' });
          renderMath(mdPreview);
        };

        const updateSinglePreview = () => {
          const steps = sSteps.value
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean);
          sPreview.innerHTML = `
            <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:4px;">正面</div>
            <div class="rich-content" style="margin-bottom:12px;">${renderRichContent(sFront.value || '（等待输入正面内容）', { clozeMode: 'front' })}</div>
            <hr class="fc-divider" />
            <div style="font-size:11.5px;color:var(--text-muted);margin:8px 0 4px;">背面</div>
            <div class="rich-content">${renderRichContent(sBack.value || '（等待输入背面答案）', { clozeMode: 'back' })}</div>
            ${
              steps.length > 0
                ? `<div style="margin-top:10px;display:flex;flex-direction:column;gap:6px;">
                    <div style="font-size:11.5px;color:var(--text-muted);">分步推导 (${steps.length} 步)</div>
                    ${steps.map((st, idx) => `<div class="step-item"><span class="step-num">${idx + 1}</span><div class="step-content rich-content">${renderRichContent(st, { clozeMode: 'back' })}</div></div>`).join('')}
                   </div>`
                : ''
            }
          `;
          renderMath(sPreview);
        };

        mdInput.addEventListener('input', updateMdPreview);
        [sFront, sBack, sSteps].forEach((el) => el.addEventListener('input', updateSinglePreview));
        updateSinglePreview();

        modalEl.querySelectorAll('[data-author-tab]').forEach((btn) => {
          btn.addEventListener('click', () => {
            activeTab = btn.dataset.authorTab;
            modalEl.querySelectorAll('[data-author-tab]').forEach((b) => b.classList.toggle('active', b === btn));
            paneMd.classList.toggle('hidden', activeTab !== 'md');
            paneSingle.classList.toggle('hidden', activeTab !== 'single');
          });
        });

        modalEl.querySelector('#btn-auth-submit').addEventListener('click', async () => {
          const deckId = modalEl.querySelector('#auth-deck').value.trim() || 'AI-期末自定义速记卡';
          const courseId = modalEl.querySelector('#auth-course').value || undefined;

          try {
            if (activeTab === 'md') {
              const rawMarkdown = mdInput.value.trim();
              if (!rawMarkdown) {
                ctx.toast('请先输入 Markdown 卡片内容', 'warning');
                return;
              }
              const res = await ctx.api('/api/cards', {
                method: 'POST',
                body: { deckId, deckName: deckId, courseId, rawMarkdown },
              });
              const count = res?.created?.length ?? res?.cards?.length ?? res?.count ?? 1;
              ctx.toast(`✅ 已批量解析并写入 ${count} 张闪卡至「${deckId}」`, 'success');
            } else {
              const cardType = modalEl.querySelector('#auth-s-type').value;
              const front = sFront.value.trim();
              let back = sBack.value.trim();
              if (!front) {
                ctx.toast('请填写卡片正面问题', 'warning');
                return;
              }
              if (!back) {
                if (cardType === 'cloze') {
                  back = front;
                } else {
                  ctx.toast('请填写卡片背面标准答案', 'warning');
                  return;
                }
              }
              const tags = modalEl
                .querySelector('#auth-s-tags')
                .value.split(/[,，\s]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              const steps = sSteps.value
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
              await ctx.api('/api/cards', {
                method: 'POST',
                body: {
                  deckId,
                  deckName: deckId,
                  courseId,
                  cardType,
                  front,
                  back,
                  hint: modalEl.querySelector('#auth-s-hint').value.trim(),
                  steps,
                  tags,
                  sourceRef: modalEl.querySelector('#auth-s-source').value.trim(),
                },
              });
              ctx.toast(`✅ 已新增闪卡至「${deckId}」`, 'success');
            }

            close();
            await ctx.refreshBootstrap({ silent: true });
            await refreshDecks();
            await loadQueue();
            if (state.browserOpen) loadBrowserCards();
          } catch (err) {
            ctx.toast(`制卡失败：${err.message}`, 'error');
          }
        });
      },
    });
  }

  function openEditCardModal(card) {
    if (!card) return;
    const courses = ctx.getCoursesArray();
    const bodyHtml = `
      <div class="grid-2">
        <label class="field-label">
          <span>题型</span>
          <select id="edit-c-type" class="input input-sm">
            <option value="basic" ${card.cardType === 'basic' ? 'selected' : ''}>基础问答 (basic)</option>
            <option value="cloze" ${card.cardType === 'cloze' ? 'selected' : ''}>完形填空 (cloze)</option>
            <option value="derivation" ${card.cardType === 'derivation' ? 'selected' : ''}>分步推导 (derivation)</option>
          </select>
        </label>
        <label class="field-label">
          <span>所属课程</span>
          <select id="edit-c-course" class="input input-sm">
            <option value="">通用</option>
            ${courses
              .map(
                (c) =>
                  `<option value="${escapeHtml(c.id)}" ${c.id === card.courseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
              )
              .join('')}
          </select>
        </label>
      </div>
      <label class="field-label">
        <span>正面内容</span>
        <textarea id="edit-c-front" class="input" style="min-height:95px;">${escapeHtml(card.front || '')}</textarea>
      </label>
      <label class="field-label">
        <span>背面答案</span>
        <textarea id="edit-c-back" class="input" style="min-height:110px;">${escapeHtml(card.back || '')}</textarea>
      </label>
      <div class="grid-2">
        <label class="field-label">
          <span>提示 (Hint)</span>
          <input id="edit-c-hint" class="input input-sm" type="text" value="${escapeHtml(card.hint || '')}" />
        </label>
        <label class="field-label">
          <span>标签（逗号分隔）</span>
          <input id="edit-c-tags" class="input input-sm" type="text" value="${escapeHtml((card.tags || []).join(', '))}" />
        </label>
      </div>
      <label class="field-label">
        <span>分步推导步骤（每行一步）</span>
        <textarea id="edit-c-steps" class="input" style="min-height:76px;">${escapeHtml((card.steps || []).join('\n'))}</textarea>
      </label>
      <label class="field-label">
        <span>个人笔记（同步时永久保留，不会被外部 .deck.json 覆盖）</span>
        <textarea id="edit-c-note" class="input" style="min-height:60px;" placeholder="记录自己的易错口诀、理解视角或助记…">${escapeHtml(card.personalNote || '')}</textarea>
      </label>
      <label class="field-label">
        <span>来源标注</span>
        <input id="edit-c-source" class="input input-sm" type="text" value="${escapeHtml(card.sourceRef || '')}" />
      </label>
    `;

    const footerHtml = `
      <button type="button" class="btn btn-danger btn-sm" id="btn-edit-delete" style="margin-right:auto;">🗑 删除卡片</button>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-edit-reset-fsrs">重置 FSRS 进度</button>
      <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="btn-edit-save">保存修改</button>
    `;

    ctx.openModal({
      title: '✏️ 编辑闪卡',
      bodyHtml,
      footerHtml,
      onMount(modalEl, close) {
        modalEl.querySelector('#btn-edit-save').addEventListener('click', async () => {
          const tags = modalEl
            .querySelector('#edit-c-tags')
            .value.split(/[,，]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          const steps = modalEl
            .querySelector('#edit-c-steps')
            .value.split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
          try {
            const res = await ctx.api(`/api/cards/${encodeURIComponent(card.id)}`, {
              method: 'PATCH',
              body: {
                cardType: modalEl.querySelector('#edit-c-type').value,
                courseId: modalEl.querySelector('#edit-c-course').value || null,
                front: modalEl.querySelector('#edit-c-front').value.trim(),
                back: modalEl.querySelector('#edit-c-back').value.trim(),
                hint: modalEl.querySelector('#edit-c-hint').value.trim(),
                tags,
                steps,
                personalNote: modalEl.querySelector('#edit-c-note')?.value.trim() ?? '',
                sourceRef: modalEl.querySelector('#edit-c-source').value.trim(),
              },
            });
            const updated = res?.card || res;
            const qIdx = state.queue.findIndex((c) => c.id === card.id);
            if (qIdx >= 0 && updated) {
              state.queue[qIdx] = { ...state.queue[qIdx], ...updated };
            }
            ctx.toast('闪卡已更新', 'success');
            close();
            renderStageOnly();
            if (state.browserOpen) loadBrowserCards();
          } catch (err) {
            ctx.toast(`更新失败：${err.message}`, 'error');
          }
        });

        modalEl.querySelector('#btn-edit-reset-fsrs').addEventListener('click', async () => {
          if (!window.confirm('确定将此卡的 FSRS 记忆参数重置为新卡？')) return;
          try {
            await ctx.api(`/api/cards/${encodeURIComponent(card.id)}`, {
              method: 'PATCH',
              body: { resetProgress: true },
            });
            ctx.toast('已重置 FSRS 进度', 'info');
            close();
            await loadQueue();
            if (state.browserOpen) loadBrowserCards();
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });

        modalEl.querySelector('#btn-edit-delete').addEventListener('click', async () => {
          if (!window.confirm('确定永久删除此张闪卡？')) return;
          try {
            await ctx.api(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'DELETE' });
            state.queue = state.queue.filter((c) => c.id !== card.id);
            resetCardViewState();
            ctx.toast('闪卡已删除', 'info');
            close();
            await ctx.refreshBootstrap({ silent: true });
            renderStageOnly();
            if (state.browserOpen) loadBrowserCards();
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
      },
    });
  }

  function openImportModal() {
    const courses = ctx.getCoursesArray();
    const bodyHtml = `
      <div class="grid-2">
        <label class="field-label">
          <span>导入目标牌组名</span>
          <input id="imp-deck" class="input input-sm" type="text" placeholder="留空则使用文件名" value="${escapeHtml(state.deckId || '')}" />
        </label>
        <label class="field-label">
          <span>关联课程</span>
          <select id="imp-course" class="input input-sm">
            <option value="">通用</option>
            ${courses.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="grid-2">
        <label class="field-label">
          <span>格式类型</span>
          <select id="imp-format" class="input input-sm">
            <option value="auto">自动识别 (TSV / MD / JSON)</option>
            <option value="tsv">Anki TSV (.tsv)</option>
            <option value="markdown">Markdown 速写 (.md)</option>
            <option value="json">富牌组 JSON (.deck.json)</option>
          </select>
        </label>
        <label class="field-label">
          <span>选择本地文件</span>
          <input id="imp-file" class="input input-sm" type="file" accept=".tsv,.txt,.md,.json" />
        </label>
      </div>
      <label class="field-label">
        <span>或直接粘贴文本内容</span>
        <textarea id="imp-content" class="input" style="min-height:170px;font-family:Consolas,monospace;font-size:12.5px;" placeholder="粘贴 TSV / Markdown / .deck.json 内容…"></textarea>
      </label>
    `;
    const footerHtml = `
      <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="btn-imp-submit">开始导入</button>
    `;

    ctx.openModal({
      title: '📥 导入牌组（TSV / Markdown / .deck.json）',
      bodyHtml,
      footerHtml,
      onMount(modalEl, close) {
        let pickedFileName = '';
        modalEl.querySelector('#imp-file').addEventListener('change', async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          pickedFileName = f.name;
          modalEl.querySelector('#imp-content').value = await f.text();
          const deckInput = modalEl.querySelector('#imp-deck');
          if (!deckInput.value.trim()) {
            deckInput.value = f.name.replace(/\.(deck\.json|json|tsv|md|txt)$/i, '');
          }
        });

        modalEl.querySelector('#btn-imp-submit').addEventListener('click', async () => {
          const content = modalEl.querySelector('#imp-content').value.trim();
          if (!content) {
            ctx.toast('请先选择文件或粘贴导入内容', 'warning');
            return;
          }
          const deckName = modalEl.querySelector('#imp-deck').value.trim() || '导入牌组';
          const format = modalEl.querySelector('#imp-format').value;
          const courseId = modalEl.querySelector('#imp-course').value || undefined;
          try {
            const res = await ctx.api('/api/decks/import', {
              method: 'POST',
              body: {
                deckName,
                deckId: deckName,
                courseId,
                format: format === 'auto' ? undefined : format,
                fileName: pickedFileName || undefined,
                content,
              },
            });
            const count = res?.importedCount ?? res?.cardCount ?? res?.cards?.length ?? '';
            ctx.toast(`✅ 牌组「${deckName}」导入成功${count ? `（${count} 张）` : ''}`, 'success');
            close();
            await ctx.refreshBootstrap({ silent: true });
            await refreshDecks();
            state.deckId = res?.deckId || res?.deck?.id || deckName;
            await loadQueue();
          } catch (err) {
            ctx.toast(`导入失败：${err.message}`, 'error');
          }
        });
      },
    });
  }

  function openExportModal() {
    if (state.decks.length === 0) {
      ctx.toast('当前暂无可导出的牌组', 'warning');
      return;
    }
    const defaultDeckId = state.deckId || state.decks[0].id;
    const genankiSnippet = `# 按需安装一次: py -3 -m pip install genanki
import csv, genanki, hashlib
tsv_path = "AI-专业期末核心公式速刷卡.tsv"
deck_id = int(hashlib.sha1(tsv_path.encode()).hexdigest()[:8], 16)
model = genanki.Model(1607392319, "AI-Study-KaTeX",
  fields=[{"name": "Front"}, {"name": "Back"}],
  templates=[{"name": "Card 1", "qfmt": "{{Front}}", "afmt": "{{FrontSide}}<hr>{{Back}}"}])
deck = genanki.Deck(deck_id, "AI期末冲刺")
with open(tsv_path, encoding="utf-8") as f:
  for line in f:
    if line.startswith("#") or not line.strip(): continue
    cols = line.rstrip("\\n").split("\\t")
    if len(cols) >= 2:
      tags = cols[2].split() if len(cols) > 2 else []
      deck.add_note(genanki.Note(model=model, fields=[cols[0], cols[1]], tags=tags))
genanki.Package(deck).write_to_file("AI-期末冲刺.apkg")`;

    const bodyHtml = `
      <label class="field-label">
        <span>选择要导出的牌组</span>
        <select id="exp-deck" class="input">
          ${state.decks
            .map(
              (d) =>
                `<option value="${escapeHtml(d.id)}" ${d.id === defaultDeckId ? 'selected' : ''}>${escapeHtml(d.deckName || d.id)} (${Number(d.total ?? d.cardCount ?? 0)} 张)</option>`
            )
            .join('')}
        </select>
      </label>

      <div class="grid-3">
        <button type="button" class="launch-card" id="exp-btn-tsv" style="flex-direction:column;gap:6px;">
          <strong>📄 Anki 2.1.54+ TSV</strong>
          <span class="launch-desc">自带 <code>#separator:tab</code> 元数据头，Anki 一步无痛导入</span>
        </button>
        <button type="button" class="launch-card" id="exp-btn-html" style="flex-direction:column;gap:6px;">
          <strong>🌐 离线单页 HTML</strong>
          <span class="launch-desc">零 CDN 离线 KaTeX 渲染，可单独分享或双击打开</span>
        </button>
        <button type="button" class="launch-card" id="exp-btn-json" style="flex-direction:column;gap:6px;">
          <strong>📦 富牌组 .deck.json</strong>
          <span class="launch-desc">完整保留分步推导、提示与确定性卡片 ID</span>
        </button>
      </div>

      <details style="margin-top:6px;">
        <summary style="cursor:pointer;font-size:12.5px;color:var(--text-secondary);">可选：复制 Python genanki 脚本将导出的 TSV 打包为 .apkg</summary>
        <div style="margin-top:8px;position:relative;">
          <pre style="margin:0;padding:12px;border-radius:10px;background:var(--bg-canvas);border:1px solid var(--border-subtle);overflow-x:auto;font-size:11.5px;"><code>${escapeHtml(genankiSnippet)}</code></pre>
          <button type="button" class="btn btn-subtle btn-xs" id="exp-copy-genanki" style="position:absolute;top:8px;right:8px;">复制脚本</button>
        </div>
      </details>
    `;

    ctx.openModal({
      title: '📤 导出牌组（Anki TSV / 离线 HTML / JSON）',
      bodyHtml,
      onMount(modalEl) {
        const getId = () => modalEl.querySelector('#exp-deck').value;
        modalEl.querySelector('#exp-btn-tsv').addEventListener('click', async () => {
          const id = getId();
          try {
            await ctx.apiDownload(`/api/decks/${encodeURIComponent(id)}/export?format=anki-tsv`, `${id}.tsv`);
            ctx.toast('已导出 Anki 2.1.54+ TSV 文件', 'success');
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
        modalEl.querySelector('#exp-btn-html').addEventListener('click', async () => {
          const id = getId();
          try {
            await ctx.apiDownload(`/api/decks/${encodeURIComponent(id)}/export?format=html`, `${id}.html`);
            ctx.toast('已导出 100% 离线单页 HTML 闪卡', 'success');
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
        modalEl.querySelector('#exp-btn-json').addEventListener('click', async () => {
          const id = getId();
          try {
            await ctx.apiDownload(`/api/decks/${encodeURIComponent(id)}/export?format=json`, `${id}.deck.json`);
            ctx.toast('已导出 .deck.json', 'success');
          } catch (err) {
            ctx.toast(err.message, 'error');
          }
        });
        modalEl.querySelector('#exp-copy-genanki').addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(genankiSnippet);
            ctx.toast('已复制 genanki 转换脚本', 'success');
          } catch (_) {
            ctx.toast('请手动选中代码复制', 'info');
          }
        });
      },
    });
  }

  // ========================================================================
  // Render Stage & Browser
  // ========================================================================

  function renderStageOnly() {
    const stageHost = container.querySelector('#fc-stage-host');
    if (!stageHost) return;

    if (state.loadingQueue) {
      stageHost.innerHTML = `<div class="loading-shell" style="min-height:300px;"><div class="spinner"></div><p>正在按 FSRS-5 遗忘曲线生成复习队列…</p></div>`;
      return;
    }

    const card = currentCard();
    const acc =
      state.sessionStats.reviewed > 0
        ? Math.round((state.sessionStats.passed / state.sessionStats.reviewed) * 100)
        : 100;

    const undoPreviewText = formatUndoPreviewText(state.undoTarget);
    const cramSkipped = Array.isArray(state.cramSession?.skippedCards) ? state.cramSession.skippedCards : [];
    const cramUpdated = Array.isArray(state.cramSession?.updatedCards) ? state.cramSession.updatedCards : [];
    const cramNoticeHtml = state.mode === 'cram' && (cramSkipped.length > 0 || cramUpdated.length > 0 || card?.sessionNotice)
      ? `<div class="status-banner status-banner-warn" id="fc-cram-notices" style="padding:9px 12px;font-size:12.5px;">
           <div>
             ${cramSkipped.length > 0 ? `<div>⏸ 本轮冲刺中已跳过 ${cramSkipped.length} 张变动卡片：${escapeHtml(cramSkipped.slice(0, 3).map((x) => `${x.cardId}(${x.message || x.reason})`).join('；'))}</div>` : ''}
             ${card?.sessionNotice ? `<div>✏️ 当前卡片内容已更新：${escapeHtml(card.sessionNotice.message || '内容已同步最新磁盘版本')}</div>` : cramUpdated.length > 0 ? `<div>✏️ 本轮有 ${cramUpdated.length} 张卡片内容已更新，进度位置保持不变</div>` : ''}
           </div>
         </div>`
      : '';
    const undoNoticeHtml = state.undoRejectedMsg
      ? `<div class="status-banner status-banner-warn" id="fc-undo-error" style="padding:9px 12px;font-size:12.5px;">
           <span>⚠️ ${escapeHtml(state.undoRejectedMsg)}</span>
           <button type="button" class="btn btn-secondary btn-xs" id="fc-undo-refresh">刷新队列</button>
         </div>`
      : '';

    if (!card) {
      const reasonTitleMap = {
        daily_new_quota_zero: '今日新卡额度为 0（未混入其他队列）',
        no_due_cards: '当前没有到期复习卡片',
        all_buried: '本组卡片均已暂缓至明天',
        all_suspended: '本组卡片均已暂停',
        empty_deck: '当前牌组或筛选范围为空',
        no_high_risk: '当前没有匹配的高危错题/顽固卡',
      };
      const emptyTitle =
        state.sessionStats.reviewed > 0
          ? '本轮队列已全部刷完！'
          : reasonTitleMap[state.emptyReason] || '当前筛选条件下暂无可学卡片';
      const emptyDesc =
        state.sessionStats.reviewed > 0
          ? `本次共完成 ${state.sessionStats.reviewed} 张主动回忆，良好/容易率 ${acc}%。`
          : state.emptyMessage ||
            (state.emptyReason === 'daily_new_quota_zero'
              ? '你在设置中将每日新卡上限设为了 0。为避免口径混淆，这里不会自动混入到期复习卡；你可以改为复习到期卡、提前预习、切换冲刺模式或调高新卡额度。'
              : '可以选择下方替代方案继续学习，或点击上方「速写/批量制卡」补充新考点。');
      const alts = state.emptyAlternatives;
      stageHost.innerHTML = `
        ${undoNoticeHtml}
        ${cramNoticeHtml}
        <div class="empty-state" id="fc-empty-state" data-empty-reason="${escapeHtml(state.emptyReason || '')}" style="padding:44px 24px;">
          <div class="empty-icon">${state.sessionStats.reviewed > 0 ? '🎉' : '✨'}</div>
          <h3 class="empty-title">${escapeHtml(emptyTitle)}</h3>
          <p class="empty-desc">${escapeHtml(emptyDesc)}</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:6px;">
            ${alts
              .map(
                (alt, idx) =>
                  `<button type="button" class="btn ${idx === 0 ? 'btn-primary' : 'btn-secondary'}" data-empty-alt="${idx}">${escapeHtml(alt.label)}</button>`
              )
              .join('')}
            ${
              alts.length === 0
                ? state.mode === 'fsrs'
                  ? `<button type="button" class="btn btn-primary" id="fc-switch-cram">🔥 切换考前冲刺 (Cram) 继续刷</button>`
                  : `<button type="button" class="btn btn-primary" id="fc-reload-queue">🔄 开启新一轮冲刺队列</button>`
                : ''
            }
            ${state.undoToken ? `<button type="button" class="btn btn-secondary" id="fc-empty-undo" title="${escapeHtml(undoPreviewText)}">↩ ${escapeHtml(undoPreviewText || '撤销上一张评分')}</button>` : ''}
            ${state.undoBuryToken ? `<button type="button" class="btn btn-ghost" id="fc-empty-unbury">↩ 撤销暂缓同源卡</button>` : ''}
            <button type="button" class="btn btn-ghost" id="fc-go-exam">📝 去打一场限时模拟考</button>
          </div>
        </div>
      `;
      stageHost.querySelector('#fc-undo-refresh')?.addEventListener('click', () => loadQueue());
      stageHost.querySelectorAll('[data-empty-alt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const alt = alts[Number(btn.dataset.emptyAlt)];
          if (!alt) return;
          if (alt.route && alt.route !== 'flashcards') {
            ctx.navigate(alt.route, alt.params || {});
            return;
          }
          const p = alt.params || {};
          if (p.mode) state.mode = p.mode;
          if (p.filter !== undefined) state.queueFilter = p.filter || 'all';
          render();
          loadQueue(false, null, { resetSession: state.mode === 'cram' });
        });
      });
      stageHost.querySelector('#fc-switch-cram')?.addEventListener('click', () => {
        state.mode = 'cram';
        render();
        loadQueue();
      });
      stageHost.querySelector('#fc-reload-queue')?.addEventListener('click', () => loadQueue(false, null, { resetSession: true }));
      stageHost.querySelector('#fc-empty-undo')?.addEventListener('click', () => handleUndo());
      stageHost.querySelector('#fc-empty-unbury')?.addEventListener('click', () => unburySiblings());
      stageHost.querySelector('#fc-go-exam')?.addEventListener('click', () => ctx.navigate('exam'));
      return;
    }

    const course = ctx.getCourseById(card.courseId);
    const fsrs = card.fsrs || {};
    const stInfo = formatCardState(fsrs.state);
    const retr = card.retrievability != null ? Math.round(Number(card.retrievability) * 100) : null;
    const rColor =
      retr == null
        ? 'var(--text-muted)'
        : retr >= 85
          ? 'var(--success)'
          : retr >= 65
            ? 'var(--warning)'
            : 'var(--danger)';

    const steps = Array.isArray(card.steps) ? card.steps : [];
    const shownSteps = state.revealed ? steps.slice(0, state.revealedSteps) : [];
    const hasMoreSteps = state.revealed && state.revealedSteps < steps.length;

    const isolatedCram = state.mode === 'cram' && !state.affectFsrsInCram;
    const rawP1 = getPreviewForRating(card.preview, 1);
    const rawP2 = getPreviewForRating(card.preview, 2);
    const rawP3 = getPreviewForRating(card.preview, 3);
    const rawP4 = getPreviewForRating(card.preview, 4);
    const fmtRatePreview = (item) => {
      if (isolatedCram) return '不改长期计划';
      const dur = formatIntervalLabel(item);
      const dt = formatNextDueDate(item);
      return dt ? `${dur} · ${dt}` : dur;
    };
    const p1 = fmtRatePreview(rawP1);
    const p2 = fmtRatePreview(rawP2);
    const p3 = fmtRatePreview(rawP3);
    const p4 = fmtRatePreview(rawP4);

    const cramTotal = state.cramSession?.totalCards ?? state.queue.length;
    const cramSeen = state.cramSession?.seenCount ?? state.sessionStats.reviewed;
    const cramRemaining = state.cramSession?.remainingCount ?? state.queue.length;

    stageHost.innerHTML = `
      ${undoNoticeHtml}
      ${cramNoticeHtml}
      <div class="study-status-bar">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          ${
            state.mode === 'cram'
              ? `<span>本轮冲刺进度 <strong class="mono-num" style="color:var(--text-primary);">${cramSeen} / ${cramTotal}</strong>（剩余 ${cramRemaining}）</span>`
              : `<span>队列剩余 <strong class="mono-num" style="color:var(--text-primary);">${state.queue.length}</strong> 张</span>`
          }
          <span>本次已刷 <strong class="mono-num" style="color:var(--accent);">${state.sessionStats.reviewed}</strong> 张</span>
          ${state.sessionStats.reviewed > 0 ? `<span>掌握率 <strong class="mono-num" style="color:var(--success);">${acc}%</strong></span>` : ''}
          ${
            state.mode === 'cram'
              ? `<span id="fc-cram-mode-badge" class="badge ${state.affectFsrsInCram ? 'badge-danger' : 'badge-warning'}">${state.affectFsrsInCram ? '🔥 冲刺写回已开启' : '🔥 冲刺模式 · 不改长期计划'}</span>`
              : ''
          }
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${undoPreviewText ? `<span id="fc-undo-preview" class="undo-preview-pill" title="${escapeHtml(undoPreviewText)}">${escapeHtml(undoPreviewText)}</span>` : ''}
          <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-undo" ${state.undoToken ? '' : 'disabled'} title="${escapeHtml(undoPreviewText || '撤销上一次复习评分 (Ctrl+Z)')}">↩ 撤销 <kbd>Ctrl+Z</kbd></button>
        </div>
      </div>

      <article class="flashcard-surface ${state.revealed ? 'is-revealed' : ''}">
        <div class="fc-header">
          <div class="fc-meta-left">
            ${course ? `<span class="badge" style="background:${escapeHtml(course.color || 'var(--accent)')}22;color:${escapeHtml(course.color || 'var(--accent)')};">${escapeHtml(course.name)}</span>` : ''}
            <span class="badge badge-${stInfo.tone}">${escapeHtml(stInfo.label)}</span>
            <span class="badge badge-subtle">${escapeHtml(formatCardType(card.cardType))}</span>
            ${card.crunchApplied ? `<span class="badge badge-warning" title="已按课程考试日期自动收紧最大复习间隔">🎯 考前封顶</span>` : ''}
            ${fsrs.leech ? `<span class="badge badge-danger">⚠️ 顽固卡 (${fsrs.lapses || 0}次遗忘)</span>` : ''}
            ${card.mistakeId ? `<span class="badge badge-violet">错题联动</span>` : ''}
            ${(card.tags || []).slice(0, 4).map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}
          </div>
          <div class="fc-meta-right">
            <div class="retrievability-pill" title="FSRS-5 实时遗忘曲线可提取性、稳定性 S 与难度 D">
              ${
                retr !== null && Number(fsrs.reps || 0) > 0
                  ? `<span>可提取性 <strong class="mono-num" style="color:${rColor}">${retr}%</strong></span>
                     <span class="r-meter"><span class="r-meter-fill" style="width:${retr}%;background:${rColor};"></span></span>
                     <span class="mono-num" style="color:var(--text-muted)">S=${Number(fsrs.stability || 0).toFixed(1)}d · D=${Number(fsrs.difficulty || 0).toFixed(1)}</span>`
                  : `<span>首次学习 · FSRS-5</span>`
              }
            </div>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-mistake" title="一键记入错题本 (M)">📝 错题</button>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-bury-sib" title="将同源相邻挖空/姊妹卡暂缓至明天（不改 FSRS 参数）">🌙 暂缓同源卡</button>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-edit" title="编辑此卡 (E)">✏️</button>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-suspend" title="暂停此卡 (S)">⏸</button>
          </div>
        </div>

        <div class="fc-body">
          <div id="fc-front-content" class="fc-front"></div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${
              card.hint
                ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-fc-hint">💡 ${state.showHint ? '隐藏第一层提示' : '第一层提示'} <kbd>H</kbd></button>`
                : ''
            }
            <button type="button" class="btn btn-ghost btn-xs" id="btn-fc-feynman-toggle">✍️ ${state.showFeynman ? '收起费曼自检草稿区' : '打开费曼自检草稿区'}</button>
          </div>

          ${
            !state.revealed && steps.length > 0
              ? `<label class="field-label" style="background:var(--bg-elevated);padding:10px 12px;border-radius:10px;border:1px solid var(--border-subtle);">
                  <span>🧭 看完整推导前先想一想：第一步应该怎么做？</span>
                  <input type="text" id="fc-first-step-input" class="input input-sm" value="${escapeHtml(state.firstStepPrompt)}" placeholder="写下你的第一步思路（选填，不触发快捷键）…" />
                 </label>`
              : ''
          }

          ${state.showHint && card.hint ? `<div id="fc-hint-content" class="fc-hint-box"></div>` : ''}

          ${
            state.showFeynman && !state.revealed
              ? `<div class="feynman-box">
                  <div class="feynman-head">
                    <span>✍️ 翻卡前用自己的语言默写定义、公式或推导思路（主动回忆最有效！）</span>
                  </div>
                  <textarea id="fc-feynman-input" class="input" placeholder="试着默写核心公式或直觉解释…">${escapeHtml(state.feynmanText)}</textarea>
                 </div>`
              : ''
          }

          ${
            state.revealed
              ? `
                <hr class="fc-divider" />
                ${
                  state.feynmanText.trim()
                    ? `<div class="feynman-compare">
                        <div class="feynman-compare-title">✍️ 你的费曼自检草稿</div>
                        <div style="white-space:pre-wrap;">${escapeHtml(state.feynmanText.trim())}</div>
                       </div>`
                    : ''
                }
                <div id="fc-back-content" class="fc-back"></div>

                ${
                  steps.length > 0
                    ? `<div class="steps-panel">
                        <div class="steps-head">
                          <span>📐 分步数学推导（已展开 ${shownSteps.length} / ${steps.length} 步）</span>
                          <div style="display:flex;gap:6px;">
                            ${hasMoreSteps ? `<button type="button" class="btn btn-subtle btn-xs" id="btn-fc-next-step">下一步推导 <kbd>N</kbd></button>` : ''}
                            ${hasMoreSteps ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-fc-all-steps">全部展开</button>` : ''}
                          </div>
                        </div>
                        <div id="fc-steps-list" style="display:flex;flex-direction:column;gap:7px;"></div>
                       </div>`
                    : ''
                }

                ${
                  card.sourceRef
                    ? `<div style="font-size:12px;color:var(--text-muted);">📚 参考来源：${escapeHtml(card.sourceRef)}</div>`
                    : ''
                }
              `
              : ''
          }
        </div>

        <div class="fc-footer">
          ${
            !state.revealed
              ? `<button type="button" class="btn btn-primary btn-lg" id="btn-fc-reveal" style="width:100%;">
                   显示答案与推导 <kbd style="background:rgba(255,255,255,0.2);color:inherit;border-color:transparent;">Space</kbd>
                 </button>`
              : `<div class="rating-grid">
                   <button type="button" class="rate-btn rate-1" data-rate="1">
                     <span class="rate-btn-top"><kbd>1</kbd> 忘了</span>
                     <span class="rate-btn-interval mono-num">${escapeHtml(p1)}</span>
                   </button>
                   <button type="button" class="rate-btn rate-2" data-rate="2">
                     <span class="rate-btn-top"><kbd>2</kbd> 很难</span>
                     <span class="rate-btn-interval mono-num">${escapeHtml(p2)}</span>
                   </button>
                   <button type="button" class="rate-btn rate-3" data-rate="3">
                     <span class="rate-btn-top"><kbd>3</kbd> 记得</span>
                     <span class="rate-btn-interval mono-num">${escapeHtml(p3)}</span>
                   </button>
                   <button type="button" class="rate-btn rate-4" data-rate="4">
                     <span class="rate-btn-top"><kbd>4</kbd> 轻松</span>
                     <span class="rate-btn-interval mono-num">${escapeHtml(p4)}</span>
                   </button>
                 </div>`
          }
          <div class="shortcut-strip">
            <span><kbd>Space</kbd> 翻面</span>
            <span><kbd>1</kbd>–<kbd>4</kbd> 评分</span>
            <span><kbd>Ctrl+Z</kbd> 撤销</span>
            <span><kbd>H</kbd> 提示</span>
            <span><kbd>M</kbd> 记错题</span>
            <span><kbd>E</kbd> 编辑</span>
            <span><kbd>S</kbd> 暂停</span>
          </div>
        </div>
      </article>
    `;

    // Mount rich content + offline KaTeX + interactive cloze pills
    mountRichContent(stageHost.querySelector('#fc-front-content'), card.front, {
      clozeMode: state.revealed ? 'back' : 'front',
    });
    if (state.showHint && card.hint) {
      mountRichContent(stageHost.querySelector('#fc-hint-content'), card.hint, { clozeMode: 'back' });
    }
    if (state.revealed) {
      mountRichContent(stageHost.querySelector('#fc-back-content'), card.back || '（正面完形填空已完整揭示）', {
        clozeMode: 'back',
      });
      const stepsHost = stageHost.querySelector('#fc-steps-list');
      if (stepsHost && shownSteps.length > 0) {
        stepsHost.innerHTML = shownSteps
          .map(
            (st, idx) => `
            <div class="step-item">
              <span class="step-num mono-num">${idx + 1}</span>
              <div class="step-content rich-content">${renderRichContent(st, { clozeMode: 'back' })}</div>
            </div>
          `
          )
          .join('');
        renderMath(stepsHost);
      }
    }

    // Bind stage controls
    stageHost.querySelector('#fc-undo-refresh')?.addEventListener('click', () => loadQueue());
    stageHost.querySelector('#btn-fc-reveal')?.addEventListener('click', revealAnswer);
    stageHost.querySelector('#btn-fc-undo')?.addEventListener('click', handleUndo);
    stageHost.querySelector('#btn-fc-mistake')?.addEventListener('click', () => sendCardToMistakes(card));
    stageHost.querySelector('#btn-fc-bury-sib')?.addEventListener('click', () => burySiblings(card));
    stageHost.querySelector('#btn-fc-edit')?.addEventListener('click', () => openEditCardModal(card));
    stageHost.querySelector('#btn-fc-suspend')?.addEventListener('click', () => toggleSuspendCard(card));
    stageHost.querySelector('#fc-first-step-input')?.addEventListener('input', (e) => {
      state.firstStepPrompt = e.target.value;
    });
    stageHost.addEventListener('study:repair-tex', () => openEditCardModal(card), { once: true });

    stageHost.querySelector('#btn-fc-hint')?.addEventListener('click', () => {
      state.showHint = !state.showHint;
      renderStageOnly();
    });
    stageHost.querySelector('#btn-fc-feynman-toggle')?.addEventListener('click', () => {
      state.showFeynman = !state.showFeynman;
      renderStageOnly();
      if (state.showFeynman) {
        stageHost.querySelector('#fc-feynman-input')?.focus();
      }
    });
    stageHost.querySelector('#fc-feynman-input')?.addEventListener('input', (e) => {
      state.feynmanText = e.target.value;
    });

    stageHost.querySelector('#btn-fc-next-step')?.addEventListener('click', () => {
      state.revealedSteps = Math.min(steps.length, state.revealedSteps + 1);
      renderStageOnly();
    });
    stageHost.querySelector('#btn-fc-all-steps')?.addEventListener('click', () => {
      state.revealedSteps = steps.length;
      renderStageOnly();
    });

    stageHost.querySelectorAll('[data-rate]').forEach((btn) => {
      btn.addEventListener('click', () => submitRating(Number(btn.dataset.rate)));
    });
  }

  function renderBrowserPanel() {
    const host = container.querySelector('#fc-browser-host');
    if (!host) return;
    if (!state.browserOpen) {
      host.innerHTML = '';
      return;
    }

    const restoreSearch = rememberSearch(host, 'browser-search');
    const filterLabels = [
      { id: 'all', label: '全部' },
      { id: 'due', label: '到期' },
      { id: 'new', label: '新卡' },
      { id: 'leech', label: '顽固卡' },
      { id: 'suspended', label: '已暂停' },
    ];

    host.innerHTML = `
      <section class="panel" style="margin-top:8px;">
        <div class="section-head" style="margin-bottom:12px;">
          <div>
            <h3 class="section-title">📋 卡片浏览器（共 ${state.browserCards.length} 张）</h3>
            <p class="section-sub">支持关键词检索、编辑卡面、重置 FSRS 记忆参数或暂停/删除卡片</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input type="search" id="browser-search" class="input input-sm" style="width:220px;" placeholder="搜索正反面或标签…" value="${escapeHtml(state.browserQuery)}" />
            <div class="segmented">
              ${filterLabels
                .map(
                  (f) =>
                    `<button type="button" class="${state.browserFilter === f.id ? 'active' : ''}" data-b-filter="${f.id}">${f.label}</button>`
                )
                .join('')}
            </div>
          </div>
        </div>

        <div style="overflow-x:auto;">
          ${
            state.browserCards.length === 0
              ? `<p class="section-sub" style="padding:14px 0;">未找到符合条件的卡片。</p>`
              : `<table class="data-table">
                  <thead>
                    <tr>
                      <th style="width:42%;">正面题干</th>
                      <th>牌组 / 标签</th>
                      <th>FSRS 状态</th>
                      <th>下次到期</th>
                      <th style="text-align:right;">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${state.browserCards.slice(0, state.browserLimit)
                      .map((c) => {
                        const st = formatCardState(c.fsrs?.state);
                        return `
                          <tr>
                            <td>
                              <div style="font-weight:500;">${escapeHtml(truncatePlain(c.front, 72))}</div>
                              <div style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(truncatePlain(c.back, 64))}</div>
                            </td>
                            <td>
                              <div style="font-size:12px;">${escapeHtml(c.deckId || '—')}</div>
                              <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:3px;">
                                ${(c.tags || []).slice(0, 3).map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('')}
                              </div>
                            </td>
                            <td>
                              <span class="badge badge-${st.tone}">${st.label}</span>
                              ${c.suspended ? `<span class="badge badge-subtle">暂停</span>` : ''}
                              ${c.fsrs?.leech ? `<span class="badge badge-danger">顽固</span>` : ''}
                              <div class="mono-num" style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                                S=${Number(c.fsrs?.stability || 0).toFixed(1)}d · D=${Number(c.fsrs?.difficulty || 0).toFixed(1)} · ${c.fsrs?.reps || 0}次
                              </div>
                            </td>
                            <td class="mono-num" style="font-size:12px;">${formatShortDate(c.fsrs?.due)}</td>
                            <td style="text-align:right;white-space:nowrap;">
                              <button type="button" class="btn btn-ghost btn-xs" data-b-edit="${escapeHtml(c.id)}">编辑</button>
                              <button type="button" class="btn btn-ghost btn-xs" data-b-suspend="${escapeHtml(c.id)}">${c.suspended ? '恢复' : '暂停'}</button>
                              <button type="button" class="btn btn-ghost btn-xs" data-b-reset="${escapeHtml(c.id)}">重置</button>
                              <button type="button" class="btn btn-danger btn-xs" data-b-del="${escapeHtml(c.id)}">删</button>
                            </td>
                          </tr>
                        `;
                      })
                      .join('')}
                  </tbody>
                </table>`
          }
        </div>
      </section>
    `;

    restoreSearch();
    if (state.browserCards.length > state.browserLimit) {
      const more = document.createElement('button');
      more.className = 'btn btn-secondary';
      more.textContent = `继续显示（已显示 ${state.browserLimit} / ${state.browserCards.length} 张）`;
      more.onclick = () => { state.browserLimit += 80; renderBrowserPanel(); };
      host.append(more);
    }
    let browserComposing = false;
    const browserSearchEl = host.querySelector('#browser-search');
    browserSearchEl?.addEventListener('compositionstart', () => { browserComposing = true; });
    browserSearchEl?.addEventListener('compositionend', (e) => {
      browserComposing = false;
      browserRequest++;
      state.browserQuery = e.target.value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => loadBrowserCards(), 180);
    });
    browserSearchEl?.addEventListener('input', (e) => {
      state.browserQuery = e.target.value;
      if (browserComposing || e.isComposing) return;
      browserRequest++;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => loadBrowserCards(), 240);
    });

    host.querySelectorAll('[data-b-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.browserFilter = btn.dataset.bFilter;
        loadBrowserCards();
      });
    });

    host.querySelectorAll('[data-b-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = state.browserCards.find((c) => c.id === btn.dataset.bEdit);
        if (target) openEditCardModal(target);
      });
    });

    host.querySelectorAll('[data-b-suspend]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = state.browserCards.find((c) => c.id === btn.dataset.bSuspend);
        if (target) await toggleSuspendCard(target);
      });
    });

    host.querySelectorAll('[data-b-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.bReset;
        if (!window.confirm('重置此卡 FSRS 记忆参数？')) return;
        try {
          await ctx.api(`/api/cards/${encodeURIComponent(id)}`, { method: 'PATCH', body: { resetProgress: true } });
          ctx.toast('已重置卡片进度', 'info');
          loadBrowserCards();
          loadQueue();
        } catch (err) {
          ctx.toast(err.message, 'error');
        }
      });
    });

    host.querySelectorAll('[data-b-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.bDel;
        if (!window.confirm('确定永久删除此卡片？')) return;
        try {
          await ctx.api(`/api/cards/${encodeURIComponent(id)}`, { method: 'DELETE' });
          ctx.toast('已删除卡片', 'info');
          ctx.refreshBootstrap({ silent: true }).catch(() => {});
          loadBrowserCards();
          loadQueue();
        } catch (err) {
          ctx.toast(err.message, 'error');
        }
      });
    });
  }

  function render() {
    const courses = ctx.getCoursesArray();
    container.innerHTML = `
      <div class="view-stack">
        <!-- Deck & Filter Toolbar -->
        <section class="toolbar-bar">
          <div class="toolbar-group">
            <select id="fc-deck-sel" class="input input-sm" style="width:auto;min-width:170px;" aria-label="选择牌组">
              <option value="">全部牌组</option>
              ${state.decks
                .map(
                  (d) =>
                    `<option value="${escapeHtml(d.id)}" ${d.id === state.deckId ? 'selected' : ''}>${escapeHtml(d.deckName || d.id)} (${Number(d.due ?? 0)}/${Number(d.total ?? d.cardCount ?? 0)})</option>`
                )
                .join('')}
            </select>

            <select id="fc-course-sel" class="input input-sm" style="width:auto;min-width:130px;" aria-label="按课程筛选">
              <option value="">全部课程</option>
              ${courses
                .map(
                  (c) =>
                    `<option value="${escapeHtml(c.id)}" ${c.id === state.courseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
                )
                .join('')}
            </select>

            <div class="segmented" role="group" aria-label="复习模式">
              <button type="button" class="${state.mode === 'fsrs' ? 'active' : ''}" data-mode-btn="fsrs">🧠 FSRS-5 调度</button>
              <button type="button" class="${state.mode === 'cram' ? 'active' : ''}" data-mode-btn="cram">🔥 考前冲刺 Cram</button>
            </div>

            ${
              state.mode === 'fsrs'
                ? `<select id="fc-filter-sel" class="input input-sm" style="width:auto;min-width:118px;" aria-label="队列范围筛选">
                    <option value="all" ${state.queueFilter === 'all' ? 'selected' : ''}>智能混合</option>
                    <option value="due" ${state.queueFilter === 'due' ? 'selected' : ''}>仅今日到期</option>
                    <option value="new" ${state.queueFilter === 'new' ? 'selected' : ''}>仅今日新卡</option>
                    <option value="high_risk" ${state.queueFilter === 'high_risk' ? 'selected' : ''}>仅高危/顽固</option>
                    <option value="ahead" ${state.queueFilter === 'ahead' ? 'selected' : ''}>提前预习</option>
                   </select>`
                : ''
            }

            ${
              state.mode === 'cram'
                ? `<label class="toggle-inline" style="font-size:12px;">
                    <input type="checkbox" id="fc-cram-affect" ${state.affectFsrsInCram ? 'checked' : ''} />
                    <span>同步更新 FSRS</span>
                   </label>`
                : ''
            }

            <button type="button" class="chip-btn warn ${state.onlyLeeches ? 'active' : ''}" id="fc-chip-leech">⚠️ 仅顽固卡</button>
            <button type="button" class="chip-btn warn ${state.onlyMistakes ? 'active' : ''}" id="fc-chip-mistake">❌ 仅错题卡</button>

            ${
              state.allTags.length > 0
                ? `<select id="fc-tag-sel" class="input input-sm" style="width:auto;min-width:110px;" aria-label="按标签筛选">
                    <option value="">全部标签</option>
                    ${state.allTags
                      .map((t) => `<option value="${escapeHtml(t)}" ${t === state.tag ? 'selected' : ''}>#${escapeHtml(t)}</option>`)
                      .join('')}
                   </select>`
                : ''
            }
          </div>

          <div class="toolbar-group">
            <button type="button" class="btn btn-primary btn-sm" id="fc-btn-author">➕ 速写/批量制卡</button>
            <button type="button" class="btn btn-ghost btn-sm" id="fc-btn-import">📥 导入</button>
            <button type="button" class="btn btn-ghost btn-sm" id="fc-btn-export">📤 导出</button>
            <button type="button" class="btn ${state.browserOpen ? 'btn-subtle' : 'btn-ghost'} btn-sm" id="fc-btn-browser">📋 卡片库</button>
          </div>
        </section>

        <!-- Active Recall Stage -->
        <section id="fc-stage-host" class="study-stage-wrap"></section>

        <!-- Card Browser Drawer -->
        <div id="fc-browser-host"></div>
      </div>
    `;

    // Bind toolbar controls
    container.querySelector('#fc-deck-sel')?.addEventListener('change', (e) => {
      state.singleCard = '';
      state.deckId = e.target.value;
      state.cramSessionId = null;
      loadQueue();
      if (state.browserOpen) loadBrowserCards();
    });
    container.querySelector('#fc-course-sel')?.addEventListener('change', (e) => {
      state.singleCard = '';
      state.courseId = e.target.value;
      state.cramSessionId = null;
      loadQueue();
      if (state.browserOpen) loadBrowserCards();
    });
    container.querySelector('#fc-tag-sel')?.addEventListener('change', (e) => {
      state.singleCard = '';
      state.tag = e.target.value;
      state.cramSessionId = null;
      loadQueue();
      if (state.browserOpen) loadBrowserCards();
    });
    container.querySelector('#fc-filter-sel')?.addEventListener('change', (e) => {
      state.singleCard = '';
      state.queueFilter = e.target.value;
      loadQueue();
    });
    container.querySelectorAll('[data-mode-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.singleCard = '';
        state.mode = btn.dataset.modeBtn;
        render();
        loadQueue();
      });
    });
    container.querySelector('#fc-cram-affect')?.addEventListener('change', async (e) => {
      state.affectFsrsInCram = e.target.checked;
      persistCramSettings();
      if (state.cramSessionId) {
        try {
          const res = await ctx.api(`/api/study/cram/${encodeURIComponent(state.cramSessionId)}`, {
            method: 'PATCH',
            body: { reschedule: state.affectFsrsInCram },
          });
          if (res?.cramSession) state.cramSession = res.cramSession;
        } catch (_) {}
      }
      renderStageOnly();
    });
    container.querySelector('#fc-chip-leech')?.addEventListener('click', () => {
      state.singleCard = '';
      state.onlyLeeches = !state.onlyLeeches;
      state.cramSessionId = null;
      render();
      loadQueue();
    });
    container.querySelector('#fc-chip-mistake')?.addEventListener('click', () => {
      state.singleCard = '';
      state.onlyMistakes = !state.onlyMistakes;
      state.cramSessionId = null;
      render();
      loadQueue();
    });

    container.querySelector('#fc-btn-author')?.addEventListener('click', openAuthorModal);
    container.querySelector('#fc-btn-import')?.addEventListener('click', openImportModal);
    container.querySelector('#fc-btn-export')?.addEventListener('click', openExportModal);
    container.querySelector('#fc-btn-browser')?.addEventListener('click', () => {
      state.browserOpen = !state.browserOpen;
      render();
      if (state.browserOpen) loadBrowserCards();
    });

    renderStageOnly();
    if (state.browserOpen) renderBrowserPanel();
  }

  // Register full keyboard shortcuts
  ctx.setKeyHandler((e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      handleUndo();
      return;
    }
    if (state.submitting || state.loadingQueue || e.ctrlKey || e.metaKey || e.altKey) return;

    const card = currentCard();
    if (!card) return;

    if (e.key === ' ' || e.key === 'Enter') {
      if (!state.revealed) {
        e.preventDefault();
        revealAnswer();
      }
      return;
    }

    if (state.revealed && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault();
      submitRating(Number(e.key));
      return;
    }

    const k = e.key.toLowerCase();
    if (k === 'h' && card.hint) {
      e.preventDefault();
      state.showHint = !state.showHint;
      renderStageOnly();
    } else if (k === 'm') {
      e.preventDefault();
      sendCardToMistakes(card);
    } else if (k === 'e') {
      e.preventDefault();
      openEditCardModal(card);
    } else if (k === 's') {
      e.preventDefault();
      toggleSuspendCard(card);
    } else if (k === 'n' && state.revealed && Array.isArray(card.steps) && state.revealedSteps < card.steps.length) {
      e.preventDefault();
      state.revealedSteps += 1;
      renderStageOnly();
    }
  });

  await refreshDecks();
  await loadQueue();
  return () => window.clearTimeout(searchTimer);
}
