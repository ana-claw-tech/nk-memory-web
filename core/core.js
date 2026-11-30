import { nextId } from "./id.js";
import { Capability, createAuditLog, isValidActor, RiskLevel } from "./audit.js";
import { AgentCapabilities, requiresUserConfirmation } from "./capabilities.js";
import {
  ConfirmationStatus,
  DEFAULT_CONFIRMATION_TTL_MS,
  hashConfirmationInput,
  isConfirmationExpired,
} from "./confirmations.js";
import { invocationError } from "./errors.js";
import { IMPORT_MAX_ROWS } from "./import_notes.js";
import { countAudioRefs, noteHasAudio } from "./media.js";
import { proposeMemoryDrafts } from "./memory_inbox.js";
import { expandProgressLogs, validateRowProgress } from "./pack_progress.js";
import { PRACTICE_DURATION_CAP_MS, computeStreak, computeTodayStatus, scoreWeakCards, startOfDay } from "./plan.js";
import { renderCard as renderCardHtml } from "./renderer.js";
import { answerCard as scheduleAnswer, isDue } from "./scheduler.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// YYYY-MM-DD in local time (study days follow the learner's clock, like plan.js).
function localDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
// Review-ahead horizon cap: ten years is "everything", which is what browse mode wants.
const MAX_AHEAD_DAYS = 3650;
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const ALL_DAYS_OF_WEEK = Object.freeze([0, 1, 2, 3, 4, 5, 6]);

function sameStringSet(left, right) {
  const normalize = (values) =>
    [...new Set((Array.isArray(values) ? values : []).map((value) => String(value)))].sort();
  const a = normalize(left);
  const b = normalize(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

// Whitespace-insensitive text equality. Packs flatten tabs and newlines to
// spaces (TSV cannot carry them), so a note that differs only in that way is
// the same note, not an edit — and its local text is left as it is.
function sameVisibleText(left, right) {
  const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  return normalize(left) === normalize(right);
}

// One pass over the store before an import so every row resolves in O(1):
// notes by stable source id, source-less notes by (deck, normalized text,
// tags) for the legacy content match, and cards by note for progress.
function legacyContentKey(deckId, front, back, tags) {
  const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const tagKey = [...new Set((Array.isArray(tags) ? tags : []).map((value) => String(value)))]
    .sort()
    .join("\u0001");
  return `${deckId}\u0000${normalize(front)}\u0000${normalize(back)}\u0000${tagKey}`;
}

function pushIndex(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function buildNoteIndex(store) {
  const bySourceId = new Map();
  const legacyByContent = new Map();
  const cardsByNote = new Map();
  for (const note of store.notes.values()) {
    if (note.sourceId) {
      pushIndex(bySourceId, note.sourceId, note);
    } else {
      pushIndex(legacyByContent, legacyContentKey(note.deckId, note.fields?.Front, note.fields?.Back, note.tags), note);
    }
  }
  for (const card of store.cards.values()) {
    pushIndex(cardsByNote, card.noteId, card);
  }
  return { bySourceId, legacyByContent, cardsByNote };
}

function countProgressCards(rows) {
  let count = 0;
  for (const row of rows) {
    if (Array.isArray(row?.progress?.cards)) {
      count += row.progress.cards.length;
    }
  }
  return count;
}

// Applies pack progress to the cards of one note. Only cards this device has
// never touched (still new, no reps, no review or practice log) take the
// pack's schedule and logs; anything already studied here keeps its local
// progress, so a re-import can never move a learner backwards or duplicate
// history. Returns per-card counts.
function applyProgressToCards(store, cardIds, progress, touchedCardIds) {
  let applied = 0;
  let skipped = 0;
  // Re-read by id: a deck move just replaced these card objects in the store.
  const cards = cardIds.map((id) => store.getCard(id)).filter(Boolean);
  for (const entry of progress.cards) {
    const templateIndex = entry.templateIndex ?? 0;
    const local = cards.find((card) => (card.templateIndex ?? 0) === templateIndex);
    if (!local) {
      skipped += 1;
      continue;
    }
    const untouched = local.state === "new" && (local.reps ?? 0) === 0 && !touchedCardIds.has(local.id);
    if (!untouched) {
      skipped += 1;
      continue;
    }
    const next = {
      ...local,
      state: entry.state,
      dueAt: new Date(entry.dueAt).toISOString(),
      intervalDays: entry.intervalDays,
      ease: entry.ease,
      reps: entry.reps,
      lapses: entry.lapses,
    };
    if (entry.learningStep !== undefined) {
      next.learningStep = entry.learningStep;
    }
    store.updateCard(next);
    const logs = expandProgressLogs(entry, local.id, { nextId });
    for (const log of logs.reviewLogs) store.addReviewLog(log);
    for (const log of logs.practiceLogs) store.addPracticeLog(log);
    touchedCardIds.add(local.id);
    applied += 1;
  }
  return { applied, skipped };
}

export class NkCore {
  // `random` is injectable so tests can pin the shuffle of the new-card queue.
  constructor(store, { random = Math.random } = {}) {
    this.store = store;
    this.random = random;
  }

  recordAudit({
    capability,
    riskLevel,
    actor = null,
    inputSummary = {},
    confirmedByUser = false,
    confirmationId = null,
    result = "success",
    errorMessage = null,
  }) {
    return this.store.addAuditLog(
      createAuditLog({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmedByUser,
        confirmationId,
        result,
        errorMessage,
        createdAt: this.store.now(),
      }),
    );
  }

  requireActor({ capability, riskLevel, actor }) {
    if (isValidActor(actor)) {
      return;
    }
    const message = `${capability} requires a valid actor ({type: "user"|"agent", id})`;
    this.recordAudit({
      capability,
      riskLevel: riskLevel ?? AgentCapabilities[capability]?.riskLevel ?? RiskLevel.HIGH,
      actor: actor ?? null,
      result: "blocked",
      errorMessage: message,
    });
    throw invocationError(message, "actor_required");
  }

  // Business failures (missing draft/card/goal/deck, invalid values) are
  // audited as "failed" — distinct from permission failures ("blocked").
  // A validated-but-unconsumed confirmation token stays approved, so the
  // caller may retry after fixing the problem.
  failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId = null, message, code = "business_error" }) {
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary,
      confirmationId,
      result: "failed",
      errorMessage: message,
    });
    throw invocationError(message, code, confirmationId);
  }

  // Explicitly ask for a confirmation before executing a confirmable
  // capability. An unexpired pending confirmation for the same capability,
  // consent input, and requester is reused instead of duplicated.
  requestConfirmation({ capability, input = {}, actor }) {
    const descriptor = AgentCapabilities[capability];
    if (!descriptor) {
      throw invocationError(`unknown capability: ${capability}`, "unknown_capability");
    }
    this.requireActor({ capability, riskLevel: descriptor.riskLevel, actor });
    if (!requiresUserConfirmation(descriptor)) {
      throw invocationError(`${capability} does not require confirmation`, "confirmation_not_required");
    }
    const inputHash = hashConfirmationInput(descriptor.confirmationFields, input);
    const now = this.store.now();
    this.pruneConfirmations(now);
    const existing = this.store.findPendingConfirmation({
      capability,
      inputHash,
      requesterId: actor.id,
      now,
    });
    if (existing) {
      return { confirmationId: existing.id, capability, expiresAt: existing.expiresAt };
    }
    const confirmation = {
      id: nextId("confirm"),
      capability,
      inputHash,
      requestedBy: { type: actor.type, id: actor.id },
      status: ConfirmationStatus.PENDING,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + DEFAULT_CONFIRMATION_TTL_MS).toISOString(),
    };
    this.store.addConfirmation(confirmation);
    return { confirmationId: confirmation.id, capability, expiresAt: confirmation.expiresAt };
  }

  // The only way a pending confirmation becomes a usable token. This entry
  // belongs to the confirmation surface (UI/CLI) and is deliberately NOT an
  // agent capability: inside a single local process that is protocol
  // discipline; in the Mini Program it will be triggered by a real user tap
  // that an agent cannot synthesize.
  approveConfirmation({ confirmationId, actor }) {
    this.requireActor({ capability: Capability.APPROVE_CONFIRMATION, riskLevel: RiskLevel.HIGH, actor });
    const confirmation = this.store.getConfirmation(confirmationId);
    if (!confirmation) {
      const message = `confirmation not found: ${confirmationId}`;
      this.recordAudit({
        capability: Capability.APPROVE_CONFIRMATION,
        riskLevel: RiskLevel.HIGH,
        actor,
        inputSummary: { confirmationId },
        confirmationId,
        result: "blocked",
        errorMessage: message,
      });
      throw invocationError(message, "confirmation_rejected", confirmationId);
    }
    const riskLevel = AgentCapabilities[confirmation.capability]?.riskLevel ?? RiskLevel.HIGH;
    const inputSummary = { confirmationId, capability: confirmation.capability };
    const reject = (message, code) => {
      this.recordAudit({
        capability: Capability.APPROVE_CONFIRMATION,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        result: "blocked",
        errorMessage: message,
      });
      return invocationError(message, code, confirmationId);
    };
    if (actor.type !== "user") {
      throw reject("only a user can approve a confirmation", "approval_denied");
    }
    if (confirmation.status !== ConfirmationStatus.PENDING) {
      throw reject(`confirmation is not pending: ${confirmation.status}`, "confirmation_rejected");
    }
    if (isConfirmationExpired(confirmation, this.store.now())) {
      throw reject("confirmation has expired", "confirmation_rejected");
    }
    this.store.updateConfirmation({
      ...confirmation,
      status: ConfirmationStatus.APPROVED,
      approvedBy: { type: actor.type, id: actor.id },
      approvedAt: this.store.now().toISOString(),
    });
    this.recordAudit({
      capability: Capability.APPROVE_CONFIRMATION,
      riskLevel,
      actor,
      inputSummary,
      confirmedByUser: true,
      confirmationId,
      result: "success",
    });
    return { confirmationId, token: confirmationId, expiresAt: confirmation.expiresAt };
  }

  // Validates (without consuming) the token for a confirmable capability.
  // Every rejection writes a blocked audit entry before throwing.
  ensureConfirmed({ capability, riskLevel, actor, input, inputSummary, confirmationToken }) {
    const descriptor = AgentCapabilities[capability];
    if (!requiresUserConfirmation(descriptor)) {
      return { confirmationId: null };
    }
    const reject = (message, code, confirmationId = null) => {
      this.recordAudit({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmedByUser: false,
        confirmationId,
        result: "blocked",
        errorMessage: message,
      });
      return invocationError(message, code, confirmationId);
    };
    if (!confirmationToken) {
      const { confirmationId } = this.requestConfirmation({ capability, input, actor });
      throw reject(`${capability} requires explicit user confirmation`, "confirmation_required", confirmationId);
    }
    const confirmation = this.store.getConfirmation(confirmationToken);
    if (!confirmation) {
      throw reject("confirmation token not found", "confirmation_rejected");
    }
    if (confirmation.capability !== capability) {
      throw reject(`confirmation token does not match capability: ${capability}`, "confirmation_rejected", confirmation.id);
    }
    if (confirmation.requestedBy?.type !== actor.type || confirmation.requestedBy?.id !== actor.id) {
      throw reject("confirmation token belongs to a different actor", "confirmation_rejected", confirmation.id);
    }
    if (confirmation.status === ConfirmationStatus.CONSUMED) {
      throw reject("confirmation token has already been used", "confirmation_rejected", confirmation.id);
    }
    if (confirmation.status !== ConfirmationStatus.APPROVED) {
      throw reject("confirmation token is not approved by the user", "confirmation_rejected", confirmation.id);
    }
    if (isConfirmationExpired(confirmation, this.store.now())) {
      throw reject("confirmation token has expired", "confirmation_rejected", confirmation.id);
    }
    if (confirmation.inputHash !== hashConfirmationInput(descriptor.confirmationFields, input)) {
      throw reject("confirmation token does not match the input", "confirmation_rejected", confirmation.id);
    }
    return { confirmationId: confirmation.id };
  }

  // A consumed token is deleted rather than kept as "consumed": the paired
  // audit rows are the durable record, replay is still impossible (an unknown
  // token is rejected), and the snapshot stops growing by one record per
  // confirmed action.
  consumeConfirmation(confirmationId) {
    if (!confirmationId) {
      return;
    }
    if (this.store.getConfirmation(confirmationId)) {
      this.store.removeConfirmation(confirmationId);
    }
  }

  // Expired confirmations (pending or approved-but-never-used) are dead weight.
  pruneConfirmations(now = this.store.now()) {
    for (const confirmation of [...this.store.confirmations.values()]) {
      if (isConfirmationExpired(confirmation, now) || confirmation.status === ConfirmationStatus.CONSUMED) {
        this.store.removeConfirmation(confirmation.id);
      }
    }
  }

  // ---- Usage sessions: open/close timestamps plus what was studied in between ----

  openSession({ platform, screen, actor } = {}) {
    const capability = Capability.OPEN_SESSION;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const name = typeof platform === "string" ? platform.trim() : "";
    const inputSummary = { platform: name || null };
    if (!name || name.length > 40) {
      this.failBusiness({ capability, riskLevel, actor, inputSummary, message: "platform must be a short non-empty string", code: "invalid_platform" });
    }
    const now = this.store.now();
    const log = {
      id: nextId("sess"),
      platform: name,
      startedAt: now.toISOString(),
      endedAt: null,
      durationMs: null,
      screens: typeof screen === "string" && screen.trim() ? [screen.trim()] : [],
      reviews: 0,
      newLearned: 0,
      practices: 0,
      practiceMs: 0,
    };
    this.store.addSessionLog(log);
    this.recordAudit({ capability, riskLevel, actor, inputSummary: { ...inputSummary, sessionId: log.id } });
    return structuredClone(log);
  }

  closeSession({ sessionId, screens, actor } = {}) {
    const capability = Capability.CLOSE_SESSION;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { sessionId: sessionId ?? null };
    const log = sessionId ? this.store.getSessionLog(sessionId) : null;
    if (!log) {
      this.failBusiness({ capability, riskLevel, actor, inputSummary, message: `session not found: ${sessionId}`, code: "session_not_found" });
    }
    if (log.endedAt) {
      this.recordAudit({ capability, riskLevel, actor, inputSummary: { ...inputSummary, alreadyClosed: true } });
      return structuredClone(log);
    }
    const now = this.store.now();
    const start = new Date(log.startedAt).getTime();
    const end = Math.max(now.getTime(), start);
    const inWindow = (iso) => {
      const time = new Date(iso).getTime();
      return time >= start && time <= end;
    };
    let reviews = 0;
    let newLearned = 0;
    for (const review of this.store.reviewLogs) {
      if (!inWindow(review.answeredAt)) continue;
      reviews += 1;
      if (review.beforeState?.state === "new") newLearned += 1;
    }
    let practices = 0;
    let practiceMs = 0;
    for (const practice of this.store.practiceLogs) {
      if (!inWindow(practice.createdAt)) continue;
      practices += 1;
      practiceMs += Math.min(practice.durationMs ?? 0, PRACTICE_DURATION_CAP_MS);
    }
    const extraScreens = Array.isArray(screens) ? screens.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
    const updated = {
      ...log,
      endedAt: now.toISOString(),
      durationMs: end - start,
      screens: [...new Set([...log.screens, ...extraScreens])],
      reviews,
      newLearned,
      practices,
      practiceMs,
    };
    this.store.updateSessionLog(updated);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, durationMs: updated.durationMs, reviews, newLearned, practices },
    });
    return structuredClone(updated);
  }

  // Per-day usage for the last N days (most recent first): opens and minutes
  // come from sessions, card counts from the review/practice logs so a session
  // that never closed (app killed) still shows what was studied.
  getStudyDays({ days, actor } = {}) {
    const capability = Capability.GET_STUDY_DAYS;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const span = days ?? 30;
    const inputSummary = { days: span };
    if (!(Number.isInteger(span) && span >= 1 && span <= 366)) {
      this.failBusiness({ capability, riskLevel, actor, inputSummary, message: "days must be an integer between 1 and 366", code: "invalid_days" });
    }
    const now = this.store.now();
    const todayStart = startOfDay(now).getTime();
    const rows = new Map();
    for (let i = 0; i < span; i += 1) {
      const dayStart = todayStart - i * DAY_MS;
      rows.set(dayStart, { date: localDateKey(new Date(dayStart)), opens: 0, minutes: 0, reviews: 0, newLearned: 0, practices: 0, practiceMinutes: 0 });
    }
    const bucket = (iso) => rows.get(startOfDay(new Date(iso)).getTime());
    for (const session of this.store.sessionLogs) {
      const row = bucket(session.startedAt);
      if (!row) continue;
      row.opens += 1;
      row.minutes += (session.durationMs ?? 0) / 60000;
    }
    for (const review of this.store.reviewLogs) {
      const row = bucket(review.answeredAt);
      if (!row) continue;
      row.reviews += 1;
      if (review.beforeState?.state === "new") row.newLearned += 1;
    }
    for (const practice of this.store.practiceLogs) {
      const row = bucket(practice.createdAt);
      if (!row) continue;
      row.practices += 1;
      row.practiceMinutes += Math.min(practice.durationMs ?? 0, PRACTICE_DURATION_CAP_MS) / 60000;
    }
    const list = [...rows.values()].map((row) => ({
      ...row,
      minutes: Math.round(row.minutes),
      practiceMinutes: Math.round(row.practiceMinutes),
    }));
    const totals = list.reduce(
      (sum, row) => ({
        opens: sum.opens + row.opens,
        minutes: sum.minutes + row.minutes,
        reviews: sum.reviews + row.reviews,
        newLearned: sum.newLearned + row.newLearned,
        practices: sum.practices + row.practices,
        activeDays: sum.activeDays + (row.opens || row.reviews || row.practices ? 1 : 0),
      }),
      { opens: 0, minutes: 0, reviews: 0, newLearned: 0, practices: 0, activeDays: 0 },
    );
    this.recordAudit({ capability, riskLevel, actor, inputSummary: { ...inputSummary, activeDays: totals.activeDays } });
    return { days: list, totals };
  }

  // Resolves the deck scope for goal-filtered queries; audits "failed" when
  // the goal does not exist. Returns null when no goal filter applies.
  resolveGoalDeckIds({ capability, riskLevel, actor, inputSummary, goalId }) {
    if (!goalId) {
      return null;
    }
    if (!this.store.goals.get(goalId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `goal not found: ${goalId}`,
        code: "goal_not_found",
      });
    }
    return new Set(
      [...this.store.decks.values()].filter((deck) => deck.goalId === goalId).map((deck) => deck.id),
    );
  }

  addBasicNote({ deckId, front, back, tags, actor, confirmationToken }) {
    const capability = Capability.ADD_NOTE;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = {
      deckId,
      frontLength: front?.length ?? 0,
      backLength: back?.length ?? 0,
      tagCount: tags?.length ?? 0,
    };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { deckId, front, back, tags },
      inputSummary,
      confirmationToken,
    });
    if (!this.store.decks.get(deckId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `deck not found: ${deckId}`,
        code: "deck_not_found",
      });
    }
    const result = this.store.addBasicNote({ deckId, front, back, tags: tags ?? [] });
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return result;
  }

  getDueCards({ deckId, limit = 20, now = this.store.now() } = {}) {
    return [...this.store.cards.values()]
      .filter((card) => (!deckId || card.deckId === deckId) && isDue(card, now))
      .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime())
      .slice(0, limit);
  }

  renderCard(cardId) {
    const card = this.store.getCard(cardId);
    if (!card) {
      throw new Error(`card not found: ${cardId}`);
    }
    const note = this.store.getNote(card.noteId);
    if (!note) {
      throw new Error(`note not found: ${card.noteId}`);
    }
    const notetype = this.store.getNotetype(note.notetypeId);
    if (!notetype) {
      throw new Error(`notetype not found: ${note.notetypeId}`);
    }
    return renderCardHtml({ note, card, notetype });
  }

  answerReview({
    cardId,
    rating,
    millisecondsTaken = 0,
    answeredAt = this.store.now(),
    actor,
    confirmationToken,
  }) {
    const capability = Capability.ANSWER_REVIEW;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { cardId, rating, millisecondsTaken };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { cardId, rating },
      inputSummary,
      confirmationToken,
    });

    const card = this.store.getCard(cardId);
    if (!card) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `card not found: ${cardId}`,
        code: "card_not_found",
      });
    }
    const { before, after } = scheduleAnswer(card, rating, answeredAt);
    this.store.updateCard(after);
    const log = {
      id: nextId("rev"),
      cardId,
      rating,
      answeredAt: answeredAt.toISOString(),
      millisecondsTaken,
      beforeState: before,
      afterState: after,
    };
    this.store.addReviewLog(log);
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return { card: after, reviewLog: log };
  }

  proposeMemoryItems({ text, tags, actor }) {
    const capability = Capability.PROPOSE_MEMORY_ITEMS;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const tagList = tags ?? [];
    const drafts = proposeMemoryDrafts({ text, tags: tagList }).map((draft) => ({
      ...draft,
      createdAt: this.store.now().toISOString(),
    }));
    for (const draft of drafts) {
      this.store.addMemoryDraft(draft);
    }
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: {
        sourceTextLength: text.length,
        tagCount: tagList.length,
        proposedCount: drafts.length,
      },
    });
    return drafts;
  }

  listMemoryDrafts({ status = "pending" } = {}) {
    return [...this.store.memoryDrafts.values()].filter((draft) => !status || draft.status === status);
  }

  commitMemoryDraft({ draftId, deckId, actor, confirmationToken }) {
    const capability = Capability.COMMIT_MEMORY_DRAFT;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { draftId, deckId };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { draftId, deckId },
      inputSummary,
      confirmationToken,
    });

    const draft = this.store.getMemoryDraft(draftId);
    if (!draft) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `memory draft not found: ${draftId}`,
        code: "draft_not_found",
      });
    }
    if (draft.status !== "pending") {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `memory draft is not pending: ${draftId}`,
        code: "draft_not_pending",
      });
    }
    if (!this.store.decks.get(deckId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `deck not found: ${deckId}`,
        code: "deck_not_found",
      });
    }
    const { note, cards } = this.store.addBasicNote({
      deckId,
      front: draft.question,
      back: draft.answer,
      tags: draft.tags,
      sourceType: "inbox",
    });
    this.store.updateMemoryDraft({
      ...draft,
      status: "committed",
      committedNoteId: note.id,
      committedCardIds: cards.map((card) => card.id),
      committedAt: this.store.now().toISOString(),
    });
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return { note, cards };
  }

  discardMemoryDraft({ draftId, actor }) {
    const capability = Capability.DISCARD_MEMORY_DRAFT;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { draftId };
    const draft = this.store.getMemoryDraft(draftId);
    if (!draft) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `memory draft not found: ${draftId}`,
        code: "draft_not_found",
      });
    }
    if (draft.status !== "pending") {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `memory draft is not pending: ${draftId}`,
        code: "draft_not_pending",
      });
    }
    const discarded = this.store.updateMemoryDraft({
      ...draft,
      status: "discarded",
      discardedAt: this.store.now().toISOString(),
    });
    this.recordAudit({ capability, riskLevel, actor, inputSummary });
    return discarded;
  }

  createLearningGoal({ name, dailyMinutes, actor, confirmationToken }) {
    const capability = Capability.CREATE_GOAL;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    // Audit stores lengths, not the goal name itself.
    const inputSummary = { nameLength: name?.length ?? 0, dailyMinutes: dailyMinutes ?? null };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { name, dailyMinutes },
      inputSummary,
      confirmationToken,
    });
    if (!name || !name.trim()) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: "goal name must not be empty",
        code: "invalid_goal_name",
      });
    }
    if (dailyMinutes !== undefined && !(Number.isFinite(dailyMinutes) && dailyMinutes > 0)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: "dailyMinutes must be a positive number",
        code: "invalid_daily_minutes",
      });
    }
    const owner = [...this.store.users.values()][0] ?? this.store.createUser({ id: "local_user" });
    const goal = this.store.createGoal({
      userId: owner.id,
      name: name.trim(),
      dailyMinutes: dailyMinutes ?? 10,
    });
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return goal;
  }

  // `aheadDays` widens "due" to "due within N days" (review ahead / browse);
  // `order` defaults to random for the new-card queue and due-order otherwise:
  // new cards all carry their import timestamp, so a due-ordered new queue
  // would surface the same first N forever, while due cards must keep the
  // spacing order the scheduler gave them.
  getDueReviews({ deckId, goalId, limit, queue, aheadDays, order, actor } = {}) {
    const capability = Capability.GET_DUE_REVIEWS;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const effectiveLimit = limit ?? 20;
    const effectiveQueue = queue ?? "all";
    const effectiveAhead = aheadDays ?? 0;
    const effectiveOrder = order ?? (effectiveQueue === "new" ? "random" : "due");
    const inputSummary = {
      deckId: deckId ?? null,
      goalId: goalId ?? null,
      limit: effectiveLimit,
      queue: effectiveQueue,
      aheadDays: effectiveAhead,
      order: effectiveOrder,
    };
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: "limit must be a positive integer",
        code: "invalid_limit",
      });
    }
    if (!["all", "new", "due"].includes(effectiveQueue)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `invalid review queue: ${effectiveQueue}`,
        code: "invalid_review_queue",
      });
    }
    if (!(Number.isInteger(effectiveAhead) && effectiveAhead >= 0 && effectiveAhead <= MAX_AHEAD_DAYS)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `aheadDays must be an integer between 0 and ${MAX_AHEAD_DAYS}`,
        code: "invalid_ahead_days",
      });
    }
    if (!["due", "random"].includes(effectiveOrder)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `invalid review order: ${effectiveOrder}`,
        code: "invalid_review_order",
      });
    }
    // Scope ids fail loud: an unknown deckId must not read as "nothing due".
    if (deckId && !this.store.decks.get(deckId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `deck not found: ${deckId}`,
        code: "deck_not_found",
      });
    }
    const goalDeckIds = this.resolveGoalDeckIds({ capability, riskLevel, actor, inputSummary, goalId });
    const now = this.store.now();
    const horizon = new Date(now.getTime() + effectiveAhead * DAY_MS);
    const matching = [...this.store.cards.values()]
      .filter(
        (card) =>
          (!deckId || card.deckId === deckId) &&
          (!goalDeckIds || goalDeckIds.has(card.deckId)) &&
          (effectiveQueue === "all" ||
            (effectiveQueue === "new" ? card.state === "new" : card.state !== "new")) &&
          isDue(card, horizon),
      )
      .sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
    if (effectiveOrder === "random") {
      // Fisher–Yates over the whole match, then slice: every card has an equal
      // chance, and a mixed-deck scope comes out interleaved.
      for (let i = matching.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.random() * (i + 1));
        [matching[i], matching[j]] = [matching[j], matching[i]];
      }
    }
    const cards = matching.slice(0, effectiveLimit);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, returnedCount: cards.length },
    });
    return cards;
  }

  renderReviewCard({ cardId, actor }) {
    const capability = Capability.RENDER_CARD;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { cardId };
    if (!this.store.getCard(cardId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `card not found: ${cardId}`,
        code: "card_not_found",
      });
    }
    const rendered = this.renderCard(cardId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary });
    return rendered;
  }

  analyzeLearningStatus({ goalId, sinceDays, actor } = {}) {
    const capability = Capability.ANALYZE_LEARNING_STATUS;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const windowDays = sinceDays ?? 7;
    const inputSummary = { goalId: goalId ?? null, sinceDays: windowDays };
    if (sinceDays !== undefined && !(Number.isFinite(sinceDays) && sinceDays > 0)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: "sinceDays must be a positive number",
        code: "invalid_since_days",
      });
    }
    const goalDeckIds = this.resolveGoalDeckIds({ capability, riskLevel, actor, inputSummary, goalId });
    const now = this.store.now();

    const inScope = (itemDeckId) => !goalDeckIds || goalDeckIds.has(itemDeckId);
    const cards = [...this.store.cards.values()].filter((card) => inScope(card.deckId));
    const noteCount = [...this.store.notes.values()].filter((note) => inScope(note.deckId)).length;

    const states = { new: 0, learning: 0, review: 0 };
    for (const card of cards) {
      if (states[card.state] !== undefined) {
        states[card.state] += 1;
      }
    }
    const dueNow = cards.filter((card) => isDue(card, now)).length;

    const cardIds = new Set(cards.map((card) => card.id));
    const windowStart = now.getTime() - windowDays * DAY_MS;
    const logs = this.store.reviewLogs.filter(
      (log) => cardIds.has(log.cardId) && new Date(log.answeredAt).getTime() >= windowStart,
    );
    const byRating = { again: 0, hard: 0, good: 0, easy: 0 };
    for (const log of logs) {
      if (byRating[log.rating] !== undefined) {
        byRating[log.rating] += 1;
      }
    }
    const reviewCount = logs.length;
    const correctRate = reviewCount === 0 ? 0 : (reviewCount - byRating.again) / reviewCount;

    // Aggregates only — no card or note content leaves this method.
    const status = {
      generatedAt: now.toISOString(),
      goalId: goalId ?? null,
      sinceDays: windowDays,
      totals: {
        notes: noteCount,
        cards: cards.length,
        pendingDrafts: this.listMemoryDrafts().length,
      },
      states,
      dueNow,
      reviews: { count: reviewCount, byRating, correctRate },
    };
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, reviewCount },
    });
    return status;
  }

  createReviewReminder({ goalId, timeOfDay, daysOfWeek, actor, confirmationToken }) {
    const capability = Capability.CREATE_REMINDER;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = {
      goalId: goalId ?? null,
      timeOfDay,
      daysCount: daysOfWeek?.length ?? ALL_DAYS_OF_WEEK.length,
    };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { goalId, timeOfDay, daysOfWeek },
      inputSummary,
      confirmationToken,
    });
    if (!TIME_OF_DAY_PATTERN.test(timeOfDay ?? "")) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `invalid timeOfDay: expected "HH:MM", got "${timeOfDay}"`,
        code: "invalid_time_of_day",
      });
    }
    const days = daysOfWeek ?? [...ALL_DAYS_OF_WEEK];
    if (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: "invalid daysOfWeek: expected integers 0 (Sunday) to 6 (Saturday)",
        code: "invalid_days_of_week",
      });
    }
    if (goalId && !this.store.goals.get(goalId)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        confirmationId,
        message: `goal not found: ${goalId}`,
        code: "goal_not_found",
      });
    }
    const reminder = {
      id: nextId("reminder"),
      goalId: goalId ?? null,
      timeOfDay,
      daysOfWeek: days,
      status: "active",
      createdAt: this.store.now().toISOString(),
    };
    this.store.addReminder(reminder);
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return reminder;
  }

  exportMemoryData({ scope, goalId, deckId, actor, confirmationToken } = {}) {
    const capability = Capability.EXPORT_MEMORY;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const effectiveScope = scope ?? "all";
    const inputSummary = { scope: effectiveScope, goalId: goalId ?? null, deckId: deckId ?? null };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { scope, goalId, deckId },
      inputSummary,
      confirmationToken,
    });

    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    let payload;
    if (effectiveScope === "all") {
      payload = { ...this.store.toJSON(), scope: "all", exportedAt: this.store.now().toISOString() };
    } else {
      let goals;
      let decks;
      if (effectiveScope === "goal") {
        if (!goalId) {
          fail("scope \"goal\" requires goalId", "missing_goal_id");
        }
        const goal = this.store.goals.get(goalId);
        if (!goal) {
          fail(`goal not found: ${goalId}`, "goal_not_found");
        }
        goals = [goal];
        decks = [...this.store.decks.values()].filter((deck) => deck.goalId === goalId);
      } else {
        if (!deckId) {
          fail("scope \"deck\" requires deckId", "missing_deck_id");
        }
        const deck = this.store.decks.get(deckId);
        if (!deck) {
          fail(`deck not found: ${deckId}`, "deck_not_found");
        }
        goals = [...this.store.goals.values()].filter((goal) => goal.id === deck.goalId);
        decks = [deck];
      }
      const deckIds = new Set(decks.map((deck) => deck.id));
      const notes = [...this.store.notes.values()].filter((note) => deckIds.has(note.deckId));
      const cards = [...this.store.cards.values()].filter((card) => deckIds.has(card.deckId));
      const cardIds = new Set(cards.map((card) => card.id));
      const reviewLogs = this.store.reviewLogs.filter((log) => cardIds.has(log.cardId));
      const practiceLogs = this.store.practiceLogs.filter((log) => cardIds.has(log.cardId));
      // Scoped exports are shareable learning packs: private collections
      // (drafts, audit logs, confirmations, users) are deliberately excluded.
      payload = {
        version: 5,
        scope: effectiveScope,
        exportedAt: this.store.now().toISOString(),
        goals,
        decks,
        notetypes: [...this.store.notetypes.values()],
        notes,
        cards,
        reviewLogs,
        practiceLogs,
      };
    }

    this.consumeConfirmation(confirmationId);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: {
        ...inputSummary,
        noteCount: payload.notes?.length ?? 0,
        cardCount: payload.cards?.length ?? 0,
        reviewLogCount: payload.reviewLogs?.length ?? 0,
        practiceLogCount: payload.practiceLogs?.length ?? 0,
      },
      confirmedByUser: true,
      confirmationId,
    });
    return payload;
  }

  // Batch import of user-selected TSV/CSV rows. One confirmation covers the
  // whole batch (ruling 2026-07-06): the token is hash-bound to the full
  // notes array; the audit stores counts only, never note text.
  importNotes({ deckId, notes, actor, confirmationToken }) {
    const capability = Capability.IMPORT_NOTES;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const rows = Array.isArray(notes) ? notes : [];
    const inputSummary = { deckId, noteCount: rows.length, audioRefCount: countAudioRefs(rows) };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { deckId, notes },
      inputSummary,
      confirmationToken,
    });
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    if (!rows.length) {
      fail("import batch is empty", "invalid_import_batch");
    }
    if (rows.length > IMPORT_MAX_ROWS) {
      fail(`import exceeds ${IMPORT_MAX_ROWS} rows`, "import_too_large");
    }
    if (!this.store.decks.get(deckId)) {
      fail(`deck not found: ${deckId}`, "deck_not_found");
    }
    const sourceIds = new Set();
    const existingByRow = new Map();
    const claimedLegacyNotes = new Set();
    const noteIndex = buildNoteIndex(this.store);
    for (const [index, row] of rows.entries()) {
      const frontOk = typeof row?.front === "string" && row.front.trim();
      const backOk = typeof row?.back === "string" && row.back.trim();
      if (!frontOk || !backOk) {
        fail(`invalid note at row ${index + 1}: front and back are required`, "invalid_note_row");
      }
      if (
        row.tags !== undefined &&
        (!Array.isArray(row.tags) || row.tags.some((tag) => typeof tag !== "string"))
      ) {
        fail(`invalid note at row ${index + 1}: tags must be an array of strings`, "invalid_note_row");
      }
      if (row.sourceId !== undefined && (typeof row.sourceId !== "string" || !row.sourceId.trim())) {
        fail(`invalid note at row ${index + 1}: sourceId must be a non-empty string`, "invalid_source_id");
      }
      const sourceId = row.sourceId?.trim();
      if (!sourceId) {
        continue;
      }
      if (sourceId.length > 256) {
        fail(`invalid note at row ${index + 1}: sourceId exceeds 256 characters`, "invalid_source_id");
      }
      if (/[\u0000-\u001f\u007f]/.test(sourceId)) {
        fail(`invalid note at row ${index + 1}: sourceId contains control characters`, "invalid_source_id");
      }
      if (sourceIds.has(sourceId)) {
        fail(`duplicate sourceId at row ${index + 1}`, "duplicate_source_id");
      }
      sourceIds.add(sourceId);

      const matches = (noteIndex.bySourceId.get(sourceId) ?? []).filter((note) => note.deckId === deckId);
      if (matches.length > 1) {
        fail(`multiple existing notes use sourceId at row ${index + 1}`, "duplicate_stored_source_id");
      }
      if (matches.length === 1) {
        existingByRow.set(index, matches[0]);
        continue;
      }

      // Packs created before source ids existed can be linked once by exact
      // content. This preserves their card schedule without guessing when the
      // visible content has changed.
      const legacyMatches =
        noteIndex.legacyByContent.get(legacyContentKey(deckId, row.front, row.back, row.tags ?? [])) ?? [];
      if (legacyMatches.length === 1 && !claimedLegacyNotes.has(legacyMatches[0].id)) {
        existingByRow.set(index, legacyMatches[0]);
        claimedLegacyNotes.add(legacyMatches[0].id);
      }
    }

    let cardCount = 0;
    let addedCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    for (const [index, row] of rows.entries()) {
      const sourceId = row.sourceId?.trim();
      const existing = existingByRow.get(index);
      if (existing) {
        const visibleChanged =
          !sameVisibleText(existing.fields?.Front, row.front) ||
          !sameVisibleText(existing.fields?.Back, row.back) ||
          !sameStringSet(existing.tags, row.tags ?? []);
        const metadataChanged = existing.sourceType !== "import" || existing.sourceId !== sourceId;
        if (visibleChanged || metadataChanged) {
          this.store.updateBasicNote(existing, {
            front: visibleChanged ? row.front : existing.fields?.Front,
            back: visibleChanged ? row.back : existing.fields?.Back,
            tags: visibleChanged ? row.tags ?? [] : existing.tags,
            sourceType: "import",
            sourceId,
          });
        }
        if (visibleChanged) {
          updatedCount += 1;
        } else {
          unchangedCount += 1;
        }
        continue;
      }
      const { cards } = this.store.addBasicNote({
        deckId,
        front: row.front,
        back: row.back,
        tags: row.tags ?? [],
        sourceType: "import",
        sourceId,
      });
      addedCount += 1;
      cardCount += cards.length;
    }
    this.consumeConfirmation(confirmationId);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, addedCount, updatedCount, unchangedCount },
      confirmedByUser: true,
      confirmationId,
    });
    return { noteCount: rows.length, cardCount, addedCount, updatedCount, unchangedCount };
  }

  // A v2 card pack can target several named decks. Validation and source-id
  // resolution complete before the first write, so one confirmation covers
  // deck creation, note import, and source-aware moves from legacy Default
  // imports without resetting card scheduling.
  importPack({ goalId, decks, actor, confirmationToken }) {
    const capability = Capability.IMPORT_PACK;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const groups = Array.isArray(decks) ? decks : [];
    const allRows = groups.flatMap((group) => (Array.isArray(group?.notes) ? group.notes : []));
    const inputSummary = {
      goalId,
      deckCount: groups.length,
      noteCount: allRows.length,
      audioRefCount: countAudioRefs(allRows),
      progressCardCount: countProgressCards(allRows),
    };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { goalId, decks },
      inputSummary,
      confirmationToken,
    });
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    if (!this.store.goals.get(goalId)) {
      fail(`goal not found: ${goalId}`, "goal_not_found");
    }
    if (!groups.length) {
      fail("card pack has no deck groups", "invalid_pack_batch");
    }
    if (groups.length > 50) {
      fail("card pack exceeds 50 decks", "too_many_decks");
    }
    if (!allRows.length) {
      fail("card pack has no notes", "invalid_pack_batch");
    }
    if (allRows.length > IMPORT_MAX_ROWS) {
      fail(`import exceeds ${IMPORT_MAX_ROWS} rows`, "import_too_large");
    }

    const sourceIds = new Set();
    const claimedLegacyNotes = new Set();
    const requestedNames = new Set();
    const requestedDeckSourceIds = new Set();
    const claimedDeckIds = new Set();
    const existingGoalDecks = [...this.store.decks.values()].filter((deck) => deck.goalId === goalId);
    const noteIndex = buildNoteIndex(this.store);
    const prepared = [];
    let absoluteRow = 0;

    for (const [groupIndex, group] of groups.entries()) {
      const name = typeof group?.name === "string" ? group.name.trim() : "";
      if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) {
        fail(`invalid deck name at group ${groupIndex + 1}`, "invalid_deck_name");
      }
      const nameKey = name.toLowerCase();
      if (requestedNames.has(nameKey)) {
        fail(`duplicate deck name at group ${groupIndex + 1}`, "duplicate_deck_name");
      }
      requestedNames.add(nameKey);

      // Optional stable deck identity (Anki deck id, Studio project, another
      // phone's deck). It wins over the name, so a renamed source deck updates
      // the existing deck in place instead of spawning a new one.
      if (group.sourceId !== undefined && (typeof group.sourceId !== "string" || !group.sourceId.trim())) {
        fail(`invalid deck sourceId at group ${groupIndex + 1}`, "invalid_deck_source_id");
      }
      const deckSourceId = group.sourceId?.trim();
      if (deckSourceId && (deckSourceId.length > 256 || /[\u0000-\u001f\u007f]/.test(deckSourceId))) {
        fail(`invalid deck sourceId at group ${groupIndex + 1}`, "invalid_deck_source_id");
      }
      if (deckSourceId) {
        if (requestedDeckSourceIds.has(deckSourceId)) {
          fail(`duplicate deck sourceId at group ${groupIndex + 1}`, "duplicate_deck_source_id");
        }
        requestedDeckSourceIds.add(deckSourceId);
      }

      const byName = existingGoalDecks.filter((deck) => deck.name.trim().toLowerCase() === nameKey);
      if (byName.length > 1) {
        fail(`multiple existing decks are named ${name}`, "duplicate_stored_deck_name");
      }
      let existingDeck = null;
      let renamedFrom = null;
      if (deckSourceId) {
        const bySource = existingGoalDecks.filter((deck) => deck.sourceId === deckSourceId);
        if (bySource.length > 1) {
          fail(`multiple existing decks share sourceId at group ${groupIndex + 1}`, "duplicate_stored_deck_source_id");
        }
        existingDeck = bySource[0] ?? null;
      }
      if (existingDeck) {
        if (existingDeck.name.trim().toLowerCase() !== nameKey) {
          if (byName.length === 1 && byName[0].id !== existingDeck.id) {
            fail(`cannot rename deck to ${name}: another deck already uses that name`, "deck_name_conflict");
          }
          renamedFrom = existingDeck.name;
        }
      } else if (byName.length === 1) {
        // Name match keeps working for packs without deck ids; a deck that
        // already carries a different source id is still reused by name and
        // keeps its own id.
        existingDeck = byName[0];
      }
      if (existingDeck) {
        if (claimedDeckIds.has(existingDeck.id)) {
          fail(`two deck groups resolve to the same deck at group ${groupIndex + 1}`, "duplicate_deck_target");
        }
        claimedDeckIds.add(existingDeck.id);
      }
      const matchingDecks = existingDeck ? [existingDeck] : [];
      const rows = Array.isArray(group?.notes) ? group.notes : [];
      if (!rows.length) {
        fail(`deck group ${groupIndex + 1} has no notes`, "invalid_pack_batch");
      }

      const rowPlans = [];
      for (const [groupRowIndex, row] of rows.entries()) {
        absoluteRow += 1;
        const label = `row ${absoluteRow} (deck ${groupIndex + 1}, item ${groupRowIndex + 1})`;
        const frontOk = typeof row?.front === "string" && row.front.trim();
        const backOk = typeof row?.back === "string" && row.back.trim();
        if (!frontOk || !backOk) {
          fail(`invalid note at ${label}: front and back are required`, "invalid_note_row");
        }
        if (
          row.tags !== undefined &&
          (!Array.isArray(row.tags) || row.tags.some((tag) => typeof tag !== "string"))
        ) {
          fail(`invalid note at ${label}: tags must be an array of strings`, "invalid_note_row");
        }
        if (row.sourceId !== undefined && (typeof row.sourceId !== "string" || !row.sourceId.trim())) {
          fail(`invalid note at ${label}: sourceId must be a non-empty string`, "invalid_source_id");
        }
        const sourceId = row.sourceId?.trim();
        if (sourceId && sourceId.length > 256) {
          fail(`invalid note at ${label}: sourceId exceeds 256 characters`, "invalid_source_id");
        }
        if (sourceId && /[\u0000-\u001f\u007f]/.test(sourceId)) {
          fail(`invalid note at ${label}: sourceId contains control characters`, "invalid_source_id");
        }
        if (sourceId && sourceIds.has(sourceId)) {
          fail(`duplicate sourceId at ${label}`, "duplicate_source_id");
        }
        if (sourceId) {
          sourceIds.add(sourceId);
        }
        if (row.progress !== undefined) {
          if (!sourceId) {
            fail(`invalid note at ${label}: progress requires a sourceId`, "invalid_progress");
          }
          const progressError = validateRowProgress(row.progress, `invalid progress at ${label}`);
          if (progressError) {
            fail(progressError, "invalid_progress");
          }
        }

        let existing = null;
        if (sourceId) {
          const matches = noteIndex.bySourceId.get(sourceId) ?? [];
          if (matches.length > 1) {
            fail(`multiple existing notes use sourceId at ${label}`, "duplicate_stored_source_id");
          }
          existing = matches[0] ?? null;
        }
        if (!existing && matchingDecks.length === 1) {
          const legacyMatches =
            noteIndex.legacyByContent.get(
              legacyContentKey(matchingDecks[0].id, row.front, row.back, row.tags ?? []),
            ) ?? [];
          if (legacyMatches.length === 1 && !claimedLegacyNotes.has(legacyMatches[0].id)) {
            existing = legacyMatches[0];
            claimedLegacyNotes.add(existing.id);
          }
        }
        rowPlans.push({ row, sourceId, existing });
      }
      prepared.push({ name, sourceId: deckSourceId, existingDeck, renamedFrom, rowPlans });
    }

    let cardCount = 0;
    let addedCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let movedCount = 0;
    let createdDeckCount = 0;
    let progressAppliedCount = 0;
    let progressSkippedCount = 0;
    let renamedDeckCount = 0;
    let removedDeckCount = 0;
    const touchedCardIds = new Set([
      ...this.store.reviewLogs.map((log) => log.cardId),
      ...this.store.practiceLogs.map((log) => log.cardId),
    ]);
    const drainedDeckIds = new Set();
    const deckResults = [];

    for (const group of prepared) {
      let targetDeck = group.existingDeck;
      if (!targetDeck) {
        targetDeck = this.store.createDeck({ goalId, name: group.name, sourceId: group.sourceId });
        createdDeckCount += 1;
      } else {
        const patch = {};
        if (group.renamedFrom !== null) {
          patch.name = group.name;
          renamedDeckCount += 1;
        }
        if (group.sourceId && !targetDeck.sourceId) {
          patch.sourceId = group.sourceId;
        }
        if (Object.keys(patch).length) {
          targetDeck = this.store.updateDeck(targetDeck, patch);
        }
      }
      const deckResult = {
        id: targetDeck.id,
        name: targetDeck.name,
        noteCount: group.rowPlans.length,
        created: !group.existingDeck,
        ...(group.renamedFrom !== null ? { renamedFrom: group.renamedFrom } : {}),
      };
      deckResults.push(deckResult);

      for (const { row, sourceId, existing } of group.rowPlans) {
        if (existing) {
          let current = existing;
          if (current.deckId !== targetDeck.id) {
            drainedDeckIds.add(current.deckId);
            current = this.store.moveBasicNoteToDeck(current, targetDeck.id);
            movedCount += 1;
          }
          const visibleChanged =
            !sameVisibleText(current.fields?.Front, row.front) ||
            !sameVisibleText(current.fields?.Back, row.back) ||
            !sameStringSet(current.tags, row.tags ?? []);
          const metadataChanged = current.sourceType !== "import" || current.sourceId !== sourceId;
          if (visibleChanged || metadataChanged) {
            this.store.updateBasicNote(current, {
              front: visibleChanged ? row.front : current.fields?.Front,
              back: visibleChanged ? row.back : current.fields?.Back,
              tags: visibleChanged ? row.tags ?? [] : current.tags,
              sourceType: "import",
              sourceId,
            });
          }
          if (visibleChanged) {
            updatedCount += 1;
          } else {
            unchangedCount += 1;
          }
          if (row.progress) {
            const cardIds = (noteIndex.cardsByNote.get(current.id) ?? []).map((card) => card.id);
            const outcome = applyProgressToCards(this.store, cardIds, row.progress, touchedCardIds);
            progressAppliedCount += outcome.applied;
            progressSkippedCount += outcome.skipped;
          }
          continue;
        }
        const { note, cards } = this.store.addBasicNote({
          deckId: targetDeck.id,
          front: row.front,
          back: row.back,
          tags: row.tags ?? [],
          sourceType: "import",
          sourceId,
        });
        addedCount += 1;
        cardCount += cards.length;
        if (row.progress) {
          const outcome = applyProgressToCards(
            this.store,
            cards.map((card) => card.id),
            row.progress,
            touchedCardIds,
          );
          progressAppliedCount += outcome.applied;
          progressSkippedCount += outcome.skipped;
        }
      }
    }

    // A deck this import drained completely (every note moved to its source
    // deck) is an empty shell the learner cannot remove, so it goes now.
    // Default stays: it anchors manual adds while "all decks" is selected.
    const targetDeckIds = new Set(deckResults.map((deck) => deck.id));
    if (drainedDeckIds.size) {
      const decksWithNotes = new Set([...this.store.notes.values()].map((note) => note.deckId));
      for (const deckId of drainedDeckIds) {
        const deck = this.store.decks.get(deckId);
        if (!deck || targetDeckIds.has(deckId) || deck.name === "Default" || decksWithNotes.has(deckId)) {
          continue;
        }
        this.store.removeDeck(deckId);
        removedDeckCount += 1;
      }
    }

    this.consumeConfirmation(confirmationId);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: {
        ...inputSummary,
        createdDeckCount,
        addedCount,
        updatedCount,
        unchangedCount,
        movedCount,
        renamedDeckCount,
        removedDeckCount,
        progressAppliedCount,
        progressSkippedCount,
      },
      confirmedByUser: true,
      confirmationId,
    });
    return {
      noteCount: allRows.length,
      cardCount,
      deckCount: deckResults.length,
      createdDeckCount,
      renamedDeckCount,
      removedDeckCount,
      addedCount,
      updatedCount,
      unchangedCount,
      movedCount,
      progressCardCount: inputSummary.progressCardCount,
      progressAppliedCount,
      progressSkippedCount,
      decks: deckResults,
    };
  }

  // Permanently delete one deck and everything under it. High risk, confirmed:
  // the token binds goalId + deckId, and the audit keeps the deck id and the
  // deleted counts, never a card's text. Default is protected because it
  // anchors manual adds while "all decks" is selected.
  deleteDeck({ goalId, deckId, actor, confirmationToken }) {
    const capability = Capability.DELETE_DECK;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { goalId, deckId };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { goalId, deckId },
      inputSummary,
      confirmationToken,
    });
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    if (!this.store.goals.get(goalId)) {
      fail(`goal not found: ${goalId}`, "goal_not_found");
    }
    const deck = this.store.decks.get(deckId);
    if (!deck) {
      fail(`deck not found: ${deckId}`, "deck_not_found");
    }
    if (deck.goalId !== goalId) {
      fail(`deck ${deckId} does not belong to goal ${goalId}`, "deck_goal_mismatch");
    }
    if (deck.name === "Default") {
      fail("the Default deck cannot be deleted", "default_deck_protected");
    }

    const removed = this.store.removeDeckContents(deckId);
    this.store.removeDeck(deckId);

    this.consumeConfirmation(confirmationId);
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: {
        ...inputSummary,
        deletedNoteCount: removed.noteCount,
        deletedCardCount: removed.cardCount,
      },
      confirmedByUser: true,
      confirmationId,
    });
    return {
      deckId,
      deckName: deck.name,
      deletedNoteCount: removed.noteCount,
      deletedCardCount: removed.cardCount,
      deletedReviewLogCount: removed.reviewLogCount,
      deletedPracticeLogCount: removed.practiceLogCount,
    };
  }

  // Coach-page data source: plan + today's tasks + streak + debt, all derived
  // from logs.
  getTodayPlan({ deckId, actor } = {}) {
    const capability = Capability.GET_TODAY_PLAN;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const selectedDeck = deckId ? this.store.decks.get(deckId) : null;
    const inputSummary = { deckId: deckId ?? null };
    if (deckId && !selectedDeck) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: `deck not found: ${deckId}`,
        code: "deck_not_found",
      });
    }
    const plan = selectedDeck
      ? [...this.store.plans.values()].find(
          (item) => item.goalId === selectedDeck.goalId && item.status === "active",
        )
      : this.store.firstActivePlan();
    if (!plan) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: "learning plan not found (store predates v4 seeding — run init)",
        code: "plan_not_found",
      });
    }
    const now = this.store.now();
    const cards = [...this.store.cards.values()].filter((card) => !deckId || card.deckId === deckId);
    const cardIds = new Set(cards.map((card) => card.id));
    const noteIds = new Set(cards.map((card) => card.noteId));
    const reviewLogs = this.store.reviewLogs.filter((log) => cardIds.has(log.cardId));
    const practiceLogs = this.store.practiceLogs.filter((log) => cardIds.has(log.cardId));
    const hasAudioCards = [...this.store.notes.values()].some(
      (note) => noteIds.has(note.id) && noteHasAudio(note),
    );
    const weak = scoreWeakCards({
      cards,
      reviewLogs,
      practiceLogs,
      now,
      limit: plan.weakPerDay,
    });
    const status = computeTodayStatus({
      cards,
      reviewLogs,
      practiceLogs,
      plan,
      hasAudioCards,
      weakAvailable: weak.length,
      now,
    });
    const streak = computeStreak({
      reviewLogs,
      practiceLogs,
      now,
    });
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, date: status.date, completed: status.completed },
    });
    return { plan, deckId: deckId ?? null, ...status, ...streak };
  }

  updatePlan({ planId, newPerDay, shadowMinutesPerDay, weakPerDay, actor, confirmationToken }) {
    const capability = Capability.UPDATE_PLAN;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = {
      planId,
      newPerDay: newPerDay ?? null,
      shadowMinutesPerDay: shadowMinutesPerDay ?? null,
      weakPerDay: weakPerDay ?? null,
    };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { planId, newPerDay, shadowMinutesPerDay, weakPerDay },
      inputSummary,
      confirmationToken,
    });
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    const plan = this.store.getPlan(planId);
    if (!plan) {
      fail(`plan not found: ${planId}`, "plan_not_found");
    }
    for (const [field, value] of Object.entries({ newPerDay, shadowMinutesPerDay, weakPerDay })) {
      if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
        fail(`${field} must be a positive integer`, "invalid_plan_value");
      }
    }
    const updated = this.store.updatePlan({
      ...plan,
      ...(newPerDay !== undefined ? { newPerDay } : {}),
      ...(shadowMinutesPerDay !== undefined ? { shadowMinutesPerDay } : {}),
      ...(weakPerDay !== undefined ? { weakPerDay } : {}),
      updatedAt: this.store.now().toISOString(),
    });
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return updated;
  }

  getWeakCards({ limit, actor } = {}) {
    const capability = Capability.GET_WEAK_CARDS;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { limit: limit ?? null };
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
      this.failBusiness({
        capability,
        riskLevel,
        actor,
        inputSummary,
        message: "limit must be a positive integer",
        code: "invalid_limit",
      });
    }
    const effectiveLimit = limit ?? this.store.firstActivePlan()?.weakPerDay ?? 6;
    const weak = scoreWeakCards({
      cards: [...this.store.cards.values()],
      reviewLogs: this.store.reviewLogs,
      practiceLogs: this.store.practiceLogs,
      now: this.store.now(),
      limit: effectiveLimit,
    });
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, returnedCount: weak.length },
    });
    return weak;
  }

  // Ruling 2026-07-06: practice writes practiceLogs ONLY — never reviewLogs,
  // never card scheduling fields. Confirmation via the gesture surface (the
  // self-rating tap), full token protocol, no second modal.
  recordPractice({ cardId, mode, selfRating, playCount, durationMs, actor, confirmationToken }) {
    const capability = Capability.RECORD_PRACTICE;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { cardId, mode, selfRating };
    const { confirmationId } = this.ensureConfirmed({
      capability,
      riskLevel,
      actor,
      input: { cardId, mode, selfRating },
      inputSummary,
      confirmationToken,
    });
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, confirmationId, message, code });

    if (!["shadow", "drill"].includes(mode)) {
      fail(`invalid mode: ${mode}`, "invalid_practice_value");
    }
    if (!["good", "hard"].includes(selfRating)) {
      fail(`invalid selfRating: ${selfRating}`, "invalid_practice_value");
    }
    if (!this.store.getCard(cardId)) {
      fail(`card not found: ${cardId}`, "card_not_found");
    }
    const log = {
      id: nextId("prac"),
      cardId,
      mode,
      selfRating,
      playCount: playCount ?? 0,
      durationMs: Math.min(durationMs ?? 0, PRACTICE_DURATION_CAP_MS),
      createdAt: this.store.now().toISOString(),
    };
    this.store.addPracticeLog(log);
    this.consumeConfirmation(confirmationId);
    this.recordAudit({ capability, riskLevel, actor, inputSummary, confirmedByUser: true, confirmationId });
    return log;
  }

  // drill: the weak queue; shadow: audio cards ordered weak-first.
  getPracticeQueue({ mode, limit, deckId, actor } = {}) {
    const capability = Capability.GET_PRACTICE_QUEUE;
    const riskLevel = AgentCapabilities[capability].riskLevel;
    this.requireActor({ capability, riskLevel, actor });
    const inputSummary = { mode, limit: limit ?? null, deckId: deckId ?? null };
    const fail = (message, code) =>
      this.failBusiness({ capability, riskLevel, actor, inputSummary, message, code });

    if (!["shadow", "drill"].includes(mode)) {
      fail(`invalid mode: ${mode}`, "invalid_practice_value");
    }
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
      fail("limit must be a positive integer", "invalid_limit");
    }
    if (deckId && !this.store.decks.get(deckId)) {
      fail(`deck not found: ${deckId}`, "deck_not_found");
    }
    const plan = this.store.firstActivePlan();
    const now = this.store.now();
    const cards = [...this.store.cards.values()].filter((card) => !deckId || card.deckId === deckId);
    let queue;
    if (mode === "drill") {
      queue = scoreWeakCards({
        cards,
        reviewLogs: this.store.reviewLogs,
        practiceLogs: this.store.practiceLogs,
        now,
        limit: limit ?? plan?.weakPerDay ?? 6,
      });
    } else {
      const audioNoteIds = new Set(
        [...this.store.notes.values()]
          .filter((note) => (!deckId || note.deckId === deckId) && noteHasAudio(note))
          .map((note) => note.id),
      );
      const audioCards = cards.filter((card) => audioNoteIds.has(card.noteId));
      const weakRank = new Map(
        scoreWeakCards({
          cards: audioCards,
          reviewLogs: this.store.reviewLogs,
          practiceLogs: this.store.practiceLogs,
          now,
          limit: audioCards.length,
        }).map((item, index) => [item.cardId, { index, ...item }]),
      );
      audioCards.sort((a, b) => {
        const ra = weakRank.get(a.id)?.index ?? Number.MAX_SAFE_INTEGER;
        const rb = weakRank.get(b.id)?.index ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || new Date(a.dueAt) - new Date(b.dueAt);
      });
      queue = audioCards.slice(0, limit ?? 20).map((card) => ({
        cardId: card.id,
        score: weakRank.get(card.id)?.score ?? 0,
        reasons: weakRank.get(card.id)?.reasons ?? [],
      }));
    }
    this.recordAudit({
      capability,
      riskLevel,
      actor,
      inputSummary: { ...inputSummary, returnedCount: queue.length },
    });
    return queue;
  }
}
