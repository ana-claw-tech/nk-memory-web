// Learning plan: weakness scoring and daily task computation. Pure functions
// over store collections — no store access, no side effects, node-testable.
import { isDue } from "./scheduler.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Heuristic starting weights (per 2026-07-06 review ruling: constants first,
// tune after two weeks of real usage data). This is a ranking, not a
// measurement.
export const WEAKNESS_WEIGHTS = Object.freeze({
  again: 3.0,
  hard: 1.5,
  overduePerDay: 0.1,
  overdueCapDays: 30,
  practiceHard: 1.0,
  replayOverTwo: 0.5,
  lapse: 0.5,
});
export const WEAKNESS_WINDOW_DAYS = 30;
// Per-log cap so idling on the practice page cannot inflate minutes.
export const PRACTICE_DURATION_CAP_MS = 5 * 60 * 1000;
export const DEFAULT_PLAN_VALUES = Object.freeze({
  newPerDay: 20,
  shadowMinutesPerDay: 10,
  weakPerDay: 6,
});

export function startOfDay(now) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day;
}

function aggregateSignals({ reviewLogs, practiceLogs, now }) {
  const windowStart = now.getTime() - WEAKNESS_WINDOW_DAYS * DAY_MS;
  const dayStart = startOfDay(now).getTime();
  const byCard = new Map();
  const entry = (cardId) => {
    if (!byCard.has(cardId)) {
      byCard.set(cardId, { again: 0, hard: 0, practiceHard: 0, replays: 0, drilledToday: false });
    }
    return byCard.get(cardId);
  };
  for (const log of reviewLogs) {
    if (new Date(log.answeredAt).getTime() < windowStart) continue;
    const item = entry(log.cardId);
    if (log.rating === "again") item.again += 1;
    else if (log.rating === "hard") item.hard += 1;
    item.replays += log.replayCount ?? 0;
  }
  for (const log of practiceLogs) {
    const time = new Date(log.createdAt).getTime();
    const item = entry(log.cardId);
    if (time >= windowStart) {
      if (log.selfRating === "hard") item.practiceHard += 1;
      item.replays += log.playCount ?? 0;
    }
    if (time >= dayStart && log.mode === "drill") item.drilledToday = true;
  }
  return byCard;
}

// Scores every non-new card; returns top `limit` with score > 0, each with
// human-readable reasons (top-2 contributing signals) for explainability.
export function scoreWeakCards({ cards, reviewLogs, practiceLogs, now, limit = 6 }) {
  const signals = aggregateSignals({ reviewLogs, practiceLogs, now });
  const W = WEAKNESS_WEIGHTS;
  const scored = [];
  for (const card of cards) {
    if (card.state === "new") continue;
    const s = signals.get(card.id) ?? { again: 0, hard: 0, practiceHard: 0, replays: 0, drilledToday: false };
    if (s.drilledToday) continue; // already drilled today — don't queue again
    const overdueDays = Math.max(0, Math.floor((now.getTime() - new Date(card.dueAt).getTime()) / DAY_MS));
    const cappedOverdue = Math.min(overdueDays, W.overdueCapDays);
    const replayExtra = Math.max(s.replays - 2, 0);
    const parts = [
      { value: s.again * W.again, reason: `again×${s.again}` },
      { value: s.hard * W.hard, reason: `困难×${s.hard}` },
      { value: cappedOverdue * W.overduePerDay, reason: `逾期${cappedOverdue}天` },
      { value: s.practiceHard * W.practiceHard, reason: `练习吃力×${s.practiceHard}` },
      { value: replayExtra * W.replayOverTwo, reason: `重听${s.replays}次` },
      { value: (card.lapses ?? 0) * W.lapse, reason: `历史遗忘${card.lapses}次` },
    ].filter((part) => part.value > 0);
    const score = parts.reduce((sum, part) => sum + part.value, 0);
    if (score <= 0) continue;
    parts.sort((a, b) => b.value - a.value);
    scored.push({
      cardId: card.id,
      score: Math.round(score * 100) / 100,
      reasons: parts.slice(0, 2).map((part) => part.reason),
      dueAt: card.dueAt,
    });
  }
  scored.sort((a, b) => b.score - a.score || new Date(a.dueAt) - new Date(b.dueAt));
  return scored.slice(0, limit).map(({ dueAt, ...rest }) => rest);
}

// Today's coach-page task list, derived entirely from logs — there is no
// mutable "daily state" object to keep consistent.
export function computeTodayStatus({ cards, reviewLogs, practiceLogs, plan, hasAudioCards, weakAvailable, now }) {
  const dayStart = startOfDay(now).getTime();
  const tomorrowStart = dayStart + DAY_MS;
  const dayAfterStart = tomorrowStart + DAY_MS;

  let reviewsToday = 0;
  let newToday = 0;
  for (const log of reviewLogs) {
    if (new Date(log.answeredAt).getTime() < dayStart) continue;
    if (log.beforeState?.state === "new") newToday += 1;
    else reviewsToday += 1;
  }

  let shadowMsToday = 0;
  let drillsToday = 0;
  for (const log of practiceLogs) {
    if (new Date(log.createdAt).getTime() < dayStart) continue;
    if (log.mode === "shadow") shadowMsToday += Math.min(log.durationMs ?? 0, PRACTICE_DURATION_CAP_MS);
    else if (log.mode === "drill") drillsToday += 1;
  }

  let dueNowReview = 0;
  let newRemaining = 0;
  let overdueCards = 0;
  let tomorrowDue = 0;
  for (const card of cards) {
    if (card.state === "new") {
      newRemaining += 1;
      continue;
    }
    const dueTime = new Date(card.dueAt).getTime();
    if (isDue(card, now)) {
      dueNowReview += 1;
      if (dueTime < dayStart) overdueCards += 1;
    } else if (dueTime >= tomorrowStart && dueTime < dayAfterStart) {
      tomorrowDue += 1;
    }
  }

  const tasks = [
    { key: "due", title: "到期复习", unit: "张", target: reviewsToday + dueNowReview, done: reviewsToday },
    { key: "new", title: "新学", unit: "张", target: Math.min(plan.newPerDay, newToday + newRemaining), done: newToday },
  ];
  if (hasAudioCards) {
    tasks.push({
      key: "shadow",
      title: "跟读",
      unit: "分钟",
      target: plan.shadowMinutesPerDay,
      done: Math.floor(shadowMsToday / 60000),
    });
  }
  tasks.push({
    key: "weak",
    title: "弱点强化",
    unit: "张",
    target: Math.min(plan.weakPerDay, drillsToday + weakAvailable),
    done: drillsToday,
  });

  const actionable = tasks.filter((task) => task.target > 0);
  const completed = actionable.length > 0 && actionable.every((task) => task.done >= task.target);
  return {
    date: new Date(dayStart).toISOString().slice(0, 10),
    tasks,
    completed,
    debt: { overdueCards },
    tomorrowDue,
    shadowMsToday,
  };
}

// Streak v1 (honest simplification): consecutive days with ANY study activity
// (review or practice). Task-level historical completion would need each
// day's plan targets, which we do not snapshot.
export function computeStreak({ reviewLogs, practiceLogs, now }) {
  const activeDays = new Set();
  for (const log of reviewLogs) activeDays.add(startOfDay(new Date(log.answeredAt)).getTime());
  for (const log of practiceLogs) activeDays.add(startOfDay(new Date(log.createdAt)).getTime());

  const today = startOfDay(now).getTime();
  let cursor = activeDays.has(today) ? today : today - DAY_MS;
  let streakDays = 0;
  while (activeDays.has(cursor)) {
    streakDays += 1;
    cursor -= DAY_MS;
  }
  let weekActiveDays = 0;
  for (let i = 0; i < 7; i += 1) {
    if (activeDays.has(today - i * DAY_MS)) weekActiveDays += 1;
  }
  return { streakDays, weekActiveDays };
}
