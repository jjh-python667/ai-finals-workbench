import {
  escapeHtml,
  mountRichContent,
  renderRichContent,
  renderMath,
  formatDuration,
  formatShortDate,
} from '../render.js';

const LOCAL_DRAFT_BACKUP_KEY = 'ai_study_exam_draft_backup_v1';

function normalizeHistory(res) {
  if (Array.isArray(res)) return res;
  return res?.history || res?.examHistory || res?.items || [];
}

function normalizeQuestions(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw?.exam?.questions || raw?.draft?.questions || raw?.questions || raw?.cards || raw?.items || [];
  return list.map((q, idx) => {
    const questionId = q.questionId || q.id || `q_${idx + 1}`;
    return {
      ...q,
      questionId,
      _key: questionId,
      cardId: q.cardId ?? null,
      front: q.front || q.question || '',
      back: q.back ?? q.correctKey ?? q.answer ?? '',
      steps: Array.isArray(q.steps) ? q.steps : [],
      tags: Array.isArray(q.tags) ? q.tags : [],
    };
  });
}

function isNonBlankAnswer(val) {
  return Boolean(String(val ?? '').trim());
}

function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function readLocalBackup(tabOnly = false) {
  try {
    const raw = (tabOnly ? sessionStorage : localStorage).getItem(LOCAL_DRAFT_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.attemptId && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
      return parsed;
    }
  } catch (_) {}
  return null;
}

function writeLocalBackup(snapshot) {
  // An older window must not erase this tab's unsent answers on reload.
  try {
    sessionStorage.setItem(LOCAL_DRAFT_BACKUP_KEY, JSON.stringify(snapshot));
  } catch (_) {}
  try {
    localStorage.setItem(LOCAL_DRAFT_BACKUP_KEY, JSON.stringify(snapshot));
  } catch (_) {}
}

function clearLocalBackup() {
  try { sessionStorage.removeItem(LOCAL_DRAFT_BACKUP_KEY); } catch (_) {}
  try {
    localStorage.removeItem(LOCAL_DRAFT_BACKUP_KEY);
  } catch (_) {}
}

function formatCountdownMMSS(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export async function mountExam(container, ctx) {
  const params = ctx.store.routeParams || {};
  const courses = ctx.getCoursesArray();
  const decks = ctx.getDecksArray();
  const todayStr = new Date().toLocaleDateString('sv-SE').slice(5);

  const state = {
    phase: 'setup', // setup | running | grading | result
    attemptId: null,
    draftVersion: 0,
    startedAt: null,
    deadlineAt: null,
    deadlineMs: 0,
    serverClockOffsetMs: 0,
    expired: false,
    config: {
      title: params.quick ? `AI 期末 ${params.quick} 分钟快速小测 · ${todayStr}` : `AI 期末限时模拟考 · ${todayStr}`,
      courseIds: courses.some((c) => c.id === params.course) ? [params.course] : [],
      deckIds: [],
      count: 10,
      timeLimitMin: params.quick ? Number(params.quick) || 15 : 20,
      mode: 'mixed',
      includeMistakes: true,
    },
    questions: [],
    answers: Object.create(null), // questionId -> { userAnswer, flagged, score: null | 0 | 0.5 | 1, myError, errorReason }
    currentIndex: 0,
    remainingSec: 0,
    elapsedMs: 0,
    durationSec: 0,
    timerId: null,
    exportWrongToMistakes: true,
    updateFsrs: true,
    saveStatus: 'idle', // idle | saving | saved | error | conflict
    saveError: '',
    lastSavedAt: null,
    conflictInfo: null,
    submitError: '',
    submitConflict: null,
    restoredFromDraft: false,
    serverActiveDraft: null,
    lastResult: null,
    history: [],
    starting: false,
    submitting: false,
    enteringGrading: false,
  };

  let saveDebounceId = null;
  let saveInFlight = null;
  let savedContent = null;
  let disposed = false;

  function nowServerMs() {
    return Date.now() + state.serverClockOffsetMs;
  }

  function syncServerClock(serverNow) {
    if (!serverNow) return;
    const ms = typeof serverNow === 'number' ? serverNow : Date.parse(serverNow);
    if (Number.isFinite(ms)) {
      state.serverClockOffsetMs = ms - Date.now();
    }
  }

  function computeRemainingSec() {
    if (!state.deadlineMs) return 0;
    return Math.max(0, Math.ceil((state.deadlineMs - nowServerMs()) / 1000));
  }

  function computeElapsedMs() {
    const startMs = state.startedAt ? Date.parse(state.startedAt) : 0;
    if (!startMs || !Number.isFinite(startMs)) return state.elapsedMs || 0;
    const maxMs = Math.max(1000, (Number(state.config.timeLimitMin) || 20) * 60 * 1000);
    return Math.max(0, Math.min(maxMs, Math.round(nowServerMs() - startMs)));
  }

  function stopTimer() {
    if (state.timerId) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
  }

  function clearSaveDebounce() {
    if (saveDebounceId) {
      window.clearTimeout(saveDebounceId);
      saveDebounceId = null;
    }
  }

  function buildDraftSnapshot(phaseOverride = null) {
    const phase = phaseOverride || state.phase;
    const answersMap = {};
    for (const q of state.questions) {
      const a = state.answers[q._key] || {};
      answersMap[q.questionId] = {
        userAnswer: String(a.userAnswer ?? ''),
        flagged: Boolean(a.flagged),
        score: a.score === undefined ? null : a.score,
        myError: String(a.myError ?? ''),
        errorReason: String(a.errorReason ?? ''),
      };
    }
    const elapsedMs = phase === 'grading' && state.durationSec > 0 ? state.durationSec * 1000 : computeElapsedMs();
    return {
      attemptId: state.attemptId,
      draftVersion: state.draftVersion,
      phase,
      title: state.config.title,
      courseIds: state.config.courseIds,
      deckIds: state.config.deckIds,
      timeLimitMin: state.config.timeLimitMin,
      mode: state.config.mode,
      startedAt: state.startedAt,
      deadlineAt: state.deadlineAt,
      deadlineMs: state.deadlineMs,
      currentIndex: state.currentIndex,
      elapsedMs,
      durationSec: Math.max(0, Math.round(elapsedMs / 1000)),
      answers: answersMap,
      writebackOptions: {
        exportWrongToMistakes: Boolean(state.exportWrongToMistakes),
        updateFsrs: Boolean(state.updateFsrs),
      },
      questions: state.questions.map((q) => {
        if (phase === 'running') {
          return {
            questionId: q.questionId,
            cardId: q.cardId,
            mistakeId: q.mistakeId || null,
            courseId: q.courseId || null,
            course: q.course || '',
            topic: q.topic || '',
            cardType: q.cardType || 'basic',
            front: q.front,
            tags: q.tags || [],
            fromMistake: Boolean(q.fromMistake),
          };
        }
        return { ...q };
      }),
      savedAt: new Date().toISOString(),
    };
  }

  function draftContent(snapshot) {
    return JSON.stringify([snapshot.phase, snapshot.currentIndex, snapshot.answers, snapshot.writebackOptions]);
  }

  function persistLocalBackup(phaseOverride = null) {
    if (!state.attemptId || !['running', 'grading'].includes(state.phase)) return;
    const snapshot = buildDraftSnapshot(phaseOverride);
    writeLocalBackup({ ...snapshot, dirty: draftContent(snapshot) !== savedContent });
  }

  function markConflict(details = {}) {
    state.saveStatus = 'conflict';
    state.conflictInfo = details;
    clearSaveDebounce();
    if (!disposed && container.isConnected) render();
  }

  function restoreDraft(serverDraft, serverNow) {
    const own = readLocalBackup(true);
    // A fresh tab must never adopt an older window's pending edits as its own.
    // The shared snapshot remains a fallback when the server is unavailable.
    const local = own?.attemptId === serverDraft.attemptId ? own : null;
    const pending = local?.dirty && local.attemptId === serverDraft.attemptId;
    hydrateDraft(serverDraft, serverNow, { restored: true, deferBackup: true });
    if (pending && draftContent(local) !== savedContent) {
      // Questions, phase and deadline always come from the server.
      hydrateDraft({
        ...serverDraft, answers: local.answers, currentIndex: local.currentIndex,
        writebackOptions: local.writebackOptions, draftVersion: local.draftVersion,
      }, serverNow, { restored: true, deferBackup: true, unsaved: true });
      if (local.draftVersion !== serverDraft.draftVersion) {
        markConflict({ latestDraft: serverDraft, serverNow, serverVersion: serverDraft.draftVersion,
          error: '已保留本页未同步的答案。请先导出本地备份，再载入其他窗口保存的内容。' });
      } else {
        state.saveStatus = 'error';
        state.saveError = '已从本机恢复未同步答案，点击重试保存';
      }
    }
    persistLocalBackup();
  }

  function getSaveStatusDisplay() {
    switch (state.saveStatus) {
      case 'saving':
        return { cls: 'saving', text: '保存中…', clickable: false };
      case 'saved':
        return { cls: 'saved', text: '已保存', clickable: false };
      case 'error':
        return { cls: 'error', text: '未保存，点此重试', clickable: true };
      case 'conflict':
        return { cls: 'conflict', text: '草稿版本冲突', clickable: false };
      default:
        return { cls: '', text: '草稿就绪', clickable: false };
    }
  }

  function updateSaveStatusDom() {
    const el = container.querySelector('#exam-save-status');
    if (!el) return;
    const info = getSaveStatusDisplay();
    el.className = `exam-save-pill ${info.cls}`.trim();
    el.textContent = info.text;
    el.disabled = !info.clickable;
    el.setAttribute('aria-label', info.text);
    if (state.saveStatus === 'error' && state.saveError) {
      el.title = `保存失败：${state.saveError}，点击重试`;
    } else if (state.lastSavedAt) {
      el.title = `版本 v${state.draftVersion} · 上次保存 ${formatShortDate(state.lastSavedAt)}`;
    } else {
      el.title = info.text;
    }
  }

  function updateRunningCountsDom() {
    const answeredCount = state.questions.filter((item) => isNonBlankAnswer(state.answers[item._key]?.userAnswer)).length;
    const badge = container.querySelector('#exam-answered-badge');
    if (badge) {
      badge.textContent = `已作答 ${answeredCount} / ${state.questions.length}`;
      badge.setAttribute('aria-label', `已作答 ${answeredCount} 题，共 ${state.questions.length} 题`);
    }
    const q = state.questions[state.currentIndex];
    if (q) {
      const pill = container.querySelector(`[data-q-jump="${state.currentIndex}"]`);
      if (pill) {
        const isAns = isNonBlankAnswer(state.answers[q._key]?.userAnswer);
        pill.classList.toggle('answered', isAns);
        pill.setAttribute(
          'aria-label',
          `第 ${state.currentIndex + 1} 题${isAns ? '，已作答' : '，未作答'}${state.answers[q._key]?.flagged ? '，已标记' : ''}`
        );
      }
    }
  }

  function updateTimerDom() {
    const el = container.querySelector('#exam-countdown');
    if (!el) return;
    el.textContent = formatCountdownMMSS(state.remainingSec);
    el.classList.toggle('warn', state.remainingSec <= 180 && state.remainingSec > 60);
    el.classList.toggle('danger', state.remainingSec <= 60);
  }

  function startCountdownLoop() {
    stopTimer();
    if (state.phase !== 'running') return;
    state.remainingSec = computeRemainingSec();
    if (state.remainingSec <= 0) {
      handleDeadlineExpired();
      return;
    }
    state.timerId = window.setInterval(() => {
      if (disposed || state.phase !== 'running') {
        stopTimer();
        return;
      }
      state.remainingSec = computeRemainingSec();
      updateTimerDom();
      if (state.remainingSec <= 0) {
        stopTimer();
        handleDeadlineExpired();
      }
    }, 500);
  }

  async function handleDeadlineExpired() {
    if (state.phase !== 'running' || state.enteringGrading) return;
    stopTimer();
    state.remainingSec = 0;
    state.expired = true;
    ctx.toast('⏰ 模拟考截止时间已到！已自动进入待判分环节（不会自动给 0 分或写错题）', 'warning', {
      durationMs: 4600,
    });
    await enterGrading({ fromTimeout: true });
  }

  function hydrateDraft(draft, serverNow = null, { restored = false, deferBackup = false, unsaved = false } = {}) {
    syncServerClock(serverNow);
    const qs = normalizeQuestions(draft);
    state.attemptId = draft.attemptId || draft.id;
    state.draftVersion = Number(draft.draftVersion || 1);
    state.startedAt = draft.startedAt || draft.createdAt || new Date().toISOString();
    state.deadlineAt = draft.deadlineAt || null;
    const parsedDeadline = Number(draft.deadlineMs) || (draft.deadlineAt ? Date.parse(draft.deadlineAt) : 0);
    if (parsedDeadline && Number.isFinite(parsedDeadline)) {
      state.deadlineMs = parsedDeadline;
    } else {
      const limitSec = Number(draft.remainingSec ?? Number(draft.timeLimitMin || 20) * 60);
      state.deadlineMs = nowServerMs() + Math.max(0, limitSec) * 1000;
    }
    state.config = {
      ...state.config,
      title: draft.title || state.config.title,
      courseIds: Array.isArray(draft.courseIds) ? draft.courseIds : state.config.courseIds,
      deckIds: Array.isArray(draft.deckIds) ? draft.deckIds : state.config.deckIds,
      count: qs.length || state.config.count,
      timeLimitMin: Number(draft.timeLimitMin || state.config.timeLimitMin || 20),
      mode: draft.mode || state.config.mode,
      includeMistakes: draft.includeMistakes !== undefined ? Boolean(draft.includeMistakes) : state.config.includeMistakes,
    };
    state.questions = qs;
    state.answers = Object.create(null);
    const rawAnswers = draft.answers && typeof draft.answers === 'object' ? draft.answers : {};
    for (const q of state.questions) {
      const existing = rawAnswers[q.questionId] || {};
      state.answers[q._key] = {
        userAnswer: String(existing.userAnswer ?? ''),
        flagged: Boolean(existing.flagged),
        score: existing.score === 0 || existing.score === 0.5 || existing.score === 1 ? existing.score : null,
        myError: String(existing.myError ?? ''),
        errorReason: String(existing.errorReason ?? ''),
      };
    }
    state.currentIndex = Math.max(0, Math.min(Math.max(0, qs.length - 1), Number(draft.currentIndex || 0)));
    state.elapsedMs = Number(draft.elapsedMs || 0);
    state.durationSec = Math.max(
      0,
      Math.round(Number(draft.durationSec ?? (state.elapsedMs ? state.elapsedMs / 1000 : 0)))
    );
    state.exportWrongToMistakes = draft.writebackOptions?.exportWrongToMistakes !== false;
    state.updateFsrs = draft.writebackOptions?.updateFsrs !== false;
    state.expired = Boolean(draft.expired);
    state.remainingSec = computeRemainingSec();
    state.phase = draft.phase === 'grading' || state.expired || state.remainingSec <= 0 ? 'grading' : 'running';
    if (state.phase === 'grading' && state.durationSec <= 0) {
      state.durationSec = Math.max(1, Math.round(computeElapsedMs() / 1000));
    }
    state.saveStatus = 'saved';
    state.saveError = '';
    state.lastSavedAt = draft.savedAt || draft.updatedAt || new Date().toISOString();
    state.conflictInfo = null;
    state.submitError = '';
    state.submitConflict = null;
    state.restoredFromDraft = restored;
    state.serverActiveDraft = null;

    if (!unsaved) savedContent = draftContent(buildDraftSnapshot());
    if (!deferBackup) persistLocalBackup();
    if (state.phase === 'running') {
      startCountdownLoop();
    } else {
      stopTimer();
    }
  }

  function scheduleDraftSave(delayMs = 350) {
    if (!state.attemptId || (state.phase !== 'running' && state.phase !== 'grading')) return;
    persistLocalBackup();
    if (state.saveStatus === 'conflict') return;
    state.saveStatus = 'saving';
    updateSaveStatusDom();
    clearSaveDebounce();
    saveDebounceId = window.setTimeout(() => {
      saveDebounceId = null;
      flushDraft();
    }, delayMs);
  }

  async function flushDraft({ phase = null, keepalive = false } = {}) {
    if (!state.attemptId || !['running', 'grading'].includes(state.phase)) return false;
    clearSaveDebounce();
    if (state.conflictInfo) return false;
    persistLocalBackup(phase);
    while (saveInFlight) await saveInFlight;
    if (state.conflictInfo || !state.attemptId || disposed && !keepalive) return false;
    const targetPhase = phase || state.phase;
    const snapshot = buildDraftSnapshot(targetPhase);
    const content = draftContent(snapshot);
    if (content === savedContent) {
      state.saveStatus = 'saved';
      if (!disposed) updateSaveStatusDom();
      return true;
    }
    state.saveStatus = 'saving';
    if (!disposed) updateSaveStatusDom();

    const run = (async () => {
      try {
        const res = await ctx.api('/api/exam/draft', {
          method: 'PUT',
          keepalive,
          body: {
            attemptId: snapshot.attemptId,
            draftVersion: state.draftVersion,
            phase: targetPhase,
            currentIndex: snapshot.currentIndex,
            elapsedMs: snapshot.elapsedMs,
            durationSec: snapshot.durationSec,
            answers: snapshot.answers,
            writebackOptions: snapshot.writebackOptions,
          },
        });
        if (state.attemptId !== snapshot.attemptId) return false;
        const editedDuringSave = draftContent(buildDraftSnapshot(targetPhase)) !== content;
        savedContent = content;
        syncServerClock(res?.serverNow);
        const srvDraft = res?.draft || null;
        state.draftVersion = Number(res?.draftVersion ?? srvDraft?.draftVersion ?? state.draftVersion + 1);
        state.lastSavedAt = res?.savedAt || srvDraft?.savedAt || new Date().toISOString();
        state.saveStatus = editedDuringSave ? 'saving' : 'saved';
        state.saveError = '';
        state.conflictInfo = null;

        if (srvDraft) {
          const prevPhase = state.phase;
          if (srvDraft.phase === 'grading' && prevPhase === 'running') {
            const live = buildDraftSnapshot();
            hydrateDraft(editedDuringSave ? { ...srvDraft, answers: live.answers, currentIndex: live.currentIndex } : srvDraft,
              res?.serverNow, { restored: state.restoredFromDraft, unsaved: editedDuringSave });
            if (!disposed && container.isConnected) render();
          } else if (srvDraft.phase === 'grading' && Array.isArray(srvDraft.questions)) {
            const incomingQs = normalizeQuestions(srvDraft);
            if (incomingQs.length === state.questions.length) {
              state.questions = incomingQs;
            }
          }
        }
        if (!disposed) persistLocalBackup();
        if (!disposed) updateSaveStatusDom();
        return true;
      } catch (err) {
        if (err.status === 409) {
          markConflict({ ...err.data, error: err.message });
          return false;
        }
        state.saveStatus = 'error';
        state.saveError = err.message || '保存失败';
        if (!disposed) updateSaveStatusDom();
        return false;
      } finally {
        saveInFlight = null;
      }
    })();

    saveInFlight = run;
    return run;
  }

  async function loadHistory() {
    try {
      const res = await ctx.api('/api/exam/history');
      state.history = normalizeHistory(res);
    } catch (_) {
      state.history = ctx.store.bootstrap?.examHistory || [];
    }
  }

  async function fetchActiveServerDraft() {
    try {
      const res = await ctx.api('/api/exam/draft');
      syncServerClock(res?.serverNow);
      if (res?.hasDraft && res?.draft) {
        return { draft: res.draft, serverNow: res.serverNow };
      }
      return { draft: null, serverNow: res?.serverNow };
    } catch (_) {
      return { draft: null, serverNow: null, failed: true };
    }
  }

  function exportCurrentDraft(draftObj = null) {
    const payload = draftObj || buildDraftSnapshot();
    const id = payload?.attemptId || payload?.id || 'draft';
    downloadJson(`exam-draft-${id}.json`, payload);
    ctx.toast('已导出答卷草稿 JSON', 'success');
  }

  async function abandonDraft(attemptId = state.attemptId) {
    clearSaveDebounce();
    while (saveInFlight) await saveInFlight;
    if (state.conflictInfo) throw new Error('请先载入最新草稿');
    const draftVersion = state.serverActiveDraft?.draftVersion ?? state.draftVersion;
    await ctx.api('/api/exam/draft', { method: 'DELETE', body: { attemptId, draftVersion } });
    stopTimer();
    clearLocalBackup();
    state.attemptId = null;
    state.draftVersion = 0;
    state.questions = [];
    state.answers = Object.create(null);
    state.conflictInfo = null;
    state.submitConflict = null;
    state.submitError = '';
    state.saveStatus = 'idle';
    state.serverActiveDraft = null;
    state.restoredFromDraft = false;
    state.phase = 'setup';
    ctx.refreshBootstrap({ silent: true }).catch(() => {});
  }

  function openAbandonConfirmModal({ attemptId = state.attemptId, onAbandoned = null, title = '确认放弃当前答卷草稿？' } = {}) {
    ctx.openModal({
      title: `⚠️ ${title}`,
      bodyHtml: `
        <p style="margin:0;">放弃后将清空本次未提交的作答与判分草稿，<strong>不会计入历史成绩、错题本或 FSRS 进度</strong>。</p>
        <p class="section-sub" style="margin:0;">如需留存当前草稿，建议先点击「导出草稿」。</p>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary btn-sm" id="btn-abandon-export">📤 先导出草稿</button>
        <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
        <button type="button" class="btn btn-danger" id="btn-exam-confirm-abandon">确认放弃草稿</button>
      `,
      onMount(modalEl, close) {
        modalEl.querySelector('#btn-abandon-export')?.addEventListener('click', () => {
          exportCurrentDraft(state.serverActiveDraft || null);
        });
        modalEl.querySelector('#btn-exam-confirm-abandon')?.addEventListener('click', async () => {
          const btn = modalEl.querySelector('#btn-exam-confirm-abandon');
          btn.disabled = true;
          try {
            await abandonDraft(attemptId);
            close();
            ctx.toast('已放弃未交卷草稿', 'info');
            if (typeof onAbandoned === 'function') await onAbandoned();
            else render();
          } catch (err) {
            if (err.status === 409 && state.attemptId) {
              close();
              markConflict({ ...err.data, error: err.message });
              return;
            }
            if (err.status === 409 && err.data?.serverVersion) {
              const fresh = await fetchActiveServerDraft();
              if (fresh.draft) state.serverActiveDraft = fresh.draft;
            }
            ctx.toast(`放弃草稿失败：${err.message}`, 'error');
            btn.disabled = false;
          }
        });
      },
    });
  }

  async function startExam({ skipDraftCheck = false } = {}) {
    if (state.starting) return;
    if (!skipDraftCheck && state.serverActiveDraft) {
      openAbandonConfirmModal({
        attemptId: state.serverActiveDraft.attemptId || state.serverActiveDraft.id,
        title: '检测到未完成草稿，是否放弃并重开新卷？',
        onAbandoned: () => startExam({ skipDraftCheck: true }),
      });
      return;
    }
    state.starting = true;
    try {
      const payload = {
        title: state.config.title.trim() || undefined,
        courseIds: state.config.courseIds.length > 0 ? state.config.courseIds : undefined,
        deckIds: state.config.deckIds.length > 0 ? state.config.deckIds : undefined,
        includeMistakes: state.config.includeMistakes,
        count: Number(state.config.count),
        timeLimitMin: Number(state.config.timeLimitMin),
        mode: state.config.mode,
      };
      const res = await ctx.api('/api/exam/generate', { method: 'POST', body: payload });
      if (disposed || !container.isConnected) return;
      const draft = res?.draft || res?.exam || res;
      const qs = normalizeQuestions(draft);
      if (qs.length === 0) {
        ctx.toast('当前筛选范围内没有足够题目，请放宽课程/牌组限制或先添加闪卡', 'warning');
        return;
      }

      hydrateDraft(draft, res?.serverNow, { restored: false });
      ctx.refreshBootstrap({ silent: true }).catch(() => {});
      render();
    } catch (err) {
      ctx.toast(`生成试卷失败：${err.message}`, 'error');
    } finally {
      state.starting = false;
    }
  }

  async function enterGrading({ fromTimeout = false } = {}) {
    if (state.enteringGrading || state.conflictInfo) return;
    state.enteringGrading = true;
    stopTimer();
    clearSaveDebounce();
    state.durationSec = Math.min(
      Math.max(1, Number(state.config.timeLimitMin || 20) * 60),
      Math.max(1, Math.round(computeElapsedMs() / 1000))
    );
    try {
      // Ask server to transition to grading so standard back/steps are revealed safely.
      await flushDraft({ phase: 'grading' });
      if (state.phase === 'running' && state.saveStatus !== 'conflict') {
        const fetched = await fetchActiveServerDraft();
        if (fetched.draft && fetched.draft.phase === 'grading') {
          hydrateDraft(fetched.draft, fetched.serverNow, { restored: state.restoredFromDraft });
        } else {
          state.phase = 'grading';
          persistLocalBackup('grading');
        }
      }
      if (!disposed && container.isConnected) {
        render();
        if (fromTimeout) {
          updateSaveStatusDom();
        }
      }
    } finally {
      state.enteringGrading = false;
    }
  }

  function openPreSubmitSummaryModal() {
    if (state.conflictInfo) return;
    const blankIndices = [];
    const flaggedIndices = [];
    state.questions.forEach((q, idx) => {
      const a = state.answers[q._key];
      if (!isNonBlankAnswer(a?.userAnswer)) blankIndices.push(idx);
      if (a?.flagged) flaggedIndices.push(idx);
    });
    const answeredCount = state.questions.length - blankIndices.length;

    const bodyHtml = `
      <div style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <span class="badge badge-accent mono-num">已作答 ${answeredCount} / ${state.questions.length} 题</span>
          <span class="badge ${blankIndices.length ? 'badge-warning' : 'badge-success'} mono-num">空题 ${blankIndices.length} 题</span>
          <span class="badge ${flaggedIndices.length ? 'badge-warning' : 'badge-subtle'} mono-num">标记待复查 ${flaggedIndices.length} 题</span>
        </div>
        ${
          blankIndices.length > 0
            ? `<div>
                <div style="font-size:12.5px;font-weight:600;color:var(--warning);">未填写作答的题号（点击可跳回补答）：</div>
                <div class="exam-summary-chips">
                  ${blankIndices.map((idx) => `<button type="button" class="chip-btn warn" data-summary-jump="${idx}">第 ${idx + 1} 题</button>`).join('')}
                </div>
               </div>`
            : `<p class="section-sub" style="margin:0;">全部题目均已作答。</p>`
        }
        ${
          flaggedIndices.length > 0
            ? `<div>
                <div style="font-size:12.5px;font-weight:600;color:var(--accent);">已标记待复查的题号（点击可跳回检查）：</div>
                <div class="exam-summary-chips">
                  ${flaggedIndices.map((idx) => `<button type="button" class="chip-btn" data-summary-jump="${idx}">🚩 第 ${idx + 1} 题</button>`).join('')}
                </div>
               </div>`
            : ''
        }
        <p class="section-sub" style="margin:0;">进入判分后将停止计时并展示标准解析；此时不会自动判零分，也不会自动写入错题本。</p>
      </div>
    `;

    ctx.openModal({
      title: '📋 交卷前检查',
      bodyHtml,
      footerHtml: `
        <button type="button" class="btn btn-ghost" data-modal-close>返回继续检查</button>
        <button type="button" class="btn btn-primary" id="btn-exam-confirm-grade">确认交卷进入判分</button>
      `,
      onMount(modalEl, close) {
        modalEl.querySelectorAll('[data-summary-jump]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.summaryJump);
            close();
            if (idx !== state.currentIndex) {
              state.currentIndex = idx;
              flushDraft();
            }
            renderRunning();
            container.querySelector('#exam-q-answer')?.focus();
          });
        });
        modalEl.querySelector('#btn-exam-confirm-grade')?.addEventListener('click', async () => {
          close();
          await enterGrading();
        });
      },
    });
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

  function applySubmittedResult(res) {
    const finalSummary = computeGradeSummary();
    const rec = res?.examRecord || res?.exam || res?.record || {};
    const topicLosses = new Map();
    const redoCandidates = [];
    for (const q of state.questions) {
      const a = state.answers[q._key] || {};
      const sc = a.score === null ? 0 : Number(a.score);
      const loss = 1 - sc;
      if (loss > 0) {
        const t = q.topic || (q.tags || [])[0] || q.course || '综合考点';
        topicLosses.set(t, (topicLosses.get(t) || 0) + loss);
        redoCandidates.push({
          topic: t,
          front: q.front,
          loss,
          cardId: q.cardId,
          courseId: q.courseId,
        });
      }
    }
    const topLossTopics = [...topicLosses.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([topic, lostPts]) => ({ topic, lostPts }));
    redoCandidates.sort((a, b) => b.loss - a.loss);
    const recommendedRedos = redoCandidates.slice(0, 2);

    state.lastResult = {
      ...finalSummary,
      correct: rec.correctCount ?? finalSummary.correct,
      partial: rec.partialCount ?? finalSummary.partial,
      wrong: rec.wrongCount ?? finalSummary.wrong,
      score: rec.score ?? res?.score ?? finalSummary.scorePct,
      exportedMistakes:
        res?.exportedMistakes ??
        rec.exportedMistakes ??
        (state.exportWrongToMistakes ? finalSummary.wrong + finalSummary.partial : 0),
      durationSec: rec.durationSec ?? state.durationSec,
      title: rec.title || state.config.title,
      idempotentReplay: Boolean(res?.idempotentReplay),
      topLossTopics,
      recommendedRedos,
    };
    clearLocalBackup();
    state.attemptId = null;
    state.draftVersion = 0;
    state.conflictInfo = null;
    state.submitError = '';
    state.submitConflict = null;
    state.serverActiveDraft = null;
    state.phase = 'result';
  }

  async function submitExam({ skipUngradedConfirm = false } = {}) {
    if (state.submitting || state.conflictInfo) return;
    const summary = computeGradeSummary();
    if (!skipUngradedConfirm && summary.graded < summary.total) {
      const ok = window.confirm(`还有 ${summary.total - summary.graded} 道题未判分，未判分题将按「0 分（不会）」计算，确定提交吗？`);
      if (!ok) return;
    }

    state.submitting = true;
    state.submitError = '';
    state.submitConflict = null;
    renderGrading();

    try {
      // Serialize outstanding edits before taking the version used for submission.
      if (!(await flushDraft()) || disposed || state.conflictInfo) return;
      const answersPayload = state.questions.map((q) => {
        const a = state.answers[q._key] || {};
        return {
          questionId: q.questionId,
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
          errorReason: a.errorReason || undefined,
        };
      });

      const res = await ctx.api('/api/exam/submit', {
        method: 'POST',
        body: {
          attemptId: state.attemptId,
          draftVersion: state.draftVersion,
          title: state.config.title.trim() || `AI 期末模拟考 · ${todayStr}`,
          courseIds: state.config.courseIds,
          durationSec: state.durationSec,
          answers: answersPayload,
          exportWrongToMistakes: state.exportWrongToMistakes,
          updateFsrs: state.updateFsrs,
        },
      });

      applySubmittedResult(res);

      ctx.toast(
        state.lastResult.idempotentReplay
          ? `✅ 已确认原提交成绩（幂等防重，未重复记账）：${state.lastResult.score} 分`
          : state.lastResult.exportedMistakes > 0
            ? `✅ 模拟考已提交！得分 ${state.lastResult.score} 分，已自动回流 ${state.lastResult.exportedMistakes} 道错题`
            : `✅ 模拟考已提交！得分 ${state.lastResult.score} 分`,
        'success',
        { durationMs: 4200 }
      );
      await ctx.refreshBootstrap({ silent: true }).catch(() => {});
      await loadHistory();
      if (!disposed && container.isConnected) render();
    } catch (err) {
      if (err.status === 409 && (err.code || err.data?.code)?.startsWith('DRAFT_')) {
        markConflict({ ...err.data, error: err.message });
      } else if (err.status === 409) {
        state.submitConflict = {
          error: err.message,
          code: err.code || err.data?.code || 'EXAM_SUBMIT_CONFLICT',
          existingSubmission: err.data?.existingSubmission || null,
          incomingSubmission: err.data?.incomingSubmission || null,
          existingResult: err.data?.existingResult || null,
        };
        ctx.toast('检测到提交内容冲突，已保留双方记录供核对', 'warning', { durationMs: 5000 });
      } else {
        state.submitError = err.message || '网络异常或服务未响应';
        ctx.toast(`提交失败，草稿已保留，可安全重试：${state.submitError}`, 'error', { durationMs: 5000 });
      }
      if (!disposed && container.isConnected) renderGrading();
    } finally {
      state.submitting = false;
      if (!disposed && container.isConnected && state.phase === 'grading') {
        renderGrading();
      }
    }
  }

  function renderConflictBannerHtml() {
    if (!state.conflictInfo) return '';
    const c = state.conflictInfo;
    return `
      <section class="status-banner status-banner-danger" id="exam-conflict-banner" role="alert">
        <div>
          <strong>⚠️ 检测到多窗口草稿冲突（服务端版本 v${escapeHtml(c.serverVersion ?? '?')} vs 当前 v${escapeHtml(c.clientVersion ?? state.draftVersion)}）</strong>
          <div style="color:var(--text-secondary);margin-top:2px;">${escapeHtml(c.error || '其他标签页已更新草稿，已暂停自动保存以防旧页面覆盖新内容。')}</div>
        </div>
        <div class="status-banner-actions">
          <button type="button" class="btn btn-primary btn-xs" id="btn-conflict-reload">载入最新草稿</button>
          <button type="button" class="btn btn-secondary btn-xs" id="btn-conflict-export">导出当前本地备份</button>
        </div>
      </section>
    `;
  }

  function bindConflictBannerEvents() {
    container.querySelector('#btn-conflict-reload')?.addEventListener('click', async () => {
      const fetched = await fetchActiveServerDraft();
      if (fetched.failed) {
        ctx.toast('暂时无法载入最新草稿，仍保留本地答案', 'warning');
        return;
      }
      if (fetched.draft) {
        hydrateDraft(fetched.draft, fetched.serverNow, { restored: true });
        ctx.toast(`已载入服务端最新草稿 (v${state.draftVersion})`, 'success');
      } else {
        clearLocalBackup();
        state.attemptId = null;
        state.conflictInfo = null;
        state.phase = 'setup';
        ctx.toast('该场模拟考已在其他窗口提交或放弃', 'info');
        await loadHistory();
      }
      render();
    });
    container.querySelector('#btn-conflict-export')?.addEventListener('click', () => {
      exportCurrentDraft();
    });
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
    const activeDraft = state.serverActiveDraft;
    const draftPhaseText = activeDraft?.phase === 'grading' ? '待判分' : '作答中';
    const draftRemaining = activeDraft?.phase === 'running'
      ? `剩余 ${formatCountdownMMSS(activeDraft.remainingSec ?? 0)}`
      : '已进入待判分';

    container.innerHTML = `
      <div class="view-stack">
        ${
          activeDraft
            ? `<section class="status-banner status-banner-info" id="exam-resume-banner">
                <div>
                  <strong>📝 检测到未完成答卷草稿：${escapeHtml(activeDraft.title || '限时模拟考')}</strong>
                  <div style="color:var(--text-secondary);margin-top:2px;">
                    状态：${draftPhaseText} · 第 ${Number(activeDraft.currentIndex || 0) + 1} / ${activeDraft.totalQuestions ?? activeDraft.questions?.length ?? '?'} 题 · ${draftRemaining}
                  </div>
                </div>
                <div class="status-banner-actions">
                  <button type="button" class="btn btn-primary btn-sm" id="btn-draft-resume">继续作答</button>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-draft-export-setup">导出草稿</button>
                  <button type="button" class="btn btn-danger btn-sm" id="btn-draft-abandon-setup">放弃重开</button>
                </div>
              </section>`
            : ''
        }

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

    container.querySelector('#btn-draft-resume')?.addEventListener('click', () => {
      if (state.serverActiveDraft) {
        restoreDraft(state.serverActiveDraft, null);
        render();
      }
    });
    container.querySelector('#btn-draft-export-setup')?.addEventListener('click', () => {
      exportCurrentDraft(state.serverActiveDraft);
    });
    container.querySelector('#btn-draft-abandon-setup')?.addEventListener('click', () => {
      openAbandonConfirmModal({
        attemptId: state.serverActiveDraft?.attemptId || state.serverActiveDraft?.id,
      });
    });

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

    container.querySelector('#btn-exam-start')?.addEventListener('click', () => startExam());
  }

  function renderRunning() {
    const q = state.questions[state.currentIndex];
    if (!q) {
      state.phase = 'setup';
      renderSetup();
      return;
    }
    const ans = state.answers[q._key];
    const answeredCount = state.questions.filter((item) => isNonBlankAnswer(state.answers[item._key]?.userAnswer)).length;
    const saveDisplay = getSaveStatusDisplay();
    state.remainingSec = computeRemainingSec();

    container.innerHTML = `
      <div class="view-stack" style="max-width:980px;margin:0 auto;">
        ${renderConflictBannerHtml()}

        ${
          state.restoredFromDraft
            ? `<section class="status-banner status-banner-info" id="exam-restored-banner">
                <div>
                  <strong>已恢复未交卷草稿</strong> · 场次 <code class="mono-num">${escapeHtml(state.attemptId || '')}</code> · ${state.saveStatus === 'saved' ? '已载入已保存的答案与计时' : '本地答案尚未同步，请确认保存状态'}
                </div>
                <div class="status-banner-actions">
                  <button type="button" class="btn btn-secondary btn-xs" id="btn-exam-export-draft">📤 导出草稿</button>
                  <button type="button" class="btn btn-ghost btn-xs" id="btn-exam-abandon" ${state.conflictInfo ? 'disabled' : ''}>放弃重开</button>
                </div>
              </section>`
            : ''
        }

        <div class="exam-sticky-bar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <strong>${escapeHtml(state.config.title)}</strong>
            <span class="badge badge-subtle mono-num" id="exam-progress-badge">第 ${state.currentIndex + 1} / ${state.questions.length} 题</span>
            <span class="badge badge-accent mono-num" id="exam-answered-badge">已作答 ${answeredCount} / ${state.questions.length}</span>
            <button type="button" id="exam-save-status" class="exam-save-pill ${saveDisplay.cls}" ${saveDisplay.clickable ? '' : 'disabled'}>${escapeHtml(saveDisplay.text)}</button>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span id="exam-countdown" class="exam-timer mono-num" aria-label="剩余时间">${formatCountdownMMSS(state.remainingSec)}</span>
            ${
              !state.restoredFromDraft
                ? `<button type="button" class="btn btn-ghost btn-xs" id="btn-exam-export-draft" title="导出当前作答草稿">导出草稿</button>
                   <button type="button" class="btn btn-ghost btn-xs" id="btn-exam-abandon" ${state.conflictInfo ? 'disabled' : ''} title="放弃当前草稿并返回组卷">放弃重开</button>`
                : ''
            }
            <button type="button" class="btn btn-primary btn-sm" id="btn-exam-finish" ${state.conflictInfo ? 'disabled' : ''}>交卷进入判分</button>
          </div>
        </div>

        <section class="panel panel-tight">
          <div class="q-nav-grid" role="navigation" aria-label="题号导航">
            ${state.questions
              .map((item, idx) => {
                const a = state.answers[item._key];
                const isAns = isNonBlankAnswer(a?.userAnswer);
                const cls = [
                  'q-pill',
                  'mono-num',
                  idx === state.currentIndex ? 'current' : '',
                  isAns ? 'answered' : '',
                  a?.flagged ? 'flagged' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                const label = `第 ${idx + 1} 题${isAns ? '，已作答' : '，未作答'}${a?.flagged ? '，已标记' : ''}`;
                return `<button type="button" class="${cls}" data-q-jump="${idx}" aria-label="${escapeHtml(label)}" aria-current="${idx === state.currentIndex ? 'step' : 'false'}">${idx + 1}</button>`;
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
            <button type="button" class="chip-btn warn ${ans.flagged ? 'active' : ''}" id="btn-q-flag" aria-pressed="${ans.flagged ? 'true' : 'false'}">
              🚩 ${ans.flagged ? '已标记待复查' : '标记待复查'}
            </button>
          </div>

          <div id="exam-q-front" class="fc-front"></div>

          <label class="field-label">
            <span>你的作答 / 推导草稿（闭卷模式，交卷进入判分后可对照标准解析自评）</span>
            <textarea id="exam-q-answer" class="input" style="min-height:145px;" placeholder="在此写下你的核心公式、关键步骤或结论要点…">${escapeHtml(ans.userAnswer)}</textarea>
          </label>

          <div style="display:flex;justify-content:space-between;align-items:center;padding-top:6px;">
            <button type="button" class="btn btn-ghost" id="btn-q-prev" ${state.currentIndex === 0 ? 'disabled' : ''}>← 上一题</button>
            ${
              state.currentIndex < state.questions.length - 1
                ? `<button type="button" class="btn btn-primary" id="btn-q-next">下一题 →</button>`
                : `<button type="button" class="btn btn-success" id="btn-q-finish-last" ${state.conflictInfo ? 'disabled' : ''}>完成并交卷判分 ✓</button>`
            }
          </div>
        </article>
      </div>
    `;

    mountRichContent(container.querySelector('#exam-q-front'), q.front, { clozeMode: 'exam' });
    updateTimerDom();
    updateSaveStatusDom();
    bindConflictBannerEvents();

    const answerInput = container.querySelector('#exam-q-answer');
    const handleAnswerMutate = () => {
      ans.userAnswer = answerInput.value;
      updateRunningCountsDom();
      scheduleDraftSave(350);
    };
    answerInput?.addEventListener('input', handleAnswerMutate);
    answerInput?.addEventListener('change', handleAnswerMutate);
    answerInput?.addEventListener('paste', () => {
      window.setTimeout(handleAnswerMutate, 0);
    });

    container.querySelector('#exam-save-status')?.addEventListener('click', () => {
      if (state.saveStatus === 'error') flushDraft();
    });

    container.querySelector('#btn-exam-export-draft')?.addEventListener('click', () => exportCurrentDraft());
    container.querySelector('#btn-exam-abandon')?.addEventListener('click', () => openAbandonConfirmModal());

    container.querySelector('#btn-q-flag')?.addEventListener('click', () => {
      ans.flagged = !ans.flagged;
      const btn = container.querySelector('#btn-q-flag');
      if (btn) {
        btn.classList.toggle('active', ans.flagged);
        btn.setAttribute('aria-pressed', String(ans.flagged));
        btn.textContent = ans.flagged ? '🚩 已标记待复查' : '🚩 标记待复查';
      }
      const pill = container.querySelector(`[data-q-jump="${state.currentIndex}"]`);
      if (pill) pill.classList.toggle('flagged', ans.flagged);
      updateRunningCountsDom();
      flushDraft();
    });

    const switchQuestion = (nextIdx) => {
      const clamped = Math.max(0, Math.min(state.questions.length - 1, nextIdx));
      if (clamped === state.currentIndex) return;
      state.currentIndex = clamped;
      renderRunning();
      flushDraft();
    };

    container.querySelectorAll('[data-q-jump]').forEach((btn) => {
      btn.addEventListener('click', () => switchQuestion(Number(btn.dataset.qJump)));
    });
    container.querySelector('#btn-q-prev')?.addEventListener('click', () => switchQuestion(state.currentIndex - 1));
    container.querySelector('#btn-q-next')?.addEventListener('click', () => switchQuestion(state.currentIndex + 1));

    container.querySelector('#btn-exam-finish')?.addEventListener('click', openPreSubmitSummaryModal);
    container.querySelector('#btn-q-finish-last')?.addEventListener('click', openPreSubmitSummaryModal);
  }

  function renderGrading() {
    const sum = computeGradeSummary();
    const saveDisplay = getSaveStatusDisplay();
    const sc = state.submitConflict;

    container.innerHTML = `
      <div class="view-stack" style="max-width:1040px;margin:0 auto;">
        ${renderConflictBannerHtml()}

        ${
          state.expired
            ? `<section class="status-banner status-banner-warn" id="exam-expired-banner">
                <div>
                  <strong>⏰ 考试已到截止时间，已自动进入待判分阶段</strong>
                  <div style="color:var(--text-secondary);margin-top:2px;">系统不会自动给未判题目赋 0 分，也不会提前写入错题本。请逐题对照解析自评后再提交。</div>
                </div>
              </section>`
            : ''
        }

        ${
          state.submitError
            ? `<section class="status-banner status-banner-danger" id="exam-submit-error-banner" role="alert">
                <div>
                  <strong>⚠️ 交卷提交失败：${escapeHtml(state.submitError)}</strong>
                  <div style="color:var(--text-secondary);margin-top:2px;">你的作答与判分草稿已完整保留，重试提交受幂等保护，不会重复记分或重复写错题。</div>
                </div>
                <div class="status-banner-actions">
                  <button type="button" class="btn btn-primary btn-xs" id="btn-grade-retry-submit" ${state.submitting || state.conflictInfo ? 'disabled' : ''}>立即重试提交</button>
                  <button type="button" class="btn btn-secondary btn-xs" id="btn-grade-export-on-err">导出草稿备份</button>
                </div>
              </section>`
            : ''
        }

        ${
          sc
            ? `<section class="status-banner status-banner-danger" id="exam-submit-conflict-banner" role="alert">
                <div>
                  <strong>⚠️ 交卷内容冲突 (HTTP 409)</strong>
                  <div style="color:var(--text-secondary);margin-top:2px;">${escapeHtml(sc.error || '同场考试已提交过不同内容的答卷，系统已保留两边信息以防覆盖。')}</div>
                  ${
                    sc.existingResult?.examRecord
                      ? `<div class="mono-num" style="margin-top:4px;font-size:12px;">已存成绩：${escapeHtml(sc.existingResult.examRecord.score)} 分 · 完成于 ${formatShortDate(sc.existingResult.examRecord.finishedAt)}</div>`
                      : ''
                  }
                </div>
                <div class="status-banner-actions">
                  ${sc.existingResult ? `<button type="button" class="btn btn-primary btn-xs" id="btn-conflict-view-existing">查看已提交成绩</button>` : ''}
                  <button type="button" class="btn btn-secondary btn-xs" id="btn-conflict-export-local">导出当前本地副本</button>
                </div>
              </section>`
            : ''
        }

        <div class="exam-sticky-bar">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>📋 对照标准答案自评判分</strong>
              <button type="button" id="exam-save-status" class="exam-save-pill ${saveDisplay.cls}" ${saveDisplay.clickable ? '' : 'disabled'}>${escapeHtml(saveDisplay.text)}</button>
            </div>
            <div style="font-size:12px;color:var(--text-secondary);">
              已判 <span class="mono-num">${sum.graded}/${sum.total}</span> ·
              实时得分 <strong class="mono-num" style="color:var(--accent);">${sum.scorePct} 分</strong> ·
              用时 ${formatDuration(state.durationSec)}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <label class="toggle-inline" style="font-size:12.5px;">
              <input type="checkbox" id="gr-export-mistakes" ${state.exportWrongToMistakes ? 'checked' : ''} />
              <span>错题/半对一键写入错题本</span>
            </label>
            <label class="toggle-inline" style="font-size:12.5px;">
              <input type="checkbox" id="gr-update-fsrs" ${state.updateFsrs ? 'checked' : ''} />
              <span>同步更新 FSRS-5</span>
            </label>
            <button type="button" class="btn btn-ghost btn-xs" id="btn-grade-export">导出草稿</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-grade-submit" ${state.submitting || state.conflictInfo ? 'disabled' : ''}>${state.submitting ? '提交中…' : '✅ 提交成绩并保存'}</button>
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
                    <div class="rich-content" style="font-size:14px;">${renderRichContent(q.back || '（无背面解析）', { clozeMode: 'back' })}</div>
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

        <div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
          <button type="button" class="btn btn-ghost" id="btn-grade-cancel" ${state.conflictInfo ? 'disabled' : ''}>放弃本次作答</button>
          <button type="button" class="btn btn-primary btn-lg" id="btn-grade-submit-bottom" ${state.submitting || state.conflictInfo ? 'disabled' : ''}>${state.submitting ? '提交中…' : '✅ 提交模拟考并保存成绩'}</button>
        </div>
      </div>
    `;

    renderMath(container);
    updateSaveStatusDom();
    bindConflictBannerEvents();
    if (state.submitting) {
      container.querySelectorAll('input, [data-set-score], #btn-grade-cancel, #exam-save-status')
        .forEach(control => { control.disabled = true; });
    }

    container.querySelector('#exam-save-status')?.addEventListener('click', () => {
      if (state.saveStatus === 'error') flushDraft();
    });
    container.querySelector('#btn-grade-export')?.addEventListener('click', () => exportCurrentDraft());
    container.querySelector('#btn-grade-export-on-err')?.addEventListener('click', () => exportCurrentDraft());
    container.querySelector('#btn-grade-retry-submit')?.addEventListener('click', () => submitExam({ skipUngradedConfirm: true }));

    container.querySelector('#btn-conflict-view-existing')?.addEventListener('click', async () => {
      if (state.submitConflict?.existingResult) {
        applySubmittedResult(state.submitConflict.existingResult);
        await loadHistory();
        render();
      }
    });
    container.querySelector('#btn-conflict-export-local')?.addEventListener('click', () => {
      exportCurrentDraft({
        localDraft: buildDraftSnapshot('grading'),
        serverConflict: state.submitConflict,
      });
    });

    container.querySelector('#gr-export-mistakes')?.addEventListener('change', (e) => {
      state.exportWrongToMistakes = e.target.checked;
      flushDraft();
    });
    container.querySelector('#gr-update-fsrs')?.addEventListener('change', (e) => {
      state.updateFsrs = e.target.checked;
      flushDraft();
    });

    container.querySelectorAll('[data-set-score]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.setScore;
        state.answers[key].score = Number(btn.dataset.val);
        renderGrading();
        flushDraft();
      });
    });

    container.querySelectorAll('[data-err-note]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        state.answers[inp.dataset.errNote].myError = e.target.value;
        scheduleDraftSave(350);
      });
    });

    container.querySelector('#btn-grade-submit')?.addEventListener('click', () => submitExam());
    container.querySelector('#btn-grade-submit-bottom')?.addEventListener('click', () => submitExam());
    container.querySelector('#btn-grade-cancel')?.addEventListener('click', () => openAbandonConfirmModal());
  }

  function renderResult() {
    const r = state.lastResult;
    const score = Number(r?.score ?? 0);
    const tone = score >= 85 ? 'var(--success)' : score >= 65 ? 'var(--accent)' : 'var(--danger)';

    container.innerHTML = `
      <div class="view-stack">
        <section class="panel" style="text-align:center;padding:34px 24px;display:flex;flex-direction:column;align-items:center;gap:14px;">
          <span class="badge badge-accent">模拟考成绩报告${r?.idempotentReplay ? ' · 幂等确认' : ''}</span>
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

        ${
          (r?.topLossTopics?.length > 0 || r?.recommendedRedos?.length > 0)
            ? `<section class="panel" style="display:flex;flex-direction:column;gap:12px;">
                <div class="section-head">
                  <div>
                    <h3 class="section-title">🎯 优先抢分复盘（预计 ${Math.max(4, (r.recommendedRedos?.length || 1) * 3)} 分钟）</h3>
                    <p class="section-sub">优先呈现本场失分最多的知识点与最值得立即重做的 2 道题</p>
                  </div>
                </div>
                ${
                  r.topLossTopics?.length > 0
                    ? `<div style="display:flex;gap:8px;flex-wrap:wrap;">
                        ${r.topLossTopics.map((x) => `<span class="badge badge-danger">失分考点：${escapeHtml(x.topic)} (-${x.lostPts} 题分)</span>`).join('')}
                       </div>`
                    : ''
                }
                ${
                  r.recommendedRedos?.length > 0
                    ? `<div class="grid-2">
                        ${r.recommendedRedos
                          .map(
                            (item, i) => `<div class="grade-box" style="display:flex;flex-direction:column;gap:6px;">
                              <div class="grade-box-label">推荐重做 #${i + 1} · ${escapeHtml(item.topic)}（预计 3 分钟）</div>
                              <div class="rich-content" style="font-size:13.5px;">${renderRichContent(item.front, { clozeMode: 'exam' })}</div>
                              ${item.cardId ? `<button type="button" class="btn btn-subtle btn-xs" style="align-self:flex-start;" data-res-redo-card="${escapeHtml(item.cardId)}">立即去练此题 →</button>` : ''}
                            </div>`
                          )
                          .join('')}
                       </div>`
                    : ''
                }
              </section>`
            : ''
        }

        ${renderHistorySection()}
      </div>
    `;

    renderMath(container);
    container.querySelectorAll('[data-res-redo-card]').forEach((btn) => {
      btn.addEventListener('click', () => ctx.navigate('flashcards', { card: btn.dataset.resRedoCard, mode: 'cram' }));
    });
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

  const onVisibilityChange = () => {
    if (disposed) return;
    if (document.visibilityState === 'hidden') {
      if (state.phase === 'running' || state.phase === 'grading') {
        flushDraft({ keepalive: true });
      }
    } else if (document.visibilityState === 'visible' && state.phase === 'running') {
      state.remainingSec = computeRemainingSec();
      updateTimerDom();
      if (state.remainingSec <= 0) {
        handleDeadlineExpired();
      }
    }
  };

  const onPageHide = () => {
    if (state.phase === 'running' || state.phase === 'grading') {
      flushDraft({ keepalive: true });
    }
  };

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  const [draftRes] = await Promise.all([fetchActiveServerDraft(), loadHistory()]);
  if (disposed || !container.isConnected) return () => {};

  if (draftRes.draft && (draftRes.draft.phase === 'running' || draftRes.draft.phase === 'grading')) {
    if (params.view === 'setup') {
      state.serverActiveDraft = draftRes.draft;
    } else {
      restoreDraft(draftRes.draft, draftRes.serverNow);
      if (state.expired && state.phase === 'grading') {
        ctx.toast('⏰ 考试截止时间已到，已自动进入待判分环节（不会自动给 0 分或写错题）', 'warning', {
          durationMs: 4600,
        });
      }
    }
  } else if (draftRes.failed) {
    const localBackup = readLocalBackup(true) || readLocalBackup();
    if (localBackup) {
      hydrateDraft(localBackup, null, { restored: true, unsaved: true });
      state.saveStatus = 'error';
      state.saveError = '暂时无法连接服务，已从本地缓存恢复';
    }
  } else {
    // No active draft on server -> clean up stale local backup if any
    clearLocalBackup();
  }

  render();

  return () => {
    disposed = true;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    if (state.attemptId && (state.phase === 'running' || state.phase === 'grading')) {
      flushDraft({ keepalive: true });
    }
    clearSaveDebounce();
    stopTimer();
  };
}
