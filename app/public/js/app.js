import { escapeHtml } from './render.js';
import { mountDashboard } from './views/dashboard.js';
import { mountFlashcards } from './views/flashcards.js';
import { mountExam } from './views/exam.js';
import { mountMistakes } from './views/mistakes.js';
import { mountLibrary } from './views/library.js';

const THEMES = [
  { id: 'dark', label: '深色', full: '深色护眼' },
  { id: 'light', label: '亮色', full: '亮色清爽' },
  { id: 'paper', label: '纸感', full: '羊皮纸感' },
];

const VIEW_MAP = {
  dashboard: mountDashboard,
  flashcards: mountFlashcards,
  exam: mountExam,
  mistakes: mountMistakes,
  library: mountLibrary,
};

export const store = {
  bootstrap: {
    settings: {
      requestRetention: 0.9,
      maximumInterval: 365,
      dailyNewLimit: 25,
      enableFuzz: true,
      leechThreshold: 6,
      examCrunchMode: true,
      theme: 'dark',
      pomodoro: { focusMin: 25, shortBreakMin: 5, longBreakMin: 15, soundEnabled: true },
    },
    courses: [],
    decks: [],
    summary: {},
    heatmap: { days: [], forecast: [], streak: 0, longestStreak: 0 },
    retentionDist: [],
    libraryCounts: {},
  },
  health: null,
  route: 'dashboard',
  routeParams: {},
  cleanupView: null,
  keyHandler: null,
};

// ==========================================================================
// API Client
// ==========================================================================

export async function api(path, options = {}) {
  const opts = {
    method: options.method || 'GET',
    headers: { ...(options.headers || {}) },
  };
  if (options.keepalive) opts.keepalive = true;
  if (options.signal) opts.signal = options.signal;
  if (options.body !== undefined) {
    if (typeof options.body === 'string') {
      opts.body = options.body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(options.body);
    }
  }
  const res = await fetch(path, opts);
  const contentType = res.headers.get('content-type') || '';
  let data;
  if (contentType.includes('application/json')) {
    data = await res.json();
  } else {
    const text = await res.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: res.ok, text };
    }
  }
  if (!res.ok || data?.ok === false) {
    const msg = data?.error || data?.message || `请求失败 (${res.status})`;
    throw Object.assign(new Error(msg), { status: res.status, data, code: data?.code || null });
  }
  return data;
}

export async function apiDownload(url, fallbackFilename) {
  const res = await fetch(url);
  if (!res.ok) {
    let msg = `导出失败 (${res.status})`;
    try {
      const err = await res.json();
      if (err?.error) msg = err.error;
    } catch (_) {}
    throw Object.assign(new Error(msg), { status: res.status });
  }
  const blob = await res.blob();
  const disp = res.headers.get('content-disposition') || '';
  let filename = fallbackFilename || 'download.txt';
  const utfMatch = disp.match(/filename\*=UTF-8''([^;]+)/i);
  const plainMatch = disp.match(/filename="?([^";]+)"?/i);
  if (utfMatch) {
    try { filename = decodeURIComponent(utfMatch[1]); } catch (_) {}
  } else if (plainMatch) {
    filename = plainMatch[1];
  }
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
}

// ==========================================================================
// Toast & Modal Managers
// ==========================================================================

export function toast(message, type = 'info', options = {}) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;

  const msgSpan = document.createElement('span');
  msgSpan.textContent = String(message ?? '');
  el.appendChild(msgSpan);

  if (options.actionLabel && typeof options.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-subtle btn-xs';
    btn.textContent = options.actionLabel;
    btn.addEventListener('click', () => {
      options.onAction();
      el.remove();
    });
    el.appendChild(btn);
  }

  root.appendChild(el);
  const duration = options.durationMs ?? 3200;
  window.setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    window.setTimeout(() => el.remove(), 220);
  }, duration);
}

let activeModalClose = null;
let previousModalFocus = null;
let previousModalScrollY = 0;
let modalTrapHandler = null;

function getFocusableElements(root) {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => el.offsetParent !== null || el === document.activeElement);
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (modalTrapHandler) {
    root.removeEventListener('keydown', modalTrapHandler);
    modalTrapHandler = null;
  }
  root.classList.add('hidden');
  root.setAttribute('aria-hidden', 'true');
  root.innerHTML = '';
  const restoreEl = previousModalFocus;
  const restoreY = previousModalScrollY;
  previousModalFocus = null;
  if (restoreEl && typeof restoreEl.focus === 'function' && document.contains(restoreEl)) {
    try {
      restoreEl.focus({ preventScroll: true });
    } catch (_) {}
  }
  if (Number.isFinite(restoreY)) {
    window.scrollTo({ top: restoreY, behavior: 'instant' });
  }
  if (typeof activeModalClose === 'function') {
    const cb = activeModalClose;
    activeModalClose = null;
    cb();
  }
}

export function openModal({ title, bodyHtml, footerHtml = '', wide = false, onMount, onClose }) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  if (root.classList.contains('hidden')) {
    previousModalFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousModalScrollY = window.scrollY;
  }
  if (modalTrapHandler) {
    root.removeEventListener('keydown', modalTrapHandler);
    modalTrapHandler = null;
  }
  activeModalClose = onClose || null;
  root.innerHTML = `
    <div class="modal-card ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}" tabindex="-1">
      <div class="modal-head">
        <h3 class="modal-title">${escapeHtml(title)}</h3>
        <button type="button" class="modal-close" data-modal-close aria-label="关闭">×</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="modal-foot">${footerHtml}</div>` : ''}
    </div>
  `;
  root.classList.remove('hidden');
  root.setAttribute('aria-hidden', 'false');

  const card = root.querySelector('.modal-card');
  modalTrapHandler = (e) => {
    if (e.key !== 'Tab') return;
    const focusables = getFocusableElements(card);
    if (focusables.length === 0) {
      e.preventDefault();
      card?.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !card.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !card.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  };
  root.addEventListener('keydown', modalTrapHandler);

  root.querySelectorAll('[data-modal-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal());
  });
  root.onclick = (e) => {
    if (e.target === root) closeModal();
  };
  if (typeof onMount === 'function') {
    onMount(card, closeModal);
  }
  window.requestAnimationFrame(() => {
    if (!root.classList.contains('hidden') && card && !card.contains(document.activeElement)) {
      const focusables = getFocusableElements(card);
      const target = focusables.find((el) => !el.hasAttribute('data-modal-close')) || focusables[0] || card;
      try {
        target.focus({ preventScroll: true });
      } catch (_) {}
    }
  });
}

// ==========================================================================
// Helpers for Normalized Store Access
// ==========================================================================

export function getDecksArray() {
  const raw = store.bootstrap?.decks;
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([id, d]) => ({ id, ...d }));
  }
  return [];
}

export function getCoursesArray() {
  const raw = store.bootstrap?.courses;
  return Array.isArray(raw) ? raw : [];
}

export function getCourseById(courseId) {
  if (!courseId) return null;
  return getCoursesArray().find((c) => c.id === courseId) || null;
}

export function getSummaryNormalized() {
  const s = store.bootstrap?.summary || {};
  const h = store.bootstrap?.heatmap || {};
  const courses = getCoursesArray();
  const decks = getDecksArray();
  const dueFromDecks = decks.reduce((a, d) => a + Number(d.due ?? d.dueCount ?? 0), 0);
  const newFromDecks = decks.reduce((a, d) => a + Number(d.new ?? d.newCount ?? 0), 0);
  const leechFromDecks = decks.reduce((a, d) => a + Number(d.leech ?? d.leechCount ?? 0), 0);

  return {
    due: Number(s.dueCount ?? s.due ?? s.dueCards ?? s.dueToday ?? dueFromDecks ?? 0),
    newCards: Number(s.availableNewCount ?? s.newCount ?? s.new ?? s.newCards ?? newFromDecks ?? 0),
    totalCards: Number(s.totalCards ?? s.total ?? decks.reduce((a, d) => a + Number(d.total ?? d.cardCount ?? 0), 0)),
    streak: Number(s.currentStreak ?? s.streak ?? h.currentStreak ?? h.streak ?? 0),
    longestStreak: Number(s.longestStreak ?? h.longestStreak ?? 0),
    leeches: Number(s.leechCount ?? s.leeches ?? leechFromDecks ?? 0),
    highRiskMistakes: Number(s.highRiskMistakes ?? s.mistakesHighRisk ?? s.dangerMistakes ?? 0),
    totalMistakes: Number(s.totalMistakes ?? s.mistakesTotal ?? 0),
    todayFocusMin: Number(s.todayFocusMinutes ?? s.todayFocusMin ?? s.todayMinutes ?? 0),
    todayReviews: Number(s.todayReviews ?? s.reviewedToday ?? 0),
    undoAvailable: Boolean(s.undoAvailable),
    undoToken: s.undoToken || s.undoTarget?.undoToken || null,
    undoTarget: s.undoTarget || s.undoPreview || null,
    activeExamDraft: store.bootstrap?.activeExamDraft || s.activeExamDraft || null,
    syncConflictCount: Number(s.syncConflictCount ?? (Array.isArray(store.bootstrap?.syncConflicts) ? store.bootstrap.syncConflicts.length : 0)),
    pendingCourseConfirmations: Number(s.pendingCourseConfirmations ?? 0),
    courseCount: courses.length,
  };
}

// ==========================================================================
// Theme Management
// ==========================================================================

function applyTheme(themeId, persistServer = false) {
  const normalized = themeId === 'parchment' || themeId === 'sepia' ? 'paper' : themeId;
  const valid = THEMES.some((t) => t.id === normalized) ? normalized : 'dark';
  document.documentElement.setAttribute('data-theme', valid);
  try { localStorage.setItem('ai_study_theme', valid); } catch (_) {}
  if (store.bootstrap?.settings) {
    store.bootstrap.settings.theme = valid;
  }
  const themeObj = THEMES.find((t) => t.id === valid);
  const labelEl = document.getElementById('theme-cycle-label');
  if (labelEl && themeObj) labelEl.textContent = themeObj.label;

  if (persistServer) {
    api('/api/settings', { method: 'PATCH', body: { theme: valid } }).catch(() => {});
  }
}

function cycleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  const idx = THEMES.findIndex((t) => t.id === cur);
  const next = THEMES[(idx + 1) % THEMES.length];
  applyTheme(next.id, true);
  toast(`已切换至「${next.full}」主题`, 'info', { durationMs: 1800 });
}

// ==========================================================================
// Persistent Global Pomodoro Timer + Web Audio Gentle Chime
// ==========================================================================

const POMO_RING_CIRCUMFERENCE = 2 * Math.PI * 13; // ~81.68

function playGentleChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6 warm chord arpeggio
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.14);
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.11, ctx.currentTime + i * 0.14 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.14 + 0.85);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.14);
      osc.stop(ctx.currentTime + i * 0.14 + 0.9);
    });
    window.setTimeout(() => ctx.close().catch(() => {}), 2200);
  } catch (_) {}
}

class PomodoroController {
  constructor() {
    this.mode = 'focus'; // focus | sprint | shortBreak | longBreak
    this.totalSec = 25 * 60;
    this.remainingSec = 25 * 60;
    this.running = false;
    this.startedAt = null;
    this.courseId = '';
    this.deckId = '';
    this.taskId = '';
    this.targetCount = 0;
    this.studyMode = '';
    this.sessionId = '';
    this.label = '';
    this.outcomes = { independentCorrect: 0, hintedCorrect: 0, stillWrong: 0 };
    this.reviewOutcomes = {};
    this.taskFilter = '';
    this.pendingFailedCommit = null;
    this.soundEnabled = true;
    this.intervalId = null;
    this.restoreFromSession();
  }

  newSessionId() {
    return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  getPresetMinutes(mode) {
    const p = store.bootstrap?.settings?.pomodoro || {};
    if (mode === 'sprint') return 50;
    if (mode === 'shortBreak') return Number(p.shortBreakMin || 5);
    if (mode === 'longBreak') return Number(p.longBreakMin || 15);
    return Number(p.focusMin || 25);
  }

  restoreFromSession() {
    try {
      const raw = sessionStorage.getItem('ai_study_pomo');
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && typeof saved.remainingSec === 'number') {
        this.mode = saved.mode || 'focus';
        this.totalSec = Number(saved.totalSec) || 25 * 60;
        this.courseId = saved.courseId || '';
        this.deckId = saved.deckId || '';
        this.taskId = saved.taskId || '';
        this.targetCount = Number(saved.targetCount || 0);
        this.studyMode = saved.studyMode || '';
        this.sessionId = saved.sessionId || '';
        this.label = saved.label || '';
        this.startedAt = saved.startedAt || null;
        this.outcomes = {
          independentCorrect: Number(saved.outcomes?.independentCorrect || 0),
          hintedCorrect: Number(saved.outcomes?.hintedCorrect || 0),
          stillWrong: Number(saved.outcomes?.stillWrong || 0),
        };
        this.reviewOutcomes = saved.reviewOutcomes || {};
        this.taskFilter = saved.taskFilter || '';
        this.pendingFailedCommit = saved.pendingFailedCommit || null;
        if (saved.running && saved.targetEndMs) {
          const left = Math.max(0, Math.ceil((saved.targetEndMs - Date.now()) / 1000));
          this.remainingSec = left;
          this.targetEndMs = saved.targetEndMs;
          if (left > 0) this.start(true);
          else queueMicrotask(() => this.handleComplete());
        } else {
          this.remainingSec = Math.max(0, Math.min(this.totalSec, saved.remainingSec));
        }
      }
    } catch (_) {}
  }

  saveToSession() {
    try {
      sessionStorage.setItem(
        'ai_study_pomo',
        JSON.stringify({
          mode: this.mode,
          totalSec: this.totalSec,
          remainingSec: this.remainingSec,
          running: this.running,
          startedAt: this.startedAt,
          courseId: this.courseId,
          deckId: this.deckId,
          taskId: this.taskId,
          targetCount: this.targetCount,
          studyMode: this.studyMode,
          sessionId: this.sessionId,
          label: this.label,
          outcomes: this.outcomes,
          reviewOutcomes: this.reviewOutcomes,
          taskFilter: this.taskFilter,
          pendingFailedCommit: this.pendingFailedCommit,
          targetEndMs: this.running ? this.targetEndMs : null,
        })
      );
    } catch (_) {}
  }

  recordPracticeOutcome({ courseId, deckId, mode, filter, token, independent, passed }) {
    if (!this.running || this.isBreak()) return;
    if (this.courseId && courseId !== this.courseId) return;
    if (this.deckId && deckId !== this.deckId) return;
    if (this.taskId && this.studyMode && mode !== this.studyMode) return;
    if (this.taskFilter && filter !== this.taskFilter) return;
    if (token && this.reviewOutcomes[token]) return;
    const key = !passed ? 'stillWrong' : independent ? 'independentCorrect' : 'hintedCorrect';
    this.outcomes[key]++;
    if (token) this.reviewOutcomes[token] = key;
    this.saveToSession();
  }

  undoPracticeOutcome(token) {
    const key = this.reviewOutcomes[token];
    if (!key) return;
    this.outcomes[key] = Math.max(0, this.outcomes[key] - 1);
    delete this.reviewOutcomes[token];
    this.saveToSession();
  }

  syncWithSettings() {
    const p = store.bootstrap?.settings?.pomodoro || {};
    this.soundEnabled = p.soundEnabled !== false;
    const fEl = document.getElementById('pomo-preset-focus');
    const sEl = document.getElementById('pomo-preset-short');
    const lEl = document.getElementById('pomo-preset-long');
    if (fEl) fEl.textContent = String(p.focusMin || 25);
    if (sEl) sEl.textContent = String(p.shortBreakMin || 5);
    if (lEl) lEl.textContent = String(p.longBreakMin || 15);
    const soundEl = document.getElementById('pomo-sound-toggle');
    if (soundEl) soundEl.checked = this.soundEnabled;

    // Populate course selector
    const sel = document.getElementById('pomo-course-select');
    if (sel) {
      const courses = getCoursesArray();
      sel.innerHTML =
        `<option value="">通用自习</option>` +
        courses
          .map(
            (c) =>
              `<option value="${escapeHtml(c.id)}" ${c.id === this.courseId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
          )
          .join('');
    }
    if (!this.running && !this.startedAt && this.remainingSec === this.totalSec) {
      const mins = this.getPresetMinutes(this.mode);
      this.totalSec = mins * 60;
      this.remainingSec = this.totalSec;
    }
    this.renderUi();
  }

  startBlock(task = {}) {
    if (this.running || this.startedAt) {
      toast('有计时正在进行或已暂停，请先结算或重置。', 'warning');
      return false;
    }
    this.mode = 'focus';
    this.courseId = task.courseId || '';
    this.deckId = task.scope?.deckId || task.deckId || '';
    this.taskId = task.taskId || task.id || '';
    this.targetCount = Number(task.itemCount || task.targetCount || 0);
    this.studyMode = task.scope?.mode || task.kind || 'fsrs';
    this.sessionId = this.newSessionId();
    this.label = task.label || (task.name ? `${task.name} 冲刺` : '学习块专注');
    this.outcomes = { independentCorrect: 0, hintedCorrect: 0, stillWrong: 0 };
    this.reviewOutcomes = {};
    this.taskFilter = task.scope?.filter || '';
    const sel = document.getElementById('pomo-course-select');
    if (sel) sel.value = this.courseId;
    const inp = document.getElementById('pomo-label-input');
    if (inp) inp.value = this.label;
    const mins = Math.max(1, Math.min(180, Number(task.minutes) || 15));
    this.totalSec = this.remainingSec = mins * 60;
    this.start();
    return true;
  }

  setMode(mode) {
    this.pause();
    this.mode = mode;
    this.reset();
  }

  start(silent = false) {
    if (this.running) return;
    if (this.remainingSec <= 0) {
      this.remainingSec = this.totalSec;
    }
    if (!this.startedAt) {
      this.startedAt = new Date().toISOString();
    }
    if (!this.sessionId) {
      this.sessionId = this.newSessionId();
    }
    if (!silent || !this.targetEndMs) this.targetEndMs = Date.now() + this.remainingSec * 1000;
    this.running = true;
    this.saveToSession();
    this.renderUi();
    this.intervalId = window.setInterval(() => this.tick(), 1000);
    if (!silent) {
      const modeName = this.isBreak() ? '休息计时已开始' : '专注番茄钟已启动，加油冲刺！';
      toast(modeName, 'info', { durationMs: 1800 });
    }
  }

  pause() {
    if (this.running) this.remainingSec = Math.max(0, Math.ceil((this.targetEndMs - Date.now()) / 1000));
    if (this.intervalId) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.running = false;
    this.saveToSession();
    this.renderUi();
  }

  toggle() {
    if (this.running) this.pause();
    else this.start();
  }

  reset() {
    this.pause();
    this.totalSec = this.getPresetMinutes(this.mode) * 60;
    this.remainingSec = this.totalSec;
    this.startedAt = null;
    this.sessionId = '';
    this.taskId = '';
    this.deckId = '';
    this.targetCount = 0;
    this.outcomes = { independentCorrect: 0, hintedCorrect: 0, stillWrong: 0 };
    this.reviewOutcomes = {};
    this.taskFilter = '';
    this.studyMode = '';
    this.saveToSession();
    this.renderUi();
  }

  isBreak() {
    return this.mode === 'shortBreak' || this.mode === 'longBreak';
  }

  tick() {
    if (!this.running) return;
    this.remainingSec = Math.max(0, Math.ceil((this.targetEndMs - Date.now()) / 1000));
    this.renderUi();
    if (this.remainingSec <= 0) {
      this.handleComplete();
    }
  }

  buildCommitPayload(minutes, elapsedSec, completed, endedAt) {
    const practiced =
      this.outcomes.independentCorrect + this.outcomes.hintedCorrect + this.outcomes.stillWrong;
    const unpracticed = Math.max(0, this.targetCount - practiced);
    const startedAt = this.startedAt || new Date(Date.now() - minutes * 60000).toISOString();
    const course = getCourseById(this.courseId);
    const label = this.label.trim() || (course ? `${course.name} 冲刺专注` : 'AI 期末番茄专注');
    return {
      sessionId: this.sessionId || this.newSessionId(),
      taskId: this.taskId || undefined,
      type: 'pomodoro',
      courseId: this.courseId || null,
      deckId: this.deckId || undefined,
      targetCount: this.targetCount || undefined,
      mode: this.studyMode || undefined,
      label,
      minutes,
      elapsedSec,
      completed: Boolean(completed),
      startedAt,
      endedAt,
      outcomeSummary: {
        independentCorrect: this.outcomes.independentCorrect,
        hintedCorrect: this.outcomes.hintedCorrect,
        stillWrong: this.outcomes.stillWrong,
        unpracticed,
      },
    };
  }

  openSessionSummaryModal(payload, res) {
    const out = res?.summary || payload.outcomeSummary || {};
    const indep = Number(out.independentCorrect ?? 0);
    const hinted = Number(out.hintedCorrect ?? 0);
    const wrong = Number(out.stillWrong ?? 0);
    const unpracticed = Number(out.unpracticed ?? 0);
    const nextAction = res?.nextAction || null;
    openModal({
      title: `🎯 本轮专注结算 · ${payload.minutes} 分钟`,
      bodyHtml: `
        <p class="section-sub" style="margin:0;">${escapeHtml(payload.label)} · 专注时长已按会话 ID 幂等计入（挂机或仅计时不会自动标章节掌握）。</p>
        <div class="grid-4" style="margin-top:4px;">
          <div class="kpi-card kpi-success" style="padding:10px 12px;"><span class="kpi-label">独立做对</span><span class="kpi-value mono-num" style="font-size:20px;">${indep}</span></div>
          <div class="kpi-card kpi-accent" style="padding:10px 12px;"><span class="kpi-label">提示后做对</span><span class="kpi-value mono-num" style="font-size:20px;">${hinted}</span></div>
          <div class="kpi-card kpi-danger" style="padding:10px 12px;"><span class="kpi-label">仍不会</span><span class="kpi-value mono-num" style="font-size:20px;">${wrong}</span></div>
          <div class="kpi-card" style="padding:10px 12px;"><span class="kpi-label">未练（留待后续）</span><span class="kpi-value mono-num" style="font-size:20px;">${unpracticed}</span></div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-ghost" data-modal-close>稍后再说</button>
        <button type="button" class="btn btn-primary" id="btn-pomo-next-step">${escapeHtml(nextAction?.label || (wrong > 0 ? '去错题本订正' : '返回今日计划'))}</button>
      `,
      onMount(modalEl, close) {
        modalEl.querySelector('#btn-pomo-next-step')?.addEventListener('click', () => {
          close();
          if (nextAction?.route) {
            navigate(nextAction.route, nextAction.params || {});
          } else if (wrong > 0) {
            navigate('mistakes', payload.courseId ? { courseId: payload.courseId, maxMastery: '2' } : { maxMastery: '2' });
          } else {
            navigate('dashboard');
          }
        });
      },
    });
  }

  async handleComplete() {
    this.pause();
    if (this.soundEnabled && navigator.userActivation?.hasBeenActive) playGentleChime();
    const isBreak = this.isBreak();
    const minutes = Math.max(1, Math.round(this.totalSec / 60));
    if (!isBreak) {
      const payload = this.buildCommitPayload(minutes, this.totalSec, true, new Date(this.targetEndMs || Date.now()).toISOString());
      const res = await this.commitSessionPayload(payload);
      if (res) {
        this.reset();
        toast(`🎉 完成 ${minutes} 分钟深度专注！已自动计入今日统计与热力图`, 'success', { durationMs: 4500 });
        if (payload.taskId || payload.targetCount) {
          this.openSessionSummaryModal(payload, res);
        }
      }
      return;
    } else {
      toast('☕ 休息结束，准备开始下一轮冲刺！', 'info', { durationMs: 3600 });
    }
    this.remainingSec = this.totalSec;
    this.startedAt = null;
    this.saveToSession();
    this.renderUi();
  }

  async finishAndLogNow() {
    this.pause();
    const elapsedSec = Math.max(0, this.totalSec - this.remainingSec);
    const elapsedMin = Math.max(1, Math.round(elapsedSec / 60));
    if (this.isBreak()) {
      this.reset();
      toast('休息已重置', 'info');
      return;
    }
    if (elapsedSec < 30) return toast('专注满 30 秒后可结算', 'info');
    const payload = this.buildCommitPayload(elapsedMin, elapsedSec, true, new Date().toISOString());
    const res = await this.commitSessionPayload(payload);
    if (res) {
      this.reset();
      toast(`✅ 已记录 ${elapsedMin} 分钟专注时长`, 'success');
      if (payload.taskId || payload.targetCount) {
        this.openSessionSummaryModal(payload, res);
      }
    }
  }

  async retryPendingCommit() {
    if (!this.pendingFailedCommit) return;
    const payload = this.pendingFailedCommit;
    const res = await this.commitSessionPayload(payload);
    if (res) {
      this.pendingFailedCommit = null;
      this.reset();
      toast(`✅ 专注记录重试成功（${payload.minutes} 分钟，未重复计次）`, 'success');
    }
  }

  async commitSessionPayload(payload) {
    try {
      const res = await api('/api/sessions', {
        method: 'POST',
        body: payload,
      });
      this.pendingFailedCommit = null;
      this.saveToSession();
      await refreshBootstrap({ silent: true });
      if (store.route === 'dashboard') {
        renderCurrentRoute();
      }
      return res;
    } catch (err) {
      this.pendingFailedCommit = payload;
      this.saveToSession();
      toast(`专注记录保存失败（会话已保留，重试不重复统计）：${err.message}`, 'error', {
        durationMs: 7000,
        actionLabel: '重试保存',
        onAction: () => this.retryPendingCommit(),
      });
      return null;
    }
  }

  renderUi() {
    const mm = String(Math.floor(this.remainingSec / 60)).padStart(2, '0');
    const ss = String(this.remainingSec % 60).padStart(2, '0');
    const timeEl = document.getElementById('pomo-time');
    if (timeEl) timeEl.textContent = `${mm}:${ss}`;

    const widget = document.getElementById('pomo-widget');
    if (widget) {
      widget.classList.toggle('running', this.running);
      widget.classList.toggle('break-mode', this.isBreak());
    }

    const ratio = this.totalSec > 0 ? this.remainingSec / this.totalSec : 1;
    const ring = document.getElementById('pomo-ring-progress');
    if (ring) {
      ring.setAttribute('stroke-dasharray', POMO_RING_CIRCUMFERENCE.toFixed(2));
      ring.setAttribute('stroke-dashoffset', (POMO_RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2));
    }

    const playIcon = document.getElementById('pomo-icon-play');
    const pauseIcon = document.getElementById('pomo-icon-pause');
    if (playIcon && pauseIcon) {
      playIcon.classList.toggle('hidden', this.running);
      pauseIcon.classList.toggle('hidden', !this.running);
    }

    const popToggle = document.getElementById('pomo-pop-toggle');
    if (popToggle) popToggle.textContent = this.running ? '暂停' : (this.isBreak() ? '开始休息' : '开始专注');

    const statusEl = document.getElementById('pomo-status-label');
    if (statusEl) {
      statusEl.textContent = this.running
        ? (this.isBreak() ? '休息中' : '专注中')
        : (this.remainingSec < this.totalSec ? '已暂停' : '就绪');
    }

    document.querySelectorAll('[data-pomo-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.pomoMode === this.mode);
    });

    if (this.running) {
      document.title = `${mm}:${ss} · AI 期末冲刺工作台`;
    } else {
      document.title = 'AI 期末冲刺工作台 · FSRS-5';
    }
  }
}

const pomodoro = new PomodoroController();

function bindPomodoroEvents() {
  const trigger = document.getElementById('pomo-popover-trigger');
  const popover = document.getElementById('pomo-popover');
  const toggleBtn = document.getElementById('pomo-toggle-btn');
  const popToggle = document.getElementById('pomo-pop-toggle');
  const resetBtn = document.getElementById('pomo-reset-btn');
  const finishBtn = document.getElementById('pomo-finish-log-btn');
  const courseSel = document.getElementById('pomo-course-select');
  const labelInput = document.getElementById('pomo-label-input');
  const soundToggle = document.getElementById('pomo-sound-toggle');

  trigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    popover?.classList.toggle('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!popover || popover.classList.contains('hidden')) return;
    if (!popover.contains(e.target) && !document.getElementById('pomo-widget')?.contains(e.target)) {
      popover.classList.add('hidden');
    }
  });

  toggleBtn?.addEventListener('click', () => pomodoro.toggle());
  popToggle?.addEventListener('click', () => pomodoro.toggle());
  resetBtn?.addEventListener('click', () => pomodoro.reset());
  finishBtn?.addEventListener('click', () => pomodoro.finishAndLogNow());

  document.querySelectorAll('[data-pomo-mode]').forEach((btn) => {
    btn.addEventListener('click', () => pomodoro.setMode(btn.dataset.pomoMode));
  });

  courseSel?.addEventListener('change', () => {
    if (pomodoro.startedAt) {
      courseSel.value = pomodoro.courseId;
      toast('请先结算或重置当前专注，再切换计时课程。', 'info');
      return;
    }
    pomodoro.courseId = courseSel.value;
    pomodoro.saveToSession();
  });

  labelInput?.addEventListener('input', () => {
    pomodoro.label = labelInput.value;
    pomodoro.saveToSession();
  });

  soundToggle?.addEventListener('change', () => {
    pomodoro.soundEnabled = soundToggle.checked;
    const p = { ...(store.bootstrap?.settings?.pomodoro || {}), soundEnabled: soundToggle.checked };
    api('/api/settings', { method: 'PATCH', body: { pomodoro: p } }).catch(() => {});
  });
}

// ==========================================================================
// Settings & Backup Modal
// ==========================================================================

function openSettingsModal() {
  const s = store.bootstrap?.settings || {};
  const p = s.pomodoro || { focusMin: 25, shortBreakMin: 5, longBreakMin: 15, soundEnabled: true };
  const retention = Number(s.requestRetention ?? 0.9);
  const dailyNew = Number(s.dailyNewLimit ?? 25);
  const maxInt = Number(s.maximumInterval ?? 365);
  const leechTh = Number(s.leechThreshold ?? 6);
  const crunch = s.examCrunchMode !== false;
  const fuzz = s.enableFuzz !== false;
  const curTheme = document.documentElement.getAttribute('data-theme') || s.theme || 'dark';
  const health = store.health || {};

  const bodyHtml = `
    <div style="display:flex;flex-direction:column;gap:18px;">
      <div>
        <h4 style="margin:0 0 10px;font-size:14px;">🎨 界面主题</h4>
        <div class="grid-3">
          ${THEMES.map(
            (t) => `
            <button type="button" class="chip-btn ${curTheme === t.id ? 'active' : ''}" data-set-theme="${t.id}" style="padding:9px 12px;border-radius:10px;">
              ${escapeHtml(t.full)}
            </button>
          `
          ).join('')}
        </div>
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:14px;display:flex;flex-direction:column;gap:12px;">
        <h4 style="margin:0;font-size:14px;">🧠 FSRS-5 记忆调度参数</h4>
        <label class="field-label">
          <span>目标记忆保留率（Desired Retention）：<strong id="set-ret-val" class="mono-num">${Math.round(retention * 100)}%</strong></span>
          <div class="range-row">
            <span class="mono-num" style="font-size:12px;color:var(--text-muted)">80%</span>
            <input type="range" id="set-retention" min="0.80" max="0.97" step="0.01" value="${retention.toFixed(2)}" />
            <span class="mono-num" style="font-size:12px;color:var(--text-muted)">97%</span>
          </div>
          <span style="font-size:11.5px;color:var(--text-muted)">推荐日常 90%，期末考前两周可提升至 93%–95%。越高则复习频次越密集、考场召回率越高。</span>
        </label>

        <div class="grid-3">
          <label class="field-label">
            <span>每日新卡上限</span>
            <input type="number" id="set-daily-new" class="input input-sm" min="0" max="500" value="${dailyNew}" />
          </label>
          <label class="field-label">
            <span>提前学习窗口（分钟，0 关闭）</span>
            <input type="number" id="set-ahead" class="input input-sm" min="0" max="120" value="${Number(s.learnAheadMin ?? 20)}" />
          </label>
          <label class="field-label">
            <span>最大复习间隔 (天)</span>
            <input type="number" id="set-max-interval" class="input input-sm" min="7" max="3650" value="${maxInt}" />
          </label>
          <label class="field-label">
            <span>顽固卡阈值 (遗忘次数)</span>
            <input type="number" id="set-leech" class="input input-sm" min="2" max="20" value="${leechTh}" />
          </label>
        </div>

        <label class="toggle-inline">
          <input type="checkbox" id="set-crunch" ${crunch ? 'checked' : ''} />
          <span><strong>考前自适应封顶模式 (Exam-Date Crunch Cap)</strong>：距考试倒计时阶段自动收紧间隔，确保考前必完成最终巩固</span>
        </label>

        <label class="toggle-inline">
          <input type="checkbox" id="set-fuzz" ${fuzz ? 'checked' : ''} />
          <span>启用间隔微扰 (Fuzzing)，防止同日大批卡片同时到期堆叠</span>
        </label>

        <div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-reset-weights">重置 FSRS-5 默认 19 维权重</button>
        </div>
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:14px;display:flex;flex-direction:column;gap:10px;">
        <h4 style="margin:0;font-size:14px;">🍅 番茄钟默认时长 (分钟)</h4>
        <div class="grid-3">
          <label class="field-label">
            <span>标准专注</span>
            <input type="number" id="set-pomo-focus" class="input input-sm" min="5" max="120" value="${Number(p.focusMin || 25)}" />
          </label>
          <label class="field-label">
            <span>短休息</span>
            <input type="number" id="set-pomo-short" class="input input-sm" min="1" max="30" value="${Number(p.shortBreakMin || 5)}" />
          </label>
          <label class="field-label">
            <span>长休息</span>
            <input type="number" id="set-pomo-long" class="input input-sm" min="5" max="60" value="${Number(p.longBreakMin || 15)}" />
          </label>
        </div>
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:14px;display:flex;flex-direction:column;gap:10px;">
        <h4 style="margin:0;font-size:14px;">💾 完整数据备份与恢复</h4>
        <p class="section-sub" style="margin:0;">导出包含 FSRS 记忆参数、复习日志、课程大纲、番茄钟记录及错题本的单一离线 JSON 快照。</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-backup-export">📤 导出完整备份 JSON</button>
          <label class="btn btn-ghost btn-sm" style="cursor:pointer;">
            📥 导入恢复备份 JSON
            <input type="file" id="input-backup-import" accept=".json,application/json" style="display:none;" />
          </label>
        </div>
      </div>

      <div style="border-top:1px solid var(--border-subtle);padding-top:12px;font-size:12px;color:var(--text-muted);display:flex;flex-wrap:wrap;gap:10px 18px;">
        <span>离线公式引擎：<strong>${health.katexOffline === false ? '待检测' : 'KaTeX 本地离线就绪'}</strong></span>
        <span>Python 讲义解析：<strong>${health.hasPythonPy ? '已检测到 Python 3（文档包需另装）' : '仅纯文本/MD'}</strong></span>
        ${health.studyRoot ? `<span>数据目录：<code style="font-size:11.5px;">${escapeHtml(health.studyRoot)}</code></span>` : ''}
      </div>
    </div>
  `;

  const footerHtml = `
    <button type="button" class="btn btn-ghost" data-modal-close>取消</button>
    <button type="button" class="btn btn-primary" id="btn-save-settings">保存配置</button>
  `;

  openModal({
    title: '工作台设置与备份',
    bodyHtml,
    footerHtml,
    onMount(modalEl, close) {
      const retSlider = modalEl.querySelector('#set-retention');
      const retVal = modalEl.querySelector('#set-ret-val');
      retSlider?.addEventListener('input', () => {
        retVal.textContent = `${Math.round(Number(retSlider.value) * 100)}%`;
      });

      modalEl.querySelectorAll('[data-set-theme]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = btn.dataset.setTheme;
          applyTheme(tid, true);
          modalEl.querySelectorAll('[data-set-theme]').forEach((b) => b.classList.toggle('active', b === btn));
        });
      });

      modalEl.querySelector('#btn-reset-weights')?.addEventListener('click', async () => {
        try {
          await api('/api/settings', { method: 'PATCH', body: { resetWeights: true } });
          await refreshBootstrap({ silent: true });
          toast('已重置为 FSRS-5 标准 19 维权重', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      });

      modalEl.querySelector('#btn-backup-export')?.addEventListener('click', async () => {
        try {
          const day = new Date().toISOString().slice(0, 10);
          await apiDownload('/api/backup/export', `ai-study-backup-${day}.json`);
          toast('备份快照已开始下载', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      });

      modalEl.querySelector('#input-backup-import')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          const parsed = JSON.parse(text);
          let preview = null;
          try {
            preview = await api('/api/backup/preview', { method: 'POST', body: parsed });
          } catch (_) {
            preview = null;
          }
          const d = preview?.diff || {};
          const warnings = Array.isArray(preview?.warnings) ? preview.warnings : [];
          openModal({
            title: `📦 备份恢复前差异预览 · ${file.name}`,
            bodyHtml: `
              <p class="section-sub" style="margin:0;">恢复将按备份快照替换本地状态（当前数据不会上传外网，原有损坏文件只读保留）。请确认以下差异：</p>
              <div class="grid-2">
                <div class="grade-box">
                  <div class="grade-box-label">闪卡变更</div>
                  <div class="mono-num">新增 ${d.cards?.added ?? '?'} · 更新 ${d.cards?.updated ?? '?'} · 移除 ${d.cards?.removed ?? '?'} · 不变 ${d.cards?.unchanged ?? '?'}</div>
                </div>
                <div class="grade-box">
                  <div class="grade-box-label">牌组 / 课程 / 错题</div>
                  <div class="mono-num">牌组 +${d.decks?.added ?? 0}/-${d.decks?.removed ?? 0} · 课程 ${d.courses?.before ?? '?'}→${d.courses?.after ?? '?'} · 错题 ${d.mistakes?.before ?? '?'}→${d.mistakes?.after ?? '?'}</div>
                </div>
              </div>
              ${warnings.length > 0 ? `<div class="status-banner status-banner-warn"><div>${warnings.map((w) => `<div>⚠️ ${escapeHtml(w)}</div>`).join('')}</div></div>` : ''}
            `,
            footerHtml: `
              <button type="button" class="btn btn-ghost" data-modal-close>取消恢复</button>
              <button type="button" class="btn btn-danger" id="btn-confirm-backup-restore">确认覆盖并恢复</button>
            `,
            onMount(prevEl, closePrev) {
              prevEl.querySelector('#btn-confirm-backup-restore')?.addEventListener('click', async () => {
                const btn = prevEl.querySelector('#btn-confirm-backup-restore');
                btn.disabled = true;
                try {
                  await api('/api/backup/import', { method: 'POST', body: parsed });
                  await refreshBootstrap({ silent: true });
                  toast('备份恢复成功！已刷新全部视图', 'success');
                  closePrev();
                  renderCurrentRoute();
                } catch (err) {
                  toast(`备份导入失败：${err.message}`, 'error');
                  btn.disabled = false;
                }
              });
            },
          });
        } catch (err) {
          toast(`备份解析失败：${err.message}`, 'error');
        } finally {
          e.target.value = '';
        }
      });

      modalEl.querySelector('#btn-save-settings')?.addEventListener('click', async () => {
        const payload = {
          requestRetention: Number(modalEl.querySelector('#set-retention').value),
          dailyNewLimit: Number(modalEl.querySelector('#set-daily-new').value),
          learnAheadMin: Number(modalEl.querySelector('#set-ahead').value),
          maximumInterval: Math.max(7, Number(modalEl.querySelector('#set-max-interval').value) || 365),
          leechThreshold: Math.max(2, Number(modalEl.querySelector('#set-leech').value) || 6),
          examCrunchMode: modalEl.querySelector('#set-crunch').checked,
          enableFuzz: modalEl.querySelector('#set-fuzz').checked,
          pomodoro: {
            focusMin: Math.max(5, Number(modalEl.querySelector('#set-pomo-focus').value) || 25),
            shortBreakMin: Math.max(1, Number(modalEl.querySelector('#set-pomo-short').value) || 5),
            longBreakMin: Math.max(5, Number(modalEl.querySelector('#set-pomo-long').value) || 15),
            soundEnabled: pomodoro.soundEnabled,
          },
        };
        try {
          await api('/api/settings', { method: 'PATCH', body: payload });
          await refreshBootstrap({ silent: true });
          pomodoro.syncWithSettings();
          toast('设置已保存并立即生效', 'success');
          close();
          renderCurrentRoute();
        } catch (err) {
          toast(`保存失败：${err.message}`, 'error');
        }
      });
    },
  });
}

// ==========================================================================
// Bootstrap, Navigation & Context
// ==========================================================================

function updateTopbarBadges() {
  const sum = getSummaryNormalized();
  const dueBadge = document.getElementById('nav-badge-due');
  if (dueBadge) {
    dueBadge.textContent = String(sum.due);
    dueBadge.classList.toggle('hidden', sum.due <= 0);
  }
  const misBadge = document.getElementById('nav-badge-mistakes');
  if (misBadge) {
    misBadge.textContent = String(sum.highRiskMistakes);
    misBadge.classList.toggle('hidden', sum.highRiskMistakes <= 0);
  }
}

let bootstrapRequest = 0;
export async function refreshBootstrap({ silent = false } = {}) {
  const request = ++bootstrapRequest;
  try {
    const data = await api('/api/bootstrap');
    if (request !== bootstrapRequest) return store.bootstrap;
    store.bootstrap = {
      ...store.bootstrap,
      ...data,
      settings: { ...store.bootstrap.settings, ...(data.settings || {}) },
    };
    if (data.settings?.theme) {
      applyTheme(data.settings.theme, false);
    }
    updateTopbarBadges();
    pomodoro.syncWithSettings();
    return store.bootstrap;
  } catch (err) {
    if (!silent) toast(`加载数据失败：${err.message}`, 'error');
    throw err;
  }
}

function parseHash() {
  const raw = (window.location.hash || '#dashboard').replace(/^#/, '');
  // Compatibility with standalone offline HTML link: #deck=<slug>
  if (raw.startsWith('deck=')) {
    const deckVal = new URLSearchParams(raw).get('deck');
    return { route: 'flashcards', params: { deck: deckVal } };
  }
  const [pathPart, queryPart] = raw.split('?');
  const route = Object.hasOwn(VIEW_MAP, pathPart) ? pathPart : 'dashboard';
  const params = {};
  if (queryPart) {
    const sp = new URLSearchParams(queryPart);
    for (const [k, v] of sp.entries()) params[k] = v;
  }
  return { route, params };
}

export function navigate(route, params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const qs = sp.toString();
  const nextHash = qs ? `#${route}?${qs}` : `#${route}`;
  if (window.location.hash === nextHash) {
    renderCurrentRoute();
  } else {
    window.location.hash = nextHash;
  }
}

const routeScrollMap = new Map();
const routeUiStateMap = new Map();

export function saveRouteUiState(route, patch) {
  const prev = routeUiStateMap.get(route) || {};
  routeUiStateMap.set(route, { ...prev, ...patch });
}

export function getRouteUiState(route) {
  return routeUiStateMap.get(route) || {};
}

export function buildContext() {
  return {
    api,
    apiDownload,
    store,
    toast,
    openModal,
    closeModal,
    navigate,
    refreshBootstrap,
    getDecksArray,
    getCoursesArray,
    getCourseById,
    getSummaryNormalized,
    openSyncConflictsModal,
    saveRouteUiState,
    getRouteUiState,
    startStudyBlock: task => pomodoro.startBlock(task),
    recordPracticeOutcome: info => pomodoro.recordPracticeOutcome(info),
    undoPracticeOutcome: token => pomodoro.undoPracticeOutcome(token),
    setKeyHandler(fn) {
      store.keyHandler = typeof fn === 'function' ? fn : null;
    },
  };
}

export async function renderCurrentRoute() {
  const prevRoute = store.route;
  if (prevRoute) {
    routeScrollMap.set(prevRoute, window.scrollY);
  }
  const { route, params } = parseHash();
  store.route = route;
  store.routeParams = params;

  document.querySelectorAll('.nav-pill[data-route]').forEach((el) => {
    el.classList.toggle('active', el.dataset.route === route);
  });

  if (typeof store.cleanupView === 'function') {
    try { store.cleanupView(); } catch (_) {}
    store.cleanupView = null;
  }
  store.keyHandler = null;

  const previous = document.getElementById('app-main');
  if (!previous) return;
  // An older async view may finish later. Give each mount its own DOM target.
  const main = previous.cloneNode(false);
  previous.replaceWith(main);

  const mountFn = VIEW_MAP[route] || mountDashboard;
  try {
    const cleanup = await mountFn(main, buildContext());
    if (typeof cleanup === 'function') {
      if (!main.isConnected) return cleanup();
      store.cleanupView = cleanup;
    }
    const savedY = routeScrollMap.get(route);
    if (typeof savedY === 'number' && savedY > 0 && Object.keys(params).length === 0) {
      window.requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: 'instant' }));
    }
  } catch (err) {
    main.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚠️</div>
        <h3 class="empty-title">页面加载出错</h3>
        <p class="empty-desc">${escapeHtml(err?.message || String(err))}</p>
        <button type="button" class="btn btn-primary" id="btn-retry-route">重试加载</button>
      </div>
    `;
    main.querySelector('#btn-retry-route')?.addEventListener('click', () => renderCurrentRoute());
  }
}

// ==========================================================================
// Tooltip & Global Keyboard Handlers
// ==========================================================================

function bindTooltips() {
  const tipEl = document.getElementById('svg-tooltip');
  if (!tipEl) return;

  document.addEventListener('mouseover', (e) => {
    const target = e.target?.closest?.('[data-tip]');
    if (!target) return;
    const text = target.getAttribute('data-tip');
    if (!text) return;
    tipEl.textContent = text;
    tipEl.classList.remove('hidden');
  });

  document.addEventListener('mousemove', (e) => {
    if (tipEl.classList.contains('hidden')) return;
    const x = Math.min(window.innerWidth - tipEl.offsetWidth - 12, e.clientX + 12);
    const y = Math.max(8, e.clientY - tipEl.offsetHeight - 12);
    tipEl.style.left = `${Math.max(8, x)}px`;
    tipEl.style.top = `${y}px`;
  });

  document.addEventListener('mouseout', (e) => {
    const target = e.target?.closest?.('[data-tip]');
    if (target) tipEl.classList.add('hidden');
  });
}

function bindTopbarActions() {
  document.getElementById('btn-theme-cycle')?.addEventListener('click', cycleTheme);

  document.getElementById('btn-sync')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.classList.add('spinning');
    try {
      const res = await api('/api/sync', { method: 'POST' });
      await refreshBootstrap({ silent: true });
      const conflicts = Array.isArray(res?.conflicts) ? res.conflicts : [];
      const added = res?.addedCards ?? res?.syncedCards ?? 0;
      const updatedMeta = res?.updatedMetadata ?? res?.metadataUpdated ?? res?.updatedCards ?? 0;
      if (conflicts.length > 0) {
        toast(`同步完成，发现 ${conflicts.length} 条内容冲突需要复核`, 'warning', {
          durationMs: 6500,
          actionLabel: '查看冲突',
          onAction: () => openSyncConflictsModal(conflicts),
        });
      } else {
        const parts = [];
        if (added) parts.push(`新增 ${added} 张`);
        if (updatedMeta) parts.push(`更新元数据 ${updatedMeta} 张`);
        toast(parts.length ? `本地文件同步完成（${parts.join(' · ')}）` : '本地 flashcards 与错题本已同步', 'success');
      }
      renderCurrentRoute();
    } catch (err) {
      toast(`同步失败：${err.message}`, 'error');
    } finally {
      btn.classList.remove('spinning');
    }
  });

  document.getElementById('btn-open-folder')?.addEventListener('click', async () => {
    try {
      await api('/api/system/open-folder', { method: 'POST', body: {} });
      toast('已在资源管理器中打开 Study 目录', 'info', { durationMs: 2000 });
    } catch (err) {
      toast(`打开目录失败：${err.message}`, 'error');
    }
  });

  document.getElementById('btn-settings')?.addEventListener('click', openSettingsModal);
}

function openSyncConflictsModal(conflicts = []) {
  const rows = conflicts.map((c, idx) => {
    const cardId = c.cardId || c.id || `conflict_${idx + 1}`;
    const fields = Array.isArray(c.fields) ? c.fields : Object.keys(c.diff || {});
    const localObj = c.local || c.existing || {};
    const incomingObj = c.incoming || c.disk || c.file || {};
    const fieldRows = (fields.length ? fields : ['front', 'back', 'courseId', 'sourceRef']).map((f) => {
      const lv = c.diff?.[f]?.local ?? localObj[f];
      const iv = c.diff?.[f]?.incoming ?? incomingObj[f];
      if (lv === iv) return '';
      return `
        <div class="conflict-diff-row">
          <strong class="mono-num">${escapeHtml(f)}</strong>
          <div class="conflict-diff-grid">
            <div class="grade-box"><div class="grade-box-label">本地保留（含 FSRS 进度）</div><div>${escapeHtml(lv == null || lv === '' ? '（空）' : String(lv))}</div></div>
            <div class="grade-box"><div class="grade-box-label">磁盘 .deck.json 新内容</div><div>${escapeHtml(iv == null || iv === '' ? '（空）' : String(iv))}</div></div>
          </div>
        </div>
      `;
    }).filter(Boolean).join('');
    return `
      <article class="panel panel-tight" data-conflict-card="${escapeHtml(cardId)}" style="display:flex;flex-direction:column;gap:8px;">
        <div class="section-head">
          <strong>卡片 <code class="mono-num">${escapeHtml(cardId)}</code> · ${escapeHtml(c.deckId || '')}</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-secondary btn-xs" data-resolve-conflict="${escapeHtml(cardId)}" data-choice="keep_local">保留本地</button>
            <button type="button" class="btn btn-primary btn-xs" data-resolve-conflict="${escapeHtml(cardId)}" data-choice="use_incoming">采用磁盘版本</button>
          </div>
        </div>
        ${c.reason ? `<p class="section-sub" style="margin:0;">${escapeHtml(c.reason)}</p>` : ''}
        ${fieldRows || `<p class="section-sub" style="margin:0;">检测到内容差异，已自动保留本地覆盖与复习记录。</p>`}
      </article>
    `;
  }).join('');

  openModal({
    title: `⚠️ 同步内容冲突复核（共 ${conflicts.length} 条）`,
    wide: true,
    bodyHtml: `
      <p class="section-sub" style="margin:0;">系统已自动保留你的稳定卡号、FSRS 复习进度、个人笔记与本地覆盖。你可以逐条选择保留本地或采用磁盘版本。</p>
      <div id="sync-conflicts-list" style="display:flex;flex-direction:column;gap:12px;">${rows}</div>
    `,
    footerHtml: `<button type="button" class="btn btn-primary" data-modal-close>完成</button>`,
    onMount(modalEl, close) {
      modalEl.querySelectorAll('[data-resolve-conflict]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const cid = btn.dataset.resolveConflict;
          const choice = btn.dataset.choice;
          btn.disabled = true;
          try {
            await api(`/api/sync/conflicts/${encodeURIComponent(cid)}/resolve`, {
              method: 'POST',
              body: { choice },
            });
            modalEl.querySelector(`[data-conflict-card="${CSS.escape(cid)}"]`)?.remove();
            toast(choice === 'use_incoming' ? '已采用磁盘版本并保留 FSRS 进度' : '已确认保留本地版本', 'success');
            await refreshBootstrap({ silent: true });
            if (!modalEl.querySelector('[data-conflict-card]')) {
              close();
              renderCurrentRoute();
            }
          } catch (err) {
            toast(`处理冲突失败：${err.message}`, 'error');
            btn.disabled = false;
          }
        });
      });
    },
  });
}

function isEditableElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return Boolean(el.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
}

function bindGlobalShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modalRoot = document.getElementById('modal-root');
      if (modalRoot && !modalRoot.classList.contains('hidden')) {
        closeModal();
        return;
      }
      const popover = document.getElementById('pomo-popover');
      if (popover && !popover.classList.contains('hidden')) {
        popover.classList.add('hidden');
        return;
      }
    }

    const modalRoot = document.getElementById('modal-root');
    if (modalRoot && !modalRoot.classList.contains('hidden')) return;

    const isTyping = isEditableElement(e.target) || isEditableElement(document.activeElement);
    if (isTyping || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
    if (document.querySelector('#pomo-popover:not(.hidden)')) return;
    if ((e.key === ' ' || e.key === 'Enter') && e.target?.closest?.('button, a, [role="button"]')) return;

    if (typeof store.keyHandler === 'function') {
      store.keyHandler(e);
    }
  });
}

// ==========================================================================
// Init
// ==========================================================================

async function init() {
  applyTheme(document.documentElement.getAttribute('data-theme') || 'dark', false);
  bindPomodoroEvents();
  bindTopbarActions();
  bindTooltips();
  bindGlobalShortcuts();

  window.addEventListener('hashchange', () => renderCurrentRoute());

  try {
    const [health] = await Promise.all([
      api('/api/health').catch(() => null),
      refreshBootstrap({ silent: true }),
    ]);
    store.health = health;
  } catch (err) {
    toast(`后端连接异常：${err.message}`, 'error', { durationMs: 5000 });
  }

  pomodoro.renderUi();
  await renderCurrentRoute();
}

init();
