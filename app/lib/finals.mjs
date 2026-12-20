import { addLocalDays } from "./fsrs.mjs";

export const DEFAULT_DAILY_MINUTES = 120;
export const DEFAULT_MINUTES_PER_CARD = 2;
export const DEFAULT_MINUTES_PER_MISTAKE = 5;
export const DEFAULT_MINUTES_PER_NEW_CARD = 2;

export function calculateRequiredExamScore({ regularScore, finalWeight, targetScore = 90 } = {}) {
  const target = Number(targetScore);
  const weight = Number(finalWeight);
  const regular = regularScore === null || regularScore === undefined || regularScore === "" ? null : Number(regularScore);
  const roundingRule = "向上取整 (Math.ceil)";

  if (!Number.isFinite(target) || target < 0 || target > 100) {
    return {
      ok: false,
      status: "invalid",
      required: null,
      roundingRule,
      formula: "总评 = 平时分 × (1 - 期末占比) + 卷面分 × 期末占比",
      explanation: "目标总评需在 0–100 之间。",
    };
  }
  if (!Number.isFinite(weight) || weight <= 0 || weight > 100) {
    return {
      ok: true,
      status: "zero_weight",
      required: null,
      regularScore: regular,
      finalWeight: Number.isFinite(weight) ? weight : 0,
      targetScore: target,
      roundingRule,
      formula: "总评 = 平时分 × (1 - 期末占比) + 卷面分 × 期末占比",
      explanation: "期末卷面占比为 0%（或无效），无法通过卷面分反推目标成绩，请先核对课程大纲的期末权重。",
    };
  }
  if (regular === null || !Number.isFinite(regular) || regular < 0 || regular > 100) {
    return {
      ok: true,
      status: "missing_regular",
      required: null,
      regularScore: null,
      finalWeight: weight,
      targetScore: target,
      roundingRule,
      formula: `目标 ${target} = 平时分 × ${100 - weight}% + 卷面分 × ${weight}%`,
      explanation: "尚未填写平时成绩；可先保存考场信息，填写平时分后即可按加权公式测算所需卷面分。",
    };
  }

  const rawRequired = (target - regular * (1 - weight / 100)) / (weight / 100);
  const required = Math.max(0, Math.ceil(rawRequired - 1e-9));
  const formula = `(${target} - ${regular} × ${100 - weight}%) ÷ ${weight}% = ${rawRequired.toFixed(2)} → 向上取整 ${required} 分`;

  if (required === 0) {
    return {
      ok: true,
      status: "already_sufficient",
      required: 0,
      rawRequired: Math.round(rawRequired * 100) / 100,
      regularScore: regular,
      finalWeight: weight,
      targetScore: target,
      roundingRule,
      formula,
      explanation: `当前平时分贡献 ${(regular * (1 - weight / 100)).toFixed(1)} 分，已达到目标 ${target} 分（仍需注意课程最低卷面及格线要求，非保过承诺）。`,
    };
  }
  if (required > 100) {
    return {
      ok: true,
      status: "unreachable",
      required,
      rawRequired: Math.round(rawRequired * 100) / 100,
      regularScore: regular,
      finalWeight: weight,
      targetScore: target,
      roundingRule,
      formula,
      explanation: `即使卷面考 100 分，加权总评最高为 ${(regular * (1 - weight / 100) + weight).toFixed(1)} 分，无法达到 ${target} 分（仅作算术估算，请核对是否有加分或调分规则）。`,
    };
  }

  return {
    ok: true,
    status: "ok",
    required,
    rawRequired: Math.round(rawRequired * 100) / 100,
    regularScore: regular,
    finalWeight: weight,
    targetScore: target,
    roundingRule,
    formula,
    explanation: `按期末占比 ${weight}%、向上取整估算，卷面至少需要 ${required} 分；此为算术测算，不构成保过承诺。`,
  };
}

function buildReason({ c, left, kind, itemCount, totalPending, isPinned, examTime }) {
  const parts = [];
  if (isPinned) parts.push("已手动优先锁定该科");
  if (left === 0) parts.push(examTime ? `今天 ${examTime} 开考` : "今天考试");
  else if (left === 1) parts.push("明早/明天开考");
  else if (left !== null && left <= 3) parts.push(`距考仅 ${left} 天`);
  else if (left !== null) parts.push(`距考 ${left} 天`);
  else parts.push("未设考期，按常规节奏排入");

  if (kind === "mistakes") {
    parts.push(`有 ${totalPending} 道高危错题待清理（本块先做 ${itemCount} 道）`);
  } else if (kind === "fsrs") {
    parts.push(`有 ${totalPending} 张到期卡待巩固（本块先刷 ${itemCount} 张）`);
  } else if (kind === "new") {
    parts.push(`今日尚有新卡额度，推进 ${itemCount} 张新卡`);
  } else if (kind === "exam") {
    parts.push("考前先闭卷自测暴露真实盲区");
  } else if (kind === "chapter") {
    parts.push("按考纲权重补齐未学章节");
  } else if (kind === "materials") {
    parts.push("尚无闪卡与大纲，先导入或核对讲义");
  }
  return `${c.name}：${parts.join("，")}。`;
}

// Allocate small, actionable blocks with strict item-budget conservation.
// A downstream day is a read-only forecast. Nothing here marks chapters,
// advances FSRS, or writes study sessions.
export function buildFinalsWeek(
  courses,
  today,
  dailyMinutes,
  focused,
  newAllowance,
  dailyNewLimit,
  options = {}
) {
  const savedDailyMinutes = Math.min(600, Math.max(15, Math.round(Number(dailyMinutes) || DEFAULT_DAILY_MINUTES)));
  const hasTempBudget = options.todayBudgetMin !== undefined && options.todayBudgetMin !== null && options.todayBudgetMin !== "";
  const tempTodayBudget = hasTempBudget
    ? Math.min(600, Math.max(5, Math.round(Number(options.todayBudgetMin) || savedDailyMinutes)))
    : null;
  const budget = savedDailyMinutes;

  const minsPerCard = Number.isFinite(Number(options.minutesPerCard)) && Number(options.minutesPerCard) > 0
    ? Number(options.minutesPerCard)
    : DEFAULT_MINUTES_PER_CARD;
  const minsPerMistake = Number.isFinite(Number(options.minutesPerMistake)) && Number(options.minutesPerMistake) > 0
    ? Number(options.minutesPerMistake)
    : DEFAULT_MINUTES_PER_MISTAKE;
  const minsPerNew = Number.isFinite(Number(options.minutesPerNewCard)) && Number(options.minutesPerNewCard) > 0
    ? Number(options.minutesPerNewCard)
    : minsPerCard;
  const isCardEstimated = options.cardDurationSampleCount !== undefined ? Number(options.cardDurationSampleCount) < 5 : true;
  const isMistakeEstimated = options.mistakeDurationSampleCount !== undefined ? Number(options.mistakeDurationSampleCount) < 5 : true;

  const pinnedCourseId = options.pinnedCourseId ? String(options.pinnedCourseId).trim() : "";
  const deferredSet = new Set(
    Array.isArray(options.deferredCourseIds)
      ? options.deferredCourseIds.map((x) => String(x || "").trim()).filter(Boolean)
      : []
  );

  const weights = { high: 3, medium: 2, low: 1 };
  const work = courses
    .filter((c) => c.daysUntilExam === null || c.daysUntilExam >= 0)
    .map((c) => ({
      c,
      chapters: (c.chapters || [])
        .filter((ch) => !ch.done)
        .sort((a, b) => (weights[b.weight] || 2) - (weights[a.weight] || 2)),
      chapter: 0,
      mistakes: Math.max(0, Math.floor(Number(c.riskCount || 0))),
      due: Math.max(0, Math.floor(Number(c.dueCards || 0))),
      fresh: Math.max(0, Math.floor(Number(c.visibleNew || 0))),
      needsMaterials: !c.totalChapters && !c.totalCards && !c.riskCount,
      tested: Boolean(c.tested),
      spent: 0,
      remainder: null,
    }));

  const days = [];
  let taskCounter = 0;

  for (let offset = 0; offset < 7; offset++) {
    if (offset) newAllowance = dailyNewLimit;
    const date = addLocalDays(today, offset);
    const dateKey = [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");

    const day = {
      date: dateKey,
      exams: [],
      conflicts: [],
      warnings: [],
      tasks: [],
      minutes: 0,
      shortfalls: [],
      unscheduledTotals: { due: 0, mistakes: 0, fresh: 0 },
    };

    const available = offset === 0
      ? (tempTodayBudget !== null ? tempTodayBudget : Math.max(0, budget - focused))
      : budget;
    const startMinute = offset ? 0 : today.getHours() * 60 + today.getMinutes() + (today.getSeconds() ? 1 : 0);
    const examTimes = new Map();
    const examsToday = [];
    const active = work.filter(({ c }) => c.daysUntilExam === null || c.daysUntilExam >= offset);

    for (const item of active) {
      item.spent = offset ? 0 : (item.c.focusToday || 0);
      item.deadline = Infinity;
      item.examDurationUnknown = false;
      if (item.c.daysUntilExam === offset) {
        const { name, examTime, examRoom, examDurationMin } = item.c;
        examsToday.push(item.c);
        day.exams.push([name, examTime, examRoom].filter(Boolean).join(" "));
        if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(examTime || "")) {
          const [h, m] = examTime.split(":").map(Number);
          item.deadline = h * 60 + m - startMinute;
          if (!examTimes.has(examTime)) examTimes.set(examTime, []);
          examTimes.get(examTime).push(name);
          if (!examDurationMin) item.examDurationUnknown = true;
          if (offset === 0 && item.deadline > 0 && item.deadline < 5) {
            day.warnings.push(`${name} 距开考仅剩 ${item.deadline} 分钟，时间不足以安排新学习块，建议直接准备进考场。`);
          }
        } else {
          item.examDurationUnknown = true;
        }
      }
    }

    for (const [time, names] of examTimes) {
      if (names.length > 1) day.conflicts.push(`${time} ${names.join("、")}`);
    }
    if (examsToday.length > 1 && day.conflicts.length === 0) {
      const hasUnknownDuration = examsToday.some((c) => !c.examDurationMin);
      if (hasUnknownDuration) {
        day.warnings.push(`当日有多门考试（${examsToday.map((c) => c.name).join("、")}），因未填考试时长，无法自动核验考试时段是否重叠。`);
      } else {
        day.warnings.push(`当日安排了 ${examsToday.length} 门考试（${examsToday.map((c) => c.name).join("、")}），请注意考间衔接。`);
      }
    } else if (examsToday.length === 1 && !examsToday[0].examDurationMin && examsToday[0].examTime) {
      day.warnings.push(`${examsToday[0].name} 未填考试时长，若当日新增其他考试将无法检查时段重叠。`);
    }

    function candidate(item) {
      const remaining = Math.min(available, item.deadline) - day.minutes;
      if (remaining < 5) return null;
      const { c, mistakes, due, chapters, chapter, tested, fresh } = item;
      const left = c.daysUntilExam === null ? null : c.daysUntilExam - offset;
      const isDeferred = deferredSet.has(c.id);
      const isPinned = pinnedCourseId && pinnedCourseId === c.id;

      // Never schedule a course after its known exam start time
      if (item.deadline <= 0) return null;

      const test = !tested && c.totalCards && left !== null && left <= 2;
      let task = null;

      if (item.remainder) {
        task = item.remainder;
      } else if (mistakes > 0) {
        const blockCapMin = Math.min(remaining, 30);
        const canFit = Math.max(1, Math.floor(blockCapMin / minsPerMistake));
        const itemCount = Math.min(mistakes, canFit);
        const cost = Math.min(remaining, Math.max(5, Math.round(itemCount * minsPerMistake)));
        if (remaining >= minsPerMistake || (mistakes === 1 && remaining >= 5)) {
          task = {
            kind: "mistakes",
            label: `重做 ${itemCount} 道高危错题`,
            cost,
            itemCount,
            totalItems: mistakes,
            totalPending: mistakes,
            minutesPerItem: minsPerMistake,
            isEstimated: isMistakeEstimated,
            scope: { courseId: c.id, mode: "mistakes", filter: "high_risk", limit: itemCount },
          };
        }
      } else if (due > 0) {
        const blockCapMin = Math.min(remaining, 30);
        const canFit = Math.floor(blockCapMin / minsPerCard);
        if (canFit >= 1) {
          const itemCount = Math.min(due, canFit);
          const cost = Math.min(remaining, Math.max(Math.round(minsPerCard), Math.round(itemCount * minsPerCard)));
          task = {
            kind: "fsrs",
            label: `复习 ${itemCount} 张到期卡`,
            cost,
            itemCount,
            totalItems: due,
            totalPending: due,
            minutesPerItem: minsPerCard,
            isEstimated: isCardEstimated,
            scope: { courseId: c.id, mode: "fsrs", filter: "due", limit: itemCount },
          };
        }
      } else if (item.needsMaterials) {
        task = {
          kind: "materials",
          label: "核对考试范围，整理讲义与往年题",
          cost: 15,
          itemCount: 1,
          totalItems: 1,
          totalPending: 1,
          minutesPerItem: 15,
          isEstimated: true,
          scope: { courseId: c.id, mode: "library" },
        };
      } else if (test && left <= 1) {
        task = {
          kind: "exam",
          label: "闭卷自测与订正",
          cost: 15,
          itemCount: Math.min(10, c.totalCards || 10),
          totalItems: Math.min(10, c.totalCards || 10),
          totalPending: Math.min(10, c.totalCards || 10),
          minutesPerItem: 1.5,
          isEstimated: true,
          scope: { courseId: c.id, mode: "exam", limit: 10 },
        };
      } else if (chapter < chapters.length) {
        const ch = chapters[chapter];
        task = {
          kind: "chapter",
          chapterId: ch.id,
          label: `${ch.weight === "high" ? "重点" : "梳理"} · ${ch.title}`,
          cost: 25,
          itemCount: 1,
          totalItems: chapters.length - chapter,
          totalPending: chapters.length - chapter,
          minutesPerItem: 25,
          isEstimated: true,
          scope: { courseId: c.id, mode: "chapter", chapterId: ch.id },
        };
      } else if (test) {
        task = {
          kind: "exam",
          label: "闭卷自测与订正",
          cost: 15,
          itemCount: Math.min(10, c.totalCards || 10),
          totalItems: Math.min(10, c.totalCards || 10),
          totalPending: Math.min(10, c.totalCards || 10),
          minutesPerItem: 1.5,
          isEstimated: true,
          scope: { courseId: c.id, mode: "exam", limit: 10 },
        };
      } else if (fresh > 0 && newAllowance > 0) {
        const canFit = Math.floor(Math.min(remaining, 30) / minsPerNew);
        const count = Math.min(fresh, newAllowance, 15, canFit);
        if (count >= 1) {
          const cost = Math.min(remaining, Math.max(Math.round(minsPerNew), Math.round(count * minsPerNew)));
          task = {
            kind: "new",
            label: `学习 ${count} 张新卡`,
            cost,
            count,
            itemCount: count,
            totalItems: fresh,
            totalPending: fresh,
            minutesPerItem: minsPerNew,
            isEstimated: isCardEstimated,
            scope: { courseId: c.id, mode: "fsrs", filter: "new", limit: count },
          };
        }
      } else if (!tested && c.totalCards && (left === null || left > 6)) {
        task = {
          kind: "exam",
          label: "闭卷自测与订正",
          cost: 15,
          itemCount: Math.min(10, c.totalCards || 10),
          totalItems: Math.min(10, c.totalCards || 10),
          totalPending: Math.min(10, c.totalCards || 10),
          minutesPerItem: 1.5,
          isEstimated: true,
          scope: { courseId: c.id, mode: "exam", limit: 10 },
        };
      }

      if (!task) return null;
      if (task.kind === "exam" && remaining < 15) return null;

      const urgency = left === null
        ? 1
        : 2 + 16 / (left + 1) + (item.deadline <= available ? 60 / (1 + remaining / 60) : 0);
      const difficulty = 1 + Math.min(1, mistakes / 4 + due / 40) + (chapters[chapter]?.weight === "high" ? 0.25 : 0);
      let score = (urgency * difficulty) / (1 + item.spent / 25);
      if (isPinned) score *= 100;
      if (isDeferred) score *= 0.05;
      return { item, task, left, isPinned, score };
    }

    while (available - day.minutes >= 5) {
      let best = null;
      for (const item of active) {
        const next = candidate(item);
        if (next && (!best || next.score > best.score)) best = next;
      }
      if (!best) break;
      const { item, task, left, isPinned } = best;
      const maxAllowable = Math.min(available, item.deadline) - day.minutes;
      const minutes = Math.min(task.cost, maxAllowable);
      if (minutes <= 0) break;

      let actualItemCount = task.itemCount || 1;
      let unscheduledRemainder = 0;

      if (task.kind === "mistakes") {
        actualItemCount = Math.min(item.mistakes, Math.max(1, Math.floor(minutes / minsPerMistake)));
        item.mistakes = Math.max(0, item.mistakes - actualItemCount);
        unscheduledRemainder = item.mistakes;
      } else if (task.kind === "fsrs") {
        actualItemCount = Math.min(item.due, Math.max(1, Math.floor(minutes / minsPerCard)));
        item.due = Math.max(0, item.due - actualItemCount);
        unscheduledRemainder = item.due;
      } else if (task.kind === "new") {
        actualItemCount = Math.min(item.fresh, newAllowance, Math.max(1, Math.floor(minutes / minsPerNew)));
        item.fresh = Math.max(0, item.fresh - actualItemCount);
        newAllowance = Math.max(0, newAllowance - actualItemCount);
        unscheduledRemainder = item.fresh;
      } else if (minutes < task.cost) {
        item.remainder = { ...task, cost: task.cost - minutes, label: `继续 · ${task.label.replace(/^继续 · /, "")}` };
        unscheduledRemainder = 1;
      } else {
        item.remainder = null;
        if (task.kind === "chapter") {
          item.chapter++;
          unscheduledRemainder = Math.max(0, item.chapters.length - item.chapter);
        }
        if (task.kind === "materials") item.needsMaterials = false;
        if (task.kind === "exam") item.tested = true;
      }

      const taskId = `task_${dateKey}_${++taskCounter}`;
      const label = task.kind === "fsrs"
        ? `复习 ${actualItemCount} 张到期卡`
        : task.kind === "mistakes"
          ? `重做 ${actualItemCount} 道高危错题`
          : task.kind === "new"
            ? `学习 ${actualItemCount} 张新卡`
            : task.label;

      day.tasks.push({
        id: taskId,
        taskId,
        courseId: item.c.id,
        name: item.c.name,
        left,
        examTime: item.c.examTime || "",
        examDurationUnknown: Boolean(item.examDurationUnknown),
        ...task,
        label,
        count: task.kind === "new" ? actualItemCount : task.count,
        itemCount: actualItemCount,
        unscheduledRemainder,
        minutes,
        reason: buildReason({
          c: item.c,
          left,
          kind: task.kind,
          itemCount: actualItemCount,
          totalPending: task.totalPending ?? actualItemCount + unscheduledRemainder,
          isPinned,
          examTime: item.c.examTime,
        }),
      });
      day.minutes += minutes;
      item.spent += minutes;
    }

    for (const item of active) {
      day.unscheduledTotals.due += item.due;
      day.unscheduledTotals.mistakes += item.mistakes;
      day.unscheduledTotals.fresh += item.fresh;
      if (
        item.deadline > 0 &&
        item.c.daysUntilExam === offset &&
        (item.remainder || item.mistakes || item.due || item.needsMaterials || item.chapter < item.chapters.length || (!item.tested && item.c.totalCards))
      ) {
        day.shortfalls.push(item.c.name);
      }
    }

    days.push(day);
  }

  return {
    budget,
    savedBudget: savedDailyMinutes,
    todayBudget: tempTodayBudget !== null ? tempTodayBudget : Math.max(0, budget - focused),
    temporaryBudgetActive: tempTodayBudget !== null,
    focused,
    pinnedCourseId: pinnedCourseId || null,
    deferredCourseIds: [...deferredSet],
    minutesPerCard: minsPerCard,
    minutesPerMistake: minsPerMistake,
    isEstimated: isCardEstimated,
    days,
  };
}
