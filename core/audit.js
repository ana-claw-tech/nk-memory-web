import { nextId } from "./id.js";

export const RiskLevel = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
});

export const Capability = Object.freeze({
  ADD_NOTE: "memory.note.add",
  PROPOSE_MEMORY_ITEMS: "memory.inbox.propose",
  COMMIT_MEMORY_DRAFT: "memory.inbox.commit",
  DISCARD_MEMORY_DRAFT: "memory.inbox.discard",
  ANSWER_REVIEW: "review.answer",
  CREATE_GOAL: "goal.create",
  GET_DUE_REVIEWS: "review.get_due",
  RENDER_CARD: "card.render",
  ANALYZE_LEARNING_STATUS: "learning.analyze_status",
  CREATE_REMINDER: "reminder.create",
  EXPORT_MEMORY: "memory.export",
  IMPORT_NOTES: "memory.notes.import",
  IMPORT_PACK: "memory.pack.import",
  DELETE_DECK: "memory.deck.delete",
  GET_TODAY_PLAN: "plan.get_today",
  UPDATE_PLAN: "plan.update",
  GET_WEAK_CARDS: "learning.get_weak_cards",
  RECORD_PRACTICE: "practice.record",
  GET_PRACTICE_QUEUE: "practice.get_queue",
  // Usage sessions: when the app was opened/closed and what was studied in between.
  OPEN_SESSION: "learning.session.open",
  CLOSE_SESSION: "learning.session.close",
  GET_STUDY_DAYS: "learning.get_study_days",
  // Approving a confirmation is itself audited. It is deliberately NOT part of
  // the agent-facing registry: only the confirmation surface (UI/CLI) uses it.
  APPROVE_CONFIRMATION: "confirmation.approve",
});

export function isValidActor(actor) {
  return (
    Boolean(actor) &&
    (actor.type === "user" || actor.type === "agent") &&
    typeof actor.id === "string" &&
    actor.id.length > 0
  );
}

export function createAuditLog({
  capability,
  riskLevel,
  // No default actor: callers must state who is acting. A missing actor is
  // rejected by the core and recorded as null, never silently logged as user.
  actor = null,
  inputSummary = {},
  confirmedByUser = false,
  confirmationId = null,
  result = "success",
  errorMessage = null,
  createdAt = new Date(),
}) {
  return {
    id: nextId("audit"),
    capability,
    riskLevel,
    actor,
    inputSummary,
    confirmedByUser: confirmedByUser === true,
    confirmationId,
    result,
    errorMessage,
    createdAt: createdAt.toISOString(),
  };
}
