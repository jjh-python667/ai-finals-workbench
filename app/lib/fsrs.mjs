/**
 * FSRS-5 Spaced Repetition Engine (19-weight DSR model)
 * Strictly aligned with open-spaced-repetition/ts-fsrs & fsrs4anki specifications
 * plus AI Finals Exam-Date Crunch Cap, piecewise fuzzing, learning/relearning steps, and leech detection.
 */

export const FSRS5_DECAY = -0.5;
export const FSRS5_FACTOR = 19 / 81; // Guarantees R(S, S) = (1 + 19/81)^(-0.5) = 0.90

export const FSRS5_DEFAULT_WEIGHTS = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105, // w0..w3: initial stability S_0(1..4)
  7.1949, 0.5345,                    // w4, w5: exponential initial difficulty D_0(G)
  1.4604, 0.0046,                    // w6: delta-D step; w7: mean reversion weight
  1.54575, 0.1192, 1.01925,          // w8..w10: recall stability gain S'_r
  1.9395, 0.11, 0.29605, 2.2698,     // w11..w14: forget stability S'_f
  0.2315, 2.9898,                    // w15: Hard penalty; w16: Easy bonus
  0.51655, 0.6621,                   // w17, w18: same-day short-term stability S'_short
]);

export const DEFAULT_WEIGHTS = FSRS5_DEFAULT_WEIGHTS;

export const Rating = Object.freeze({
  Again: 1,
  Hard: 2,
  Good: 3,
  Easy: 4,
});

export const CardState = Object.freeze({
  New: 0,
  Learning: 1,
  Review: 2,
  Relearning: 3,
});

export const DEFAULT_FSRS_SETTINGS = Object.freeze({
  requestRetention: 0.9,
  maximumInterval: 365,
  enableFuzz: true,
  leechThreshold: 6,
  examCrunchMode: true,
  learningStepsMin: [1, 10],
  relearningStepsMin: [5],
  weights: [...FSRS5_DEFAULT_WEIGHTS],
});

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function resolveWeights(settings) {
  const w = settings?.weights;
  if (Array.isArray(w) && w.length === 19 && w.every((n) => Number.isFinite(Number(n)))) {
    return w.map(Number);
  }
  return FSRS5_DEFAULT_WEIGHTS;
}

function toDate(input) {
  if (input instanceof Date) return new Date(input.getTime());
  if (typeof input === "number") return new Date(input);
  if (typeof input === "string" && input.trim()) {
    const parsed = new Date(input);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

/**
 * Deterministic PRNG for repeatable preview-to-schedule fuzzing when enableFuzz is true.
 */
function seededRandom(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

// Calendar-day arithmetic stays independent of daylight-saving offset changes.
export function localDayNumber(d) {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / MS_PER_DAY;
}

export function addLocalDays(date, count) {
  const d = new Date(date);
  d.setDate(d.getDate() + count);
  return d;
}

// Date-only inputs are local civil dates. Convert ISO instants to the local day first.
export function getDaysUntilExam(nowInput, examDate) {
  if (!examDate) return null;
  const now = toDate(nowInput);
  const raw = String(examDate).trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null;
  const target = raw.length === 10 ? utc.getTime() / MS_PER_DAY : localDayNumber(new Date(raw));
  return Number.isFinite(target) ? target - localDayNumber(now) : null;
}

/**
 * Resolve effective retention and maximumInterval considering AI Finals Exam-Date Crunch Cap.
 * When examCrunchMode is active and d >= 1 days remain:
 *   - effectiveRetention = max(r, 0.94)
 *   - maxInterval capped to max(1, floor(d * 0.6)) and never overshooting (examDate - 1d) for d >= 2.
 */
export function computeEffectiveParams(nowInput, settings = {}, examDate = null) {
  const baseRetention = clamp(Number(settings?.requestRetention ?? DEFAULT_FSRS_SETTINGS.requestRetention), 0.7, 0.97);
  const baseMaxInterval = Math.max(1, Math.round(Number(settings?.maximumInterval ?? DEFAULT_FSRS_SETTINGS.maximumInterval)));
  const examCrunchMode = settings?.examCrunchMode !== undefined ? Boolean(settings.examCrunchMode) : true;

  const daysUntilExam = examDate ? getDaysUntilExam(nowInput, examDate) : null;
  if (examCrunchMode && daysUntilExam !== null && daysUntilExam >= 1) {
    const effectiveRetention = Math.max(baseRetention, 0.94);
    const sixtyPctCap = Math.max(1, Math.floor(daysUntilExam * 0.6));
    const preExamCap = daysUntilExam >= 2 ? Math.min(daysUntilExam - 1, sixtyPctCap) : 1;
    const effectiveMaxInterval = Math.min(baseMaxInterval, preExamCap);
    return {
      requestRetention: effectiveRetention,
      maximumInterval: effectiveMaxInterval,
      crunchApplied: true,
      daysUntilExam,
    };
  }

  return {
    requestRetention: baseRetention,
    maximumInterval: baseMaxInterval,
    crunchApplied: false,
    daysUntilExam,
  };
}

export function createEmptyFsrsState(nowInput = new Date()) {
  const nowIso = toDate(nowInput).toISOString();
  return {
    state: CardState.New,
    due: nowIso,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    lastReview: null,
    leech: false,
  };
}

/**
 * Power-law forgetting curve: R(t, S) = (1 + (19/81) * (t / S))^(-0.5)
 */
export function retrievability(elapsedDays, stability) {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  const t = Math.max(0, Number(elapsedDays) || 0);
  return Math.pow(1 + FSRS5_FACTOR * (t / stability), FSRS5_DECAY);
}

/**
 * Compute current card retrievability as of `nowInput`. Returns null for New cards.
 */
export function currentRetrievability(cardOrFsrs, nowInput = new Date()) {
  const fsrs = cardOrFsrs?.fsrs ?? cardOrFsrs;
  if (!fsrs || fsrs.state === CardState.New || !fsrs.stability || fsrs.stability <= 0) {
    return null;
  }
  const now = toDate(nowInput);
  const lastMs = fsrs.lastReview ? Date.parse(fsrs.lastReview) : Number.NaN;
  const elapsedDays = Number.isFinite(lastMs) ? Math.max(0, (now.getTime() - lastMs) / MS_PER_DAY) : 0;
  return roundTo(retrievability(elapsedDays, fsrs.stability), 4);
}

/**
 * Initial stability S_0(G) = max(0.1, w[G - 1])
 */
export function initStability(rating, weights = FSRS5_DEFAULT_WEIGHTS) {
  const idx = clamp(Math.round(Number(rating)) - 1, 0, 3);
  return Math.max(0.1, Number(weights[idx]));
}

/**
 * Initial difficulty D_0(G) = clamp(w4 - exp(w5 * (G - 1)) + 1, 1, 10)
 */
export function initDifficulty(rating, weights = FSRS5_DEFAULT_WEIGHTS) {
  const g = clamp(Math.round(Number(rating)), 1, 4);
  const d0 = weights[4] - Math.exp(weights[5] * (g - 1)) + 1;
  return clamp(d0, 1, 10);
}

/**
 * FSRS-5 difficulty update: linear damping + mean reversion towards D_0(4)
 */
export function nextDifficulty(difficulty, rating, weights = FSRS5_DEFAULT_WEIGHTS) {
  const d = clamp(Number(difficulty), 1, 10);
  const g = clamp(Math.round(Number(rating)), 1, 4);
  const deltaD = -weights[6] * (g - 3);
  const damped = d + deltaD * ((10 - d) / 9);
  const d0Easy = initDifficulty(Rating.Easy, weights);
  const nextD = weights[7] * d0Easy + (1 - weights[7]) * damped;
  return clamp(nextD, 1, 10);
}

/**
 * Same-day short-term stability S'_short(S, G) = max(0.1, S * exp(w17 * (G - 3 + w18)))
 */
export function shortTermStability(stability, rating, weights = FSRS5_DEFAULT_WEIGHTS) {
  const s = Math.max(0.1, Number(stability) || 0.1);
  const g = clamp(Math.round(Number(rating)), 1, 4);
  return Math.max(0.1, s * Math.exp(weights[17] * (g - 3 + weights[18])));
}

/**
 * Long-term recall stability S'_r(D, S, R, G) for Review cards with G in {2, 3, 4} and elapsedDays > 0
 */
export function nextRecallStability(difficulty, stability, r, rating, weights = FSRS5_DEFAULT_WEIGHTS) {
  const d = clamp(Number(difficulty), 1, 10);
  const s = Math.max(0.1, Number(stability) || 0.1);
  const ret = clamp(Number(r), 0, 1);
  const g = clamp(Math.round(Number(rating)), 2, 4);
  const hardPenalty = g === Rating.Hard ? weights[15] : 1;
  const easyBonus = g === Rating.Easy ? weights[16] : 1;
  const factor =
    Math.exp(weights[8]) *
    (11 - d) *
    Math.pow(s, -weights[9]) *
    (Math.exp(weights[10] * (1 - ret)) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(0.1, s * (1 + factor));
}

/**
 * Post-lapse forget stability S'_f(D, S, R) = min(S, max(0.1, w11 * D^(-w12) * ((S+1)^w13 - 1) * exp(w14*(1-R))))
 */
export function nextForgetStability(difficulty, stability, r, weights = FSRS5_DEFAULT_WEIGHTS) {
  const d = clamp(Number(difficulty), 1, 10);
  const s = Math.max(0.1, Number(stability) || 0.1);
  const ret = clamp(Number(r), 0, 1);
  const sf =
    weights[11] *
    Math.pow(d, -weights[12]) *
    (Math.pow(s + 1, weights[13]) - 1) *
    Math.exp(weights[14] * (1 - ret));
  return Math.min(s, Math.max(0.1, sf));
}

/**
 * Piecewise fuzz range helper matching FSRS-5 specification (§3.2.8).
 */
export function getFuzzRange(intervalDays, maxInterval = 365) {
  const I = Math.max(1, Number(intervalDays) || 1);
  const cap = Math.max(1, Math.round(maxInterval));
  if (I < 2.5) {
    const fixed = clamp(Math.round(I), 1, cap);
    return { min: fixed, max: fixed, delta: 0 };
  }
  const delta =
    1 +
    0.15 * Math.min(Math.max(I - 2.5, 0), 4.5) +
    0.1 * Math.min(Math.max(I - 7, 0), 13) +
    0.05 * Math.max(I - 20, 0);
  const minI = clamp(Math.round(I - delta), 2, cap);
  const maxI = clamp(Math.round(I + delta), minI, cap);
  return { min: minI, max: maxI, delta };
}

/**
 * Compute next interval in days for a given stability, target retention, maxInterval, and optional examDate.
 * Supports `{ enableFuzz, examCrunchMode, now, rng, minBound, maxBound }` via optional 5th argument.
 */
export function nextInterval(
  stability,
  requestRetention = 0.9,
  maxInterval = 365,
  examDate = null,
  options = {}
) {
  const now = options?.now ? toDate(options.now) : new Date();
  const effective = computeEffectiveParams(
    now,
    {
      requestRetention,
      maximumInterval: maxInterval,
      examCrunchMode: options?.examCrunchMode !== undefined ? options.examCrunchMode : true,
    },
    examDate
  );

  const s = Math.max(0.1, Number(stability) || 0.1);
  const raw = (s / FSRS5_FACTOR) * (Math.pow(effective.requestRetention, 1 / FSRS5_DECAY) - 1);
  let interval = clamp(Math.round(raw), 1, effective.maximumInterval);

  if (options?.enableFuzz && interval >= 2.5) {
    const { min, max } = getFuzzRange(interval, effective.maximumInterval);
    const boundedMin = options.minBound !== undefined ? Math.max(min, options.minBound) : min;
    const boundedMax = options.maxBound !== undefined ? Math.min(max, options.maxBound) : max;
    if (boundedMin <= boundedMax) {
      const randVal = typeof options.rng === "function" ? options.rng() : Math.random();
      const clampedRand = clamp(Number(randVal) || 0, 0, 0.999999999);
      interval = boundedMin + Math.floor(clampedRand * (boundedMax - boundedMin + 1));
    } else {
      interval = clamp(interval, 1, effective.maximumInterval);
    }
  }

  return clamp(interval, 1, effective.maximumInterval);
}

/**
 * Human-readable Chinese interval label for the 4 FSRS review buttons.
 */
export function formatIntervalLabel(intervalDays, intervalMinutes) {
  if (intervalDays && intervalDays >= 1) {
    if (intervalDays >= 365) {
      const years = (intervalDays / 365).toFixed(1).replace(/\.0$/, "");
      return `${years} 年`;
    }
    if (intervalDays >= 30) {
      const months = (intervalDays / 30).toFixed(1).replace(/\.0$/, "");
      return `${months} 个月`;
    }
    return `${Math.round(intervalDays)} 天`;
  }
  const mins = Math.max(1, Math.round(Number(intervalMinutes) || 1));
  if (mins >= 60) {
    const hours = (mins / 60).toFixed(1).replace(/\.0$/, "");
    return `${hours} 小时`;
  }
  return `${mins} 分钟`;
}

function learningSteps(settings, key) {
  const steps = Array.isArray(settings[key]) ? settings[key] : DEFAULT_FSRS_SETTINGS[key];
  return steps.map(n => clamp(Math.round(Number(n) || 1), 1, 720));
}

/**
 * Compute full 4-rating transition table for a card, guaranteeing monotonic intervals
 * (Again <= Hard <= Good <= Easy, and Easy > Good for graduated Review intervals when below maxInterval).
 */
function computeAllTransitions(card, nowInput = new Date(), settings = {}, examDate = null) {
  const now = toDate(nowInput);
  const nowMs = now.getTime();
  const weights = resolveWeights(settings);
  const merged = { ...DEFAULT_FSRS_SETTINGS, ...settings, weights };
  const effective = computeEffectiveParams(now, merged, examDate);
  const leechThreshold = Math.max(1, Math.round(Number(merged.leechThreshold ?? 6)));
  const enableFuzz = Boolean(merged.enableFuzz);

  const fsrs = card?.fsrs ? { ...createEmptyFsrsState(now), ...card.fsrs } : createEmptyFsrsState(now);
  const state = Number(fsrs.state ?? CardState.New);
  const reps = Number(fsrs.reps ?? 0);
  const lapses = Number(fsrs.lapses ?? 0);
  const cardId = String(card?.id || "anon");
  const dayKey = localDayNumber(now);

  const lastMs = fsrs.lastReview ? Date.parse(fsrs.lastReview) : Number.NaN;
  const elapsedDays =
    state === CardState.New || !Number.isFinite(lastMs)
      ? 0
      : Math.max(0, dayKey - localDayNumber(new Date(lastMs)));
  const rBefore = state === CardState.New ? 0 : retrievability(elapsedDays, fsrs.stability);

  const makeRng = (rating) => {
    if (typeof merged.rng === "function") return merged.rng;
    return () => seededRandom(`${cardId}|${reps}|${rating}|${dayKey}`);
  };

  const intervalOpts = (rating, extra = {}) => ({
    enableFuzz,
    examCrunchMode: merged.examCrunchMode,
    now,
    rng: makeRng(rating),
    ...extra,
  });

  const buildDayOutcome = (rating, nextState, newS, newD, intervalDays, nextLapses) => {
    const clampedDays = clamp(Math.round(intervalDays), 1, effective.maximumInterval);
    const dueIso = addLocalDays(now, clampedDays).toISOString();
    const isLeech = Boolean(fsrs.leech) || nextLapses >= leechThreshold;
    return {
      rating,
      nextState,
      intervalDays: clampedDays,
      intervalMinutes: clampedDays * 1440,
      label: formatIntervalLabel(clampedDays, clampedDays * 1440),
      due: dueIso,
      stability: roundTo(newS, 4),
      difficulty: roundTo(newD, 4),
      elapsedDays: roundTo(elapsedDays, 4),
      scheduledDays: clampedDays,
      reps: reps + 1,
      lapses: nextLapses,
      leech: isLeech,
      retrievabilityBefore: roundTo(rBefore, 4),
      crunchApplied: effective.crunchApplied,
    };
  };

  const buildMinuteOutcome = (rating, nextState, newS, newD, intervalMinutes, nextLapses, stepIndex = 0) => {
    const mins = Math.max(1, Math.round(intervalMinutes));
    const dueIso = new Date(nowMs + mins * MS_PER_MINUTE).toISOString();
    const isLeech = Boolean(fsrs.leech) || nextLapses >= leechThreshold;
    return {
      rating,
      nextState,
      stepIndex,
      intervalDays: 0,
      intervalMinutes: mins,
      label: formatIntervalLabel(0, mins),
      due: dueIso,
      stability: roundTo(newS, 4),
      difficulty: roundTo(newD, 4),
      elapsedDays: roundTo(elapsedDays, 4),
      scheduledDays: 0,
      reps: reps + 1,
      lapses: nextLapses,
      leech: isLeech,
      retrievabilityBefore: roundTo(rBefore, 4),
      crunchApplied: effective.crunchApplied,
    };
  };

  const curS = Math.max(0.1, Number(fsrs.stability) || initStability(Rating.Good, weights));
  const curD = clamp(Number(fsrs.difficulty) || initDifficulty(Rating.Good, weights), 1, 10);
  // Memory evolution depends on elapsed study days, independent of the learning step.
  const stability = (g) => {
    if (state === CardState.New) return initStability(g, weights);
    if (elapsedDays === 0) return shortTermStability(curS, g, weights);
    return g === Rating.Again
      ? nextForgetStability(curD, curS, rBefore, weights)
      : nextRecallStability(curD, curS, rBefore, g, weights);
  };
  const difficulty = (g) => state === CardState.New ? initDifficulty(g, weights) : nextDifficulty(curD, g, weights);
  const [sAgain, sHard, sGood, sEasy] = [1, 2, 3, 4].map(stability);
  const [dAgain, dHard, dGood, dEasy] = [1, 2, 3, 4].map(difficulty);
  const relearning = state === CardState.Relearning || state === CardState.Review;
  const steps = learningSteps(merged, relearning ? "relearningStepsMin" : "learningStepsMin");
  const learningState = relearning ? CardState.Relearning : CardState.Learning;
  const nextLapses = lapses + Number(state === CardState.Review);
  // Older snapshots lack stepIndex. Recover the scheduled step from the original delay.
  const delay = Math.round((Date.parse(fsrs.due) - lastMs) / MS_PER_MINUTE);
  const index = state === CardState.New ? 0 : clamp(
    Number.isInteger(fsrs.stepIndex) ? fsrs.stepIndex : steps.indexOf(delay), 0, Math.max(0, steps.length - 1)
  );

  // Bound the other two ratings against the actual Good interval, including fuzz.
  const interval = (s, rating, bounds) => nextInterval(
    s, merged.requestRetention, merged.maximumInterval, examDate, intervalOpts(rating, bounds)
  );
  const goodDays = interval(sGood, Rating.Good);
  const hardDays = Math.min(goodDays, interval(sHard, Rating.Hard, { maxBound: goodDays }));
  const easyMin = Math.min(goodDays + 1, effective.maximumInterval);
  const easyDays = Math.max(easyMin, interval(sEasy, Rating.Easy, { minBound: easyMin }));

  return {
    1: steps.length
      ? buildMinuteOutcome(1, learningState, sAgain, dAgain, steps[0], nextLapses)
      : buildDayOutcome(1, CardState.Review, sAgain, dAgain, Math.min(hardDays, interval(sAgain, Rating.Again)), nextLapses),
    2: state !== CardState.Review && steps.length
      ? buildMinuteOutcome(2, learningState, sHard, dHard, index > 0 ? steps[index]
          : Math.floor((steps[0] + (steps[1] ?? 2 * steps[0])) / 2), lapses, index)
      : buildDayOutcome(2, CardState.Review, sHard, dHard, hardDays, lapses),
    3: state !== CardState.Review && index + 1 < steps.length
      ? buildMinuteOutcome(3, learningState, sGood, dGood, steps[index + 1], lapses, index + 1)
      : buildDayOutcome(3, CardState.Review, sGood, dGood, goodDays, lapses),
    4: buildDayOutcome(Rating.Easy, CardState.Review, sEasy, dEasy, easyDays, lapses),
  };
}

/**
 * Preview all 4 rating buttons (1..4) for a card at `now`.
 */
export function previewRatings(card, now = new Date(), settings = {}, examDate = null) {
  const outcomes = computeAllTransitions(card, now, settings, examDate);
  const result = {};
  for (const r of [1, 2, 3, 4]) {
    const o = outcomes[r];
    const dueDateObj = new Date(o.due);
    const nextDate = Number.isFinite(dueDateObj.getTime())
      ? `${dueDateObj.getFullYear()}-${String(dueDateObj.getMonth() + 1).padStart(2, "0")}-${String(dueDateObj.getDate()).padStart(2, "0")}`
      : null;
    result[r] = {
      rating: r,
      intervalDays: o.intervalDays,
      intervalMinutes: o.intervalMinutes,
      label: o.label,
      due: o.due,
      nextDue: o.due,
      nextDueIso: o.due,
      nextDate,
      nextState: o.nextState,
      stability: o.stability,
      difficulty: o.difficulty,
      leech: o.leech,
      crunchApplied: o.crunchApplied,
    };
  }
  return result;
}

/**
 * Pure FSRS-5 card scheduler. Returns updated card copy, updated fsrs snapshot, and transition details.
 */
export function scheduleCard(card, rating, now = new Date(), settings = {}, examDate = null) {
  const r = Number(rating);
  if (![1, 2, 3, 4].includes(r)) {
    throw new Error(`Invalid FSRS rating '${rating}'. Expected 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy).`);
  }
  const nowDate = toDate(now);
  const nowIso = nowDate.toISOString();
  const prevFsrs = card?.fsrs ? { ...createEmptyFsrsState(nowDate), ...card.fsrs } : createEmptyFsrsState(nowDate);
  const outcomes = computeAllTransitions(card, nowDate, settings, examDate);
  const chosen = outcomes[r];

  const nextFsrs = {
    state: chosen.nextState,
    ...(chosen.stepIndex !== undefined ? { stepIndex: chosen.stepIndex } : {}),
    due: chosen.due,
    stability: chosen.stability,
    difficulty: chosen.difficulty,
    elapsedDays: chosen.elapsedDays,
    scheduledDays: chosen.scheduledDays,
    reps: chosen.reps,
    lapses: chosen.lapses,
    lastReview: nowIso,
    leech: chosen.leech,
  };

  const updatedCard = {
    ...(card || {}),
    fsrs: nextFsrs,
    updatedAt: nowIso,
  };

  return {
    card: updatedCard,
    fsrs: nextFsrs,
    outcome: chosen,
    logDelta: {
      rating: r,
      stateBefore: prevFsrs.state,
      stateAfter: nextFsrs.state,
      stabilityBefore: prevFsrs.stability,
      stabilityAfter: nextFsrs.stability,
      difficultyBefore: prevFsrs.difficulty,
      difficultyAfter: nextFsrs.difficulty,
      elapsedDays: nextFsrs.elapsedDays,
      scheduledDays: nextFsrs.scheduledDays,
      intervalMinutes: chosen.intervalMinutes,
      retrievabilityBefore: chosen.retrievabilityBefore,
      leechTriggered: !prevFsrs.leech && nextFsrs.leech,
      crunchApplied: chosen.crunchApplied,
    },
  };
}
