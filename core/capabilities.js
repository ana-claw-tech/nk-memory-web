import { Capability, RiskLevel } from "./audit.js";
import { invocationError } from "./errors.js";
import { validateCapabilityInput } from "./validation.js";

export const AgentCapabilities = Object.freeze({
  [Capability.PROPOSE_MEMORY_ITEMS]: Object.freeze({
    name: Capability.PROPOSE_MEMORY_ITEMS,
    title: "Propose memory drafts",
    description: "Extract candidate memory items from user-provided text. This never writes durable cards.",
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["text"],
      properties: Object.freeze({
        text: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      }),
    }),
  }),
  [Capability.COMMIT_MEMORY_DRAFT]: Object.freeze({
    name: Capability.COMMIT_MEMORY_DRAFT,
    title: "Commit memory draft",
    description: "Turn a pending draft into durable notes and reviewable cards.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    // Fields the user actually consents to; the confirmation token is bound to
    // a hash of exactly these fields.
    confirmationFields: Object.freeze(["draftId", "deckId"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["draftId", "deckId"],
      properties: Object.freeze({
        draftId: { type: "string" },
        deckId: { type: "string" },
      }),
    }),
  }),
  [Capability.DISCARD_MEMORY_DRAFT]: Object.freeze({
    name: Capability.DISCARD_MEMORY_DRAFT,
    title: "Discard memory draft",
    description: "Discard a pending memory draft without creating notes or cards.",
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["draftId"],
      properties: Object.freeze({
        draftId: { type: "string" },
      }),
    }),
  }),
  [Capability.ANSWER_REVIEW]: Object.freeze({
    name: Capability.ANSWER_REVIEW,
    title: "Submit review result",
    description: "Record a user's recall rating and update the card schedule.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    // millisecondsTaken is telemetry, not consent — deliberately not bound.
    confirmationFields: Object.freeze(["cardId", "rating"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["cardId", "rating"],
      properties: Object.freeze({
        cardId: { type: "string" },
        rating: { type: "string", enum: ["again", "hard", "good", "easy"] },
        millisecondsTaken: { type: "number" },
      }),
    }),
  }),
  [Capability.ADD_NOTE]: Object.freeze({
    name: Capability.ADD_NOTE,
    title: "Add note",
    description: "Create a durable note and its reviewable cards from confirmed user content.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["deckId", "front", "back", "tags"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["deckId", "front", "back"],
      properties: Object.freeze({
        deckId: { type: "string" },
        front: { type: "string" },
        back: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      }),
    }),
  }),
  [Capability.CREATE_GOAL]: Object.freeze({
    name: Capability.CREATE_GOAL,
    title: "Create learning goal",
    description: "Create a durable learning goal that decks and reminders can attach to.",
    // Medium risk (no memory content is written) but still requires the
    // user's confirmation — durable structure must not appear silently.
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["name", "dailyMinutes"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["name"],
      properties: Object.freeze({
        name: { type: "string" },
        dailyMinutes: { type: "number" },
      }),
    }),
  }),
  [Capability.GET_DUE_REVIEWS]: Object.freeze({
    name: Capability.GET_DUE_REVIEWS,
    title: "Get due reviews",
    description:
      "List cards that are due for review (or due within aheadDays), optionally scoped to a deck or goal; the new-card queue is shuffled unless order is \"due\". Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        deckId: { type: "string" },
        goalId: { type: "string" },
        limit: { type: "number" },
        queue: { type: "string", enum: ["all", "new", "due"] },
        aheadDays: { type: "number" },
        order: { type: "string", enum: ["due", "random"] },
      }),
    }),
  }),
  [Capability.RENDER_CARD]: Object.freeze({
    name: Capability.RENDER_CARD,
    title: "Render card",
    description: "Render the question and answer sides of a single card. Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["cardId"],
      properties: Object.freeze({
        cardId: { type: "string" },
      }),
    }),
  }),
  [Capability.ANALYZE_LEARNING_STATUS]: Object.freeze({
    name: Capability.ANALYZE_LEARNING_STATUS,
    title: "Analyze learning status",
    description: "Aggregate learning statistics (counts, states, recent review quality). Returns aggregates only, never card content.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        goalId: { type: "string" },
        sinceDays: { type: "number" },
      }),
    }),
  }),
  [Capability.CREATE_REMINDER]: Object.freeze({
    name: Capability.CREATE_REMINDER,
    title: "Create review reminder",
    description: "Store a review reminder schedule. Local-first: this records configuration only; delivery needs a server (MVP 2).",
    // Medium risk but requires confirmation: it claims the right to interrupt
    // the user. This is the decoupled requiresConfirmation flag at work.
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["goalId", "timeOfDay", "daysOfWeek"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["timeOfDay"],
      properties: Object.freeze({
        goalId: { type: "string" },
        timeOfDay: { type: "string" },
        daysOfWeek: { type: "array", items: { type: "number" } },
      }),
    }),
  }),
  [Capability.EXPORT_MEMORY]: Object.freeze({
    name: Capability.EXPORT_MEMORY,
    title: "Export memory data",
    description: "Export the memory store (all, or scoped to a goal/deck). Read-only but data egress: requires user confirmation.",
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["scope", "goalId", "deckId"]),
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        scope: { type: "string", enum: ["all", "goal", "deck"] },
        goalId: { type: "string" },
        deckId: { type: "string" },
      }),
    }),
  }),
  [Capability.IMPORT_NOTES]: Object.freeze({
    name: Capability.IMPORT_NOTES,
    title: "Import notes",
    description: "Import a user-selected batch of notes (Anki TSV/CSV rows) into a deck. One confirmation covers the whole batch.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    // Ruling 2026-07-06: the token binds the FULL batch content hash; the
    // audit records counts only, never note text.
    confirmationFields: Object.freeze(["deckId", "notes"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["deckId", "notes"],
      properties: Object.freeze({
        deckId: { type: "string" },
        notes: { type: "array", items: { type: "object" } },
      }),
    }),
  }),
  [Capability.IMPORT_PACK]: Object.freeze({
    name: Capability.IMPORT_PACK,
    title: "Import card pack",
    description: "Import one card pack into named decks, creating missing decks atomically.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    // The token binds every deck name and every note, while audits retain
    // aggregate counts only.
    confirmationFields: Object.freeze(["goalId", "decks"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["goalId", "decks"],
      properties: Object.freeze({
        goalId: { type: "string" },
        decks: { type: "array", items: { type: "object" } },
      }),
    }),
  }),
  [Capability.DELETE_DECK]: Object.freeze({
    name: Capability.DELETE_DECK,
    title: "Delete deck",
    description: "Permanently delete one deck together with all its cards, notes and study logs.",
    riskLevel: RiskLevel.HIGH,
    requiresConfirmation: true,
    // The token binds the exact deck; audits keep the id and counts only.
    confirmationFields: Object.freeze(["goalId", "deckId"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["goalId", "deckId"],
      properties: Object.freeze({
        goalId: { type: "string" },
        deckId: { type: "string" },
      }),
    }),
  }),
  [Capability.OPEN_SESSION]: Object.freeze({
    name: Capability.OPEN_SESSION,
    title: "Open study session",
    description: "Record that the app was opened (timestamp, platform). Low-risk local log; no card content.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["platform"],
      properties: Object.freeze({
        platform: { type: "string" },
        screen: { type: "string" },
      }),
    }),
  }),
  [Capability.CLOSE_SESSION]: Object.freeze({
    name: Capability.CLOSE_SESSION,
    title: "Close study session",
    description: "Record that the app went to background/closed: duration and how many cards were studied since opening.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["sessionId"],
      properties: Object.freeze({
        sessionId: { type: "string" },
        screens: { type: "array", items: { type: "string" } },
      }),
    }),
  }),
  [Capability.GET_STUDY_DAYS]: Object.freeze({
    name: Capability.GET_STUDY_DAYS,
    title: "Get study days",
    description: "Per-day usage: opens, minutes, cards reviewed/learned/practiced, for the last N days. Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        days: { type: "number" },
      }),
    }),
  }),
  [Capability.GET_TODAY_PLAN]: Object.freeze({
    name: Capability.GET_TODAY_PLAN,
    title: "Get today's plan",
    description: "Read the learning plan and today's task progress (coach page data source). Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        deckId: { type: "string" },
      }),
    }),
  }),
  [Capability.UPDATE_PLAN]: Object.freeze({
    name: Capability.UPDATE_PLAN,
    title: "Update learning plan",
    description: "Change daily targets (new cards, shadow minutes, weak drills).",
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["planId", "newPerDay", "shadowMinutesPerDay", "weakPerDay"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["planId"],
      properties: Object.freeze({
        planId: { type: "string" },
        newPerDay: { type: "number" },
        shadowMinutesPerDay: { type: "number" },
        weakPerDay: { type: "number" },
      }),
    }),
  }),
  [Capability.GET_WEAK_CARDS]: Object.freeze({
    name: Capability.GET_WEAK_CARDS,
    title: "Get weak cards",
    description: "Rank weak cards from local review/practice history, with human-readable reasons. Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: [],
      properties: Object.freeze({
        limit: { type: "number" },
      }),
    }),
  }),
  [Capability.RECORD_PRACTICE]: Object.freeze({
    name: Capability.RECORD_PRACTICE,
    title: "Record practice result",
    description: "Record a shadow-reading or weak-drill self-assessment. Writes practiceLogs ONLY — never reviewLogs, never card scheduling.",
    // Ruling 2026-07-06: medium + confirmation via the gesture surface (the
    // self-rating tap), same treatment as review.answer — no second modal.
    riskLevel: RiskLevel.MEDIUM,
    requiresConfirmation: true,
    confirmationFields: Object.freeze(["cardId", "mode", "selfRating"]),
    inputSchema: Object.freeze({
      type: "object",
      required: ["cardId", "mode", "selfRating"],
      properties: Object.freeze({
        cardId: { type: "string" },
        mode: { type: "string", enum: ["shadow", "drill"] },
        selfRating: { type: "string", enum: ["good", "hard"] },
        playCount: { type: "number" },
        durationMs: { type: "number" },
      }),
    }),
  }),
  [Capability.GET_PRACTICE_QUEUE]: Object.freeze({
    name: Capability.GET_PRACTICE_QUEUE,
    title: "Get practice queue",
    description: "Cards for a practice session: drill = weak queue; shadow = audio cards, weak-first. Read-only.",
    riskLevel: RiskLevel.LOW,
    requiresConfirmation: false,
    inputSchema: Object.freeze({
      type: "object",
      required: ["mode"],
      properties: Object.freeze({
        mode: { type: "string", enum: ["shadow", "drill"] },
        limit: { type: "number" },
        deckId: { type: "string" },
      }),
    }),
  }),
});

// Whether confirmation is needed is declared per capability, NOT derived from
// riskLevel — goal.create / reminder.create / memory.export are medium risk
// and still require confirmation.
export function requiresUserConfirmation(descriptor) {
  return descriptor?.requiresConfirmation === true;
}

export function listAgentCapabilities() {
  return Object.values(AgentCapabilities);
}

export function invokeAgentCapability(core, name, input = {}, options = {}) {
  const descriptor = AgentCapabilities[name];
  if (!descriptor) {
    throw invocationError(`unknown capability: ${name}`, "unknown_capability");
  }

  const { actor, confirmationToken } = options;
  core.requireActor({ capability: name, riskLevel: descriptor.riskLevel, actor });

  const validationErrors = validateCapabilityInput(descriptor.inputSchema, input);
  if (validationErrors.length > 0) {
    const message = `invalid input for ${name}: ${validationErrors.join("; ")}`;
    core.recordAudit({
      capability: name,
      riskLevel: descriptor.riskLevel,
      actor,
      inputSummary: { validationErrors },
      result: "blocked",
      errorMessage: message,
    });
    throw invocationError(message, "invalid_input");
  }

  // Dispatch with explicit fields instead of spreading input: properties
  // outside the schema (e.g. a forged answeredAt) must not reach the core.
  if (name === Capability.PROPOSE_MEMORY_ITEMS) {
    return core.proposeMemoryItems({ text: input.text, tags: input.tags, actor });
  }
  if (name === Capability.COMMIT_MEMORY_DRAFT) {
    return core.commitMemoryDraft({ draftId: input.draftId, deckId: input.deckId, actor, confirmationToken });
  }
  if (name === Capability.DISCARD_MEMORY_DRAFT) {
    return core.discardMemoryDraft({ draftId: input.draftId, actor });
  }
  if (name === Capability.ANSWER_REVIEW) {
    return core.answerReview({
      cardId: input.cardId,
      rating: input.rating,
      millisecondsTaken: input.millisecondsTaken,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.ADD_NOTE) {
    return core.addBasicNote({
      deckId: input.deckId,
      front: input.front,
      back: input.back,
      tags: input.tags,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.CREATE_GOAL) {
    return core.createLearningGoal({ name: input.name, dailyMinutes: input.dailyMinutes, actor, confirmationToken });
  }
  if (name === Capability.GET_DUE_REVIEWS) {
    return core.getDueReviews({
      deckId: input.deckId,
      goalId: input.goalId,
      aheadDays: input.aheadDays,
      order: input.order,
      limit: input.limit,
      queue: input.queue,
      actor,
    });
  }
  if (name === Capability.RENDER_CARD) {
    return core.renderReviewCard({ cardId: input.cardId, actor });
  }
  if (name === Capability.ANALYZE_LEARNING_STATUS) {
    return core.analyzeLearningStatus({ goalId: input.goalId, sinceDays: input.sinceDays, actor });
  }
  if (name === Capability.CREATE_REMINDER) {
    return core.createReviewReminder({
      goalId: input.goalId,
      timeOfDay: input.timeOfDay,
      daysOfWeek: input.daysOfWeek,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.EXPORT_MEMORY) {
    return core.exportMemoryData({
      scope: input.scope,
      goalId: input.goalId,
      deckId: input.deckId,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.IMPORT_NOTES) {
    return core.importNotes({ deckId: input.deckId, notes: input.notes, actor, confirmationToken });
  }
  if (name === Capability.IMPORT_PACK) {
    return core.importPack({ goalId: input.goalId, decks: input.decks, actor, confirmationToken });
  }
  if (name === Capability.DELETE_DECK) {
    return core.deleteDeck({ goalId: input.goalId, deckId: input.deckId, actor, confirmationToken });
  }
  if (name === Capability.OPEN_SESSION) {
    return core.openSession({ platform: input.platform, screen: input.screen, actor });
  }
  if (name === Capability.CLOSE_SESSION) {
    return core.closeSession({ sessionId: input.sessionId, screens: input.screens, actor });
  }
  if (name === Capability.GET_STUDY_DAYS) {
    return core.getStudyDays({ days: input.days, actor });
  }
  if (name === Capability.GET_TODAY_PLAN) {
    return core.getTodayPlan({ deckId: input.deckId, actor });
  }
  if (name === Capability.UPDATE_PLAN) {
    return core.updatePlan({
      planId: input.planId,
      newPerDay: input.newPerDay,
      shadowMinutesPerDay: input.shadowMinutesPerDay,
      weakPerDay: input.weakPerDay,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.GET_WEAK_CARDS) {
    return core.getWeakCards({ limit: input.limit, actor });
  }
  if (name === Capability.RECORD_PRACTICE) {
    return core.recordPractice({
      cardId: input.cardId,
      mode: input.mode,
      selfRating: input.selfRating,
      playCount: input.playCount,
      durationMs: input.durationMs,
      actor,
      confirmationToken,
    });
  }
  if (name === Capability.GET_PRACTICE_QUEUE) {
    return core.getPracticeQueue({ mode: input.mode, limit: input.limit, deckId: input.deckId, actor });
  }

  throw invocationError(`capability is registered but not invokable: ${name}`, "unknown_capability");
}
