import { CardState, Rating } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_DAY = 1;
const EASY_GRADUATION_DAYS = 4;
const MIN_EASE = 1.3;

function addMs(date, ms) {
  return new Date(date.getTime() + ms);
}

function addDays(date, days) {
  return addMs(date, days * DAY_MS);
}

export function isDue(card, now = new Date()) {
  return new Date(card.dueAt).getTime() <= now.getTime();
}

export function answerCard(card, rating, answeredAt = new Date()) {
  const before = structuredClone(card);
  const next = structuredClone(card);
  next.reps += 1;

  if (rating === Rating.AGAIN) {
    next.state = CardState.LEARNING;
    next.lapses += before.state === CardState.REVIEW ? 1 : 0;
    next.intervalDays = 0;
    next.learningStep = 0;
    next.dueAt = addMs(answeredAt, TEN_MINUTES_MS).toISOString();
  } else if (rating === Rating.HARD) {
    if (before.state === CardState.NEW || before.state === CardState.LEARNING) {
      next.state = CardState.LEARNING;
      next.learningStep = before.learningStep ?? 0;
      next.intervalDays = 0;
      next.ease = Math.max(MIN_EASE, before.ease - 0.15);
      next.dueAt = addMs(answeredAt, TEN_MINUTES_MS).toISOString();
    } else {
      next.state = CardState.REVIEW;
      next.intervalDays = Math.max(ONE_DAY, Math.ceil(before.intervalDays * 1.2));
      next.ease = Math.max(MIN_EASE, before.ease - 0.15);
      next.dueAt = addDays(answeredAt, next.intervalDays).toISOString();
    }
  } else if (rating === Rating.GOOD) {
    next.state = CardState.REVIEW;
    next.learningStep = null;
    next.intervalDays = before.intervalDays === 0 ? ONE_DAY : Math.ceil(before.intervalDays * before.ease);
    next.dueAt = addDays(answeredAt, next.intervalDays).toISOString();
  } else if (rating === Rating.EASY) {
    next.state = CardState.REVIEW;
    next.learningStep = null;
    next.ease = before.ease + 0.15;
    next.intervalDays = before.intervalDays === 0 ? EASY_GRADUATION_DAYS : Math.ceil(before.intervalDays * next.ease * 1.3);
    next.dueAt = addDays(answeredAt, next.intervalDays).toISOString();
  } else {
    throw new Error(`unknown rating: ${rating}`);
  }

  return { before, after: next };
}
