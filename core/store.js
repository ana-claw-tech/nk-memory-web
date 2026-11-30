import { nextId } from "./id.js";
import { DEFAULT_PLAN_VALUES } from "./plan.js";
import { CardState, DefaultBasicNotetype } from "./types.js";

export class MemoryStore {
  constructor(now = () => new Date()) {
    this.now = now;
    this.users = new Map();
    this.goals = new Map();
    this.decks = new Map();
    this.notetypes = new Map([[DefaultBasicNotetype.id, structuredClone(DefaultBasicNotetype)]]);
    this.notes = new Map();
    this.cards = new Map();
    this.memoryDrafts = new Map();
    this.confirmations = new Map();
    this.reminders = new Map();
    this.plans = new Map();
    this.reviewLogs = [];
    this.practiceLogs = [];
    this.auditLogs = [];
    // App usage sessions (open/close timestamps + what was studied in between).
    this.sessionLogs = [];
  }

  createUser(attrs = {}) {
    const user = {
      id: attrs.id ?? nextId("user"),
      createdAt: this.now().toISOString(),
      ...attrs,
    };
    this.users.set(user.id, user);
    return user;
  }

  createGoal({ userId, name, dailyMinutes = 10 }) {
    const goal = {
      id: nextId("goal"),
      userId,
      name,
      dailyMinutes,
      status: "active",
      createdAt: this.now().toISOString(),
    };
    this.goals.set(goal.id, goal);
    return goal;
  }

  createDeck({ goalId, name, newLimit = 10, reviewLimit = 100, sourceId }) {
    const deck = {
      id: nextId("deck"),
      goalId,
      name,
      newLimit,
      reviewLimit,
      // Stable identity of the deck's origin (Anki deck id, Studio project,
      // another phone's deck) so a renamed source deck updates in place.
      ...(sourceId ? { sourceId } : {}),
      createdAt: this.now().toISOString(),
    };
    this.decks.set(deck.id, deck);
    return deck;
  }

  updateDeck(deck, patch) {
    const updated = { ...deck, ...patch, updatedAt: this.now().toISOString() };
    this.decks.set(updated.id, updated);
    return updated;
  }

  removeDeck(deckId) {
    return this.decks.delete(deckId);
  }

  // Cascade delete of one deck's contents: its cards, notes, and every review
  // and practice log that pointed at those cards. Returns counts only.
  removeDeckContents(deckId) {
    const cardIds = new Set();
    for (const card of [...this.cards.values()]) {
      if (card.deckId === deckId) {
        this.cards.delete(card.id);
        cardIds.add(card.id);
      }
    }
    let noteCount = 0;
    for (const note of [...this.notes.values()]) {
      if (note.deckId === deckId) {
        this.notes.delete(note.id);
        noteCount += 1;
      }
    }
    const reviewLogCount = this.reviewLogs.length;
    const practiceLogCount = this.practiceLogs.length;
    this.reviewLogs = this.reviewLogs.filter((log) => !cardIds.has(log.cardId));
    this.practiceLogs = this.practiceLogs.filter((log) => !cardIds.has(log.cardId));
    return {
      noteCount,
      cardCount: cardIds.size,
      reviewLogCount: reviewLogCount - this.reviewLogs.length,
      practiceLogCount: practiceLogCount - this.practiceLogs.length,
    };
  }

  addBasicNote({ deckId, front, back, tags = [], sourceType = "manual", sourceId }) {
    const note = {
      id: nextId("note"),
      deckId,
      notetypeId: DefaultBasicNotetype.id,
      fields: {
        Front: front,
        Back: back,
      },
      tags,
      sourceType,
      ...(sourceId ? { sourceId } : {}),
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    };
    this.notes.set(note.id, note);

    const card = {
      id: nextId("card"),
      noteId: note.id,
      deckId,
      templateIndex: 0,
      state: CardState.NEW,
      dueAt: this.now().toISOString(),
      intervalDays: 0,
      ease: 2.5,
      reps: 0,
      lapses: 0,
      createdAt: this.now().toISOString(),
    };
    this.cards.set(card.id, card);

    return { note, cards: [card] };
  }

  findNotesBySourceId({ deckId, sourceId }) {
    return [...this.notes.values()].filter(
      (note) => note.deckId === deckId && note.sourceId === sourceId,
    );
  }

  updateBasicNote(note, { front, back, tags, sourceType, sourceId }) {
    const updated = {
      ...note,
      fields: { Front: front, Back: back },
      tags,
      sourceType,
      sourceId,
      updatedAt: this.now().toISOString(),
    };
    this.notes.set(updated.id, updated);
    return updated;
  }

  moveBasicNoteToDeck(note, deckId) {
    const moved = { ...note, deckId, updatedAt: this.now().toISOString() };
    this.notes.set(moved.id, moved);
    for (const card of this.cards.values()) {
      if (card.noteId === moved.id && card.deckId !== deckId) {
        this.cards.set(card.id, { ...card, deckId });
      }
    }
    return moved;
  }

  getNotetype(id) {
    return this.notetypes.get(id);
  }

  getNote(id) {
    return this.notes.get(id);
  }

  getCard(id) {
    return this.cards.get(id);
  }

  updateCard(card) {
    this.cards.set(card.id, card);
    return card;
  }

  addReviewLog(log) {
    this.reviewLogs.push(log);
    return log;
  }

  addAuditLog(log) {
    this.auditLogs.push(log);
    return log;
  }

  addSessionLog(log) {
    this.sessionLogs.push(log);
    return log;
  }

  getSessionLog(id) {
    return this.sessionLogs.find((log) => log.id === id);
  }

  updateSessionLog(log) {
    const index = this.sessionLogs.findIndex((item) => item.id === log.id);
    if (index >= 0) this.sessionLogs[index] = log;
    return log;
  }

  removeConfirmation(id) {
    this.confirmations.delete(id);
  }

  addMemoryDraft(draft) {
    this.memoryDrafts.set(draft.id, draft);
    return draft;
  }

  getMemoryDraft(id) {
    return this.memoryDrafts.get(id);
  }

  updateMemoryDraft(draft) {
    this.memoryDrafts.set(draft.id, draft);
    return draft;
  }

  addConfirmation(confirmation) {
    this.confirmations.set(confirmation.id, confirmation);
    return confirmation;
  }

  getConfirmation(id) {
    return this.confirmations.get(id);
  }

  updateConfirmation(confirmation) {
    this.confirmations.set(confirmation.id, confirmation);
    return confirmation;
  }

  addReminder(reminder) {
    this.reminders.set(reminder.id, reminder);
    return reminder;
  }

  createPlan({ goalId, name = "Default English Plan", ...values }) {
    const plan = {
      id: nextId("plan"),
      goalId,
      name,
      ...DEFAULT_PLAN_VALUES,
      ...values,
      status: "active",
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  getPlan(id) {
    return this.plans.get(id);
  }

  updatePlan(plan) {
    this.plans.set(plan.id, plan);
    return plan;
  }

  firstActivePlan() {
    return [...this.plans.values()].find((plan) => plan.status === "active");
  }

  addPracticeLog(log) {
    this.practiceLogs.push(log);
    return log;
  }

  getReminder(id) {
    return this.reminders.get(id);
  }

  findPendingConfirmation({ capability, inputHash, requesterId, now }) {
    return [...this.confirmations.values()].find(
      (item) =>
        item.status === "pending" &&
        item.capability === capability &&
        item.inputHash === inputHash &&
        item.requestedBy?.id === requesterId &&
        new Date(item.expiresAt).getTime() > now.getTime(),
    );
  }

  toJSON() {
    return {
      version: 5,
      users: [...this.users.values()],
      goals: [...this.goals.values()],
      decks: [...this.decks.values()],
      notetypes: [...this.notetypes.values()],
      notes: [...this.notes.values()],
      cards: [...this.cards.values()],
      memoryDrafts: [...this.memoryDrafts.values()],
      confirmations: [...this.confirmations.values()],
      reminders: [...this.reminders.values()],
      plans: [...this.plans.values()],
      // Copies, not live references: a snapshot must not change when the
      // store keeps appending after toJSON() returns.
      reviewLogs: [...this.reviewLogs],
      practiceLogs: [...this.practiceLogs],
      auditLogs: [...this.auditLogs],
      sessionLogs: [...this.sessionLogs],
    };
  }

  static fromJSON(snapshot, now = () => new Date()) {
    const store = new MemoryStore(now);
    store.users = new Map((snapshot.users ?? []).map((item) => [item.id, item]));
    store.goals = new Map((snapshot.goals ?? []).map((item) => [item.id, item]));
    store.decks = new Map((snapshot.decks ?? []).map((item) => [item.id, item]));
    store.notetypes = new Map((snapshot.notetypes ?? []).map((item) => [item.id, item]));
    if (!store.notetypes.has(DefaultBasicNotetype.id)) {
      store.notetypes.set(DefaultBasicNotetype.id, structuredClone(DefaultBasicNotetype));
    }
    store.notes = new Map((snapshot.notes ?? []).map((item) => [item.id, item]));
    store.cards = new Map((snapshot.cards ?? []).map((item) => [item.id, item]));
    store.memoryDrafts = new Map((snapshot.memoryDrafts ?? []).map((item) => [item.id, item]));
    store.confirmations = new Map((snapshot.confirmations ?? []).map((item) => [item.id, item]));
    store.reminders = new Map((snapshot.reminders ?? []).map((item) => [item.id, item]));
    store.plans = new Map((snapshot.plans ?? []).map((item) => [item.id, item]));
    store.reviewLogs = snapshot.reviewLogs ?? [];
    store.practiceLogs = snapshot.practiceLogs ?? [];
    store.auditLogs = snapshot.auditLogs ?? [];
    store.sessionLogs = snapshot.sessionLogs ?? [];
    return store;
  }
}
