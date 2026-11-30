// The single business entry point for the web learning client. The UI
// (learn.js) imports ONLY this module — never the store, the core, or the
// server client directly. It is a port of apps/weapp/services/nk.js: the same
// capabilities, the same confirmation protocol, the same pack semantics; only
// the storage adapter differs (the account's versioned snapshot on the Studio
// server instead of the phone's file system).
import { NkCore } from "../core/core.js";
import {
  AgentCapabilities,
  attachDeckSourceIds,
  attachPackProgress,
  buildPackFiles,
  buildStoredZip,
  Capability,
  collectAudioRefs,
  extractSoundRefs,
  invokeAgentCapability,
  MemoryStore,
  PACK_LIMITS,
  parseNotesFile,
  parsePackMetadata,
  parsePackProgress,
  planPackImport,
  Rating,
  scanZipEntries,
} from "../core/index.js";
import { confirmWithDialog, confirmWithGesture } from "./confirm.js";
import { createMemoryApi } from "./memory-api.js";
import { getLocalSettings, saveLocalSettings } from "./settings.js";
import { findZipEntry, listZipEntries, readZipEntryText } from "./zip-reader.js";

export { Capability, Rating, parseNotesFile, getLocalSettings, saveLocalSettings };
export { checkFill, checkJudge, classifyQuiz, suggestRating } from "../core/index.js";

const MEDIA_NAME = /^(?![.\s])[^/\\\x00-\x1f]{1,119}\.(?:mp3|m4a)$/i;
const READ_SAVE_DELAY_MS = 1500;
// Audit rows older than this move from the hot snapshot to the monthly archive.
export const AUDIT_KEEP_DAYS = 7;

let store = null;
let core = null;
let actor = null;
let api = null;
let version = 0;
let mediaIndex = new Map(); // filename -> sizeBytes
let dirty = false;
let saving = null;
let saveTimer = null;
let conflicted = false;
const listeners = { conflict: new Set(), saved: new Set() };

export function on(event, handler) {
  listeners[event]?.add(handler);
  return () => listeners[event]?.delete(handler);
}

function emit(event, payload) {
  for (const handler of listeners[event] ?? []) {
    try {
      handler(payload);
    } catch (error) {
      console.error(error);
    }
  }
}

// ---- Persistence: versioned snapshot on the server ----
// Reads only add audit rows, so they are saved lazily; writes are flushed at
// once. A 409 means another tab/device saved first: we stop saving and let the
// UI offer a reload — never overwrite someone else's study session.

function scheduleSave() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    flush().catch(() => {});
  }, READ_SAVE_DELAY_MS);
}

export async function flush() {
  clearTimeout(saveTimer);
  if (conflicted) return false;
  if (saving) {
    await saving;
    if (!dirty) return !conflicted;
  }
  if (!dirty) return true;
  dirty = false;
  saving = (async () => {
    try {
      await rotateAuditLogs();
      const result = await api.saveMemory(store.toJSON(), version);
      version = result.version;
      emit("saved", result);
      return true;
    } catch (error) {
      if (error.code === "version_conflict") {
        conflicted = true;
        emit("conflict", error);
        return false;
      }
      dirty = true;
      throw error;
    } finally {
      saving = null;
      if (dirty && !conflicted) scheduleSave();
    }
  })();
  return saving;
}

// Every capability call leaves an audit row; keeping them all inside the
// snapshot (re-sent on every save) is what would make saves slow over time.
// Older rows are appended to the server's monthly archive and dropped from the
// snapshot only after the append succeeded — nothing is ever lost.
async function rotateAuditLogs({ keepDays = AUDIT_KEEP_DAYS } = {}) {
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const keep = [];
  const archive = [];
  for (const log of store.auditLogs) {
    (new Date(log.createdAt).getTime() >= cutoff ? keep : archive).push(log);
  }
  if (!archive.length) return 0;
  try {
    await api.appendAudit(archive);
    store.auditLogs = keep;
    return archive.length;
  } catch (error) {
    return 0; // keep every row in the snapshot rather than lose it
  }
}

export async function auditArchiveReport() {
  const months = await api.listAudit();
  return { months, bytes: months.reduce((sum, item) => sum + item.bytes, 0), url: (month) => api.auditUrl(month) };
}

// ---- Usage sessions: 每次打开的时间、停留时长、这一次学了几张 ----
// One session per foreground stay (enter/visible → hidden/leave). A session
// that never closes (tab killed) keeps its open timestamp; the per-day report
// still counts its cards from the review/practice logs.
let sessionId = null;
const sessionScreens = new Set();

export async function openSession(platform = "web", screen) {
  if (sessionId) {
    await closeSession();
  }
  sessionScreens.clear();
  const log = await invoke(Capability.OPEN_SESSION, screen ? { platform, screen } : { platform });
  sessionId = log.id;
  if (screen) sessionScreens.add(screen);
  return log;
}

export function noteScreen(name) {
  if (name) sessionScreens.add(name);
}

export async function closeSession() {
  if (!sessionId || !store) {
    return null;
  }
  const id = sessionId;
  sessionId = null;
  const result = await invoke(Capability.CLOSE_SESSION, { sessionId: id, screens: [...sessionScreens] });
  sessionScreens.clear();
  dirty = true;
  await flush();
  return result;
}

export function getStudyDays(days = 14) {
  return invoke(Capability.GET_STUDY_DAYS, { days });
}

// "account" (Studio server) or "browser" (IndexedDB, static build).
export function storageKind() {
  return api?.kind ?? "account";
}

export function isConflicted() {
  return conflicted;
}

export function memoryVersion() {
  return version;
}

// `memoryApi` swaps the storage adapter: the Studio passes nothing and gets
// the account's HTTP client; the static build passes createLocalMemoryApi().
export async function bootstrap({ csrfToken, memoryApi } = {}) {
  api = memoryApi ?? api ?? createMemoryApi({ csrfToken });
  clearTimeout(saveTimer);
  dirty = false;
  conflicted = false;
  const loaded = await api.loadMemory();
  version = loaded.version;
  store = loaded.snapshot ? MemoryStore.fromJSON(loaded.snapshot) : new MemoryStore();
  core = new NkCore(store);

  // First-launch seeding — the only sanctioned direct store writes outside
  // the core, mirroring the mini program and the CLI.
  let seeded = !loaded.snapshot;
  let user = [...store.users.values()][0];
  if (!user) {
    user = store.createUser({ id: "local_user" });
    seeded = true;
  }
  let goal = [...store.goals.values()].find((item) => item.userId === user.id);
  if (!goal) {
    goal = store.createGoal({ userId: user.id, name: "Default" });
    seeded = true;
  }
  let deck = [...store.decks.values()].find((item) => item.goalId === goal.id);
  if (!deck) {
    deck = store.createDeck({ goalId: goal.id, name: "Default" });
    seeded = true;
  }
  let plan = [...store.plans.values()].find((item) => item.goalId === goal.id);
  if (!plan) {
    plan = store.createPlan({ goalId: goal.id });
    seeded = true;
  }
  actor = { type: "user", id: user.id };
  await refreshMedia();
  if (seeded) {
    dirty = true;
    await flush();
  }
  return { user, goal, deck, plan };
}

export function reset() {
  clearTimeout(saveTimer);
  sessionId = null;
  sessionScreens.clear();
  store = null;
  core = null;
  actor = null;
  api = null;
  version = 0;
  dirty = false;
  conflicted = false;
  mediaIndex = new Map();
}

// ---- Decks / scope (device-local setting, like the phone) ----

export function defaultDeck() {
  const decks = [...store.decks.values()];
  return decks.find((deck) => deck.name === "Default") ?? decks[0];
}

export function selectedDeckId() {
  const value = getLocalSettings().activeDeckId;
  return typeof value === "string" && store.decks.has(value) ? value : null;
}

export function learningDeck() {
  return store.decks.get(selectedDeckId()) ?? defaultDeck();
}

export function selectDeck(deckId = null) {
  if (deckId !== null && !store.decks.has(deckId)) {
    throw new Error(`deck not found: ${deckId}`);
  }
  saveLocalSettings({ activeDeckId: deckId });
  return deckId;
}

export function getDeckLibrary() {
  const activeDeckId = selectedDeckId();
  const now = Date.now();
  const notesByDeck = new Map();
  const cardsByDeck = new Map();
  for (const note of store.notes.values()) {
    notesByDeck.set(note.deckId, (notesByDeck.get(note.deckId) ?? 0) + 1);
  }
  for (const card of store.cards.values()) {
    const summary = cardsByDeck.get(card.deckId) ?? { cards: 0, newCards: 0, dueCards: 0 };
    summary.cards += 1;
    if (card.state === "new") summary.newCards += 1;
    else if (new Date(card.dueAt).getTime() <= now) summary.dueCards += 1;
    cardsByDeck.set(card.deckId, summary);
  }
  const decks = [...store.decks.values()]
    .map((deck) => ({
      id: deck.id,
      name: deck.name,
      noteCount: notesByDeck.get(deck.id) ?? 0,
      cardCount: cardsByDeck.get(deck.id)?.cards ?? 0,
      newCount: cardsByDeck.get(deck.id)?.newCards ?? 0,
      dueCount: cardsByDeck.get(deck.id)?.dueCards ?? 0,
      selected: deck.id === activeDeckId,
    }))
    .sort((left, right) => {
      if (left.name === "Default") return -1;
      if (right.name === "Default") return 1;
      return left.name.localeCompare(right.name);
    });
  return {
    activeDeckId,
    allSelected: !activeDeckId,
    activeName: activeDeckId ? store.decks.get(activeDeckId).name : "全部牌组",
    totalCards: decks.reduce((sum, deck) => sum + deck.cardCount, 0),
    decks,
  };
}

function shortDeckLabel(name) {
  const parts = String(name).split("·").map((part) => part.trim()).filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join(" · ") : name;
}

// Selecting a deck scopes the whole day — learning and review — to that deck;
// "all" mixes every deck (the same rule as the phone after the V2 revert).
export function getDeckScope() {
  const library = getDeckLibrary();
  const chips = library.decks
    .filter((deck) => deck.cardCount > 0 || deck.selected)
    .map((deck) => ({
      id: deck.id,
      name: deck.name,
      short: shortDeckLabel(deck.name),
      dueCount: deck.dueCount,
      selected: deck.selected,
    }));
  return {
    activeDeckId: library.activeDeckId,
    allSelected: library.allSelected,
    allDue: library.decks.reduce((sum, deck) => sum + deck.dueCount, 0),
    chips,
  };
}

// ---- Capability invocation ----

// Reads, propose, discard: no confirmation. Audits (including blocked/failed
// ones) must survive, so a save is scheduled for success and failure alike.
export async function invoke(name, input = {}) {
  try {
    return invokeAgentCapability(core, name, input, { actor });
  } finally {
    scheduleSave();
  }
}

// Confirmable capabilities via the dialog confirmation surface. Returns null
// when the user cancels.
export async function invokeConfirmed(name, input = {}) {
  try {
    const { confirmationId } = core.requestConfirmation({ capability: name, input, actor });
    const token = await confirmWithDialog(core, actor, AgentCapabilities[name], input, confirmationId);
    if (!token) {
      return null;
    }
    return invokeAgentCapability(core, name, input, { actor, confirmationToken: token });
  } finally {
    dirty = true;
    await flush();
  }
}

// Gesture-confirmed flows: the rating click is the confirmation surface.
// Exactly two capabilities use this path: review.answer and practice.record.
export async function answerReview(cardId, rating, { replayCount } = {}) {
  try {
    const input = { cardId, rating };
    if (replayCount !== undefined) {
      input.replayCount = replayCount;
    }
    const { confirmationId } = core.requestConfirmation({ capability: Capability.ANSWER_REVIEW, input, actor });
    const token = confirmWithGesture(core, actor, confirmationId);
    return invokeAgentCapability(core, Capability.ANSWER_REVIEW, input, { actor, confirmationToken: token });
  } finally {
    dirty = true;
    await flush();
  }
}

export async function recordPractice(cardId, mode, selfRating, { playCount, durationMs } = {}) {
  try {
    const input = { cardId, mode, selfRating };
    if (playCount !== undefined) input.playCount = playCount;
    if (durationMs !== undefined) input.durationMs = durationMs;
    const { confirmationId } = core.requestConfirmation({ capability: Capability.RECORD_PRACTICE, input, actor });
    const token = confirmWithGesture(core, actor, confirmationId);
    return invokeAgentCapability(core, Capability.RECORD_PRACTICE, input, { actor, confirmationToken: token });
  } finally {
    dirty = true;
    await flush();
  }
}

// ---- Plan / practice reads ----

export async function getTodayPlan() {
  const deckId = selectedDeckId();
  const result = await invoke(Capability.GET_TODAY_PLAN, deckId ? { deckId } : {});
  return { ...result, deckName: deckId ? store.decks.get(deckId).name : "全部牌组" };
}

// aheadDays widens "due" to "due within N days" (review ahead / browse); order
// is left to the core unless given (new cards random, due cards in due order).
export function getDueReviews(queue, limit, { aheadDays, order } = {}) {
  const deckId = selectedDeckId();
  const input = { queue, limit };
  if (aheadDays) input.aheadDays = aheadDays;
  if (order) input.order = order;
  if (deckId) input.deckId = deckId;
  return invoke(Capability.GET_DUE_REVIEWS, input);
}

// 计划是保底，不是上限: what the learner can still do beyond today's plan in
// the current scope. Read-only statistics, no audit row (like getDeckLibrary).
export function getContinueOptions({ aheadDays = 3 } = {}) {
  const deckId = selectedDeckId();
  const now = Date.now();
  const horizon = now + aheadDays * 24 * 60 * 60 * 1000;
  let newRemaining = 0;
  let aheadCount = 0;
  let totalCards = 0;
  for (const card of store.cards.values()) {
    if (deckId && card.deckId !== deckId) continue;
    totalCards += 1;
    if (card.state === "new") {
      newRemaining += 1;
      continue;
    }
    const due = new Date(card.dueAt).getTime();
    if (due > now && due <= horizon) aheadCount += 1;
  }
  const newPerDay = currentPlan()?.newPerDay ?? 0;
  return { newRemaining, aheadDays, aheadCount, totalCards, newPerDay, moreCount: Math.min(newPerDay, newRemaining) };
}

export function updateNewPerDay(newPerDay) {
  return updatePlan({ planId: currentPlan().id, newPerDay });
}

export function renderCard(cardId) {
  return invoke(Capability.RENDER_CARD, { cardId });
}

export function getPracticeQueue(mode, limit) {
  const input = { mode };
  if (limit !== undefined) input.limit = limit;
  const deckId = selectedDeckId();
  if (deckId) input.deckId = deckId;
  return invoke(Capability.GET_PRACTICE_QUEUE, input);
}

export function getLearningStatus(sinceDays) {
  return invoke(Capability.ANALYZE_LEARNING_STATUS, sinceDays ? { sinceDays } : {});
}

export function updatePlan(input) {
  return invokeConfirmed(Capability.UPDATE_PLAN, input);
}

export function addNote({ front, back, tags }) {
  return invokeConfirmed(Capability.ADD_NOTE, { deckId: learningDeck().id, front, back, tags });
}

export function proposeDrafts(text) {
  return invoke(Capability.PROPOSE_MEMORY_ITEMS, { text });
}

export function commitDraft(draftId) {
  return invokeConfirmed(Capability.COMMIT_MEMORY_DRAFT, { draftId, deckId: learningDeck().id });
}

export function discardDraft(draftId) {
  return invoke(Capability.DISCARD_MEMORY_DRAFT, { draftId });
}

export function importNotes(deckId, notes) {
  return invokeConfirmed(Capability.IMPORT_NOTES, { deckId, notes });
}

export function importPackDecks(goalId, decks) {
  return invokeConfirmed(Capability.IMPORT_PACK, { goalId, decks });
}

export function deleteDeck(deckId) {
  const deck = store.decks.get(deckId);
  if (!deck) {
    throw new Error(`deck not found: ${deckId}`);
  }
  return invokeConfirmed(Capability.DELETE_DECK, { goalId: deck.goalId, deckId });
}

// ---- Media (account-level audio on the server; never enters the memory graph) ----

export async function refreshMedia() {
  const items = await api.listMedia();
  mediaIndex = new Map(items.map((item) => [item.filename, item.sizeBytes]));
  return listMedia();
}

export function listMedia() {
  return [...mediaIndex.keys()];
}

export function hasMedia(name) {
  return mediaIndex.has(name);
}

export function mediaUrl(name) {
  return api.mediaUrl(name);
}

export function isValidMediaName(name) {
  return MEDIA_NAME.test(name);
}

// Upload browser File objects one by one; invalid names are reported, not
// silently dropped. Existing files with the same name are overwritten (same
// as 导入音频 on the phone).
export async function importAudioFiles(files) {
  const result = { imported: 0, overwritten: 0, rejected: [] };
  for (const file of files) {
    if (!MEDIA_NAME.test(file.name)) {
      result.rejected.push(file.name);
      continue;
    }
    const existed = mediaIndex.has(file.name);
    await api.uploadMedia(file.name, new Uint8Array(await file.arrayBuffer()));
    if (existed) result.overwritten += 1;
    else result.imported += 1;
  }
  await refreshMedia();
  return result;
}

export function mediaReport() {
  const referenced = new Set();
  for (const note of store.notes.values()) {
    for (const value of Object.values(note.fields ?? {})) {
      for (const name of extractSoundRefs(value).sounds) {
        referenced.add(name);
      }
    }
  }
  const missing = [...referenced].filter((name) => !mediaIndex.has(name));
  return {
    fileCount: mediaIndex.size,
    usageBytes: [...mediaIndex.values()].reduce((sum, size) => sum + size, 0),
    referencedCount: referenced.size,
    missing,
  };
}

// ---- Card pack (zip) import: same validation and semantics as the phone ----
// The core scans the central directory first (limits, traversal names,
// encryption, forged sizes); only then are the three text entries read here in
// the browser. Audio is lifted out of the same zip by the server.
export async function openPack(file) {
  const buffer = new Uint8Array(await file.arrayBuffer());
  const entries = scanZipEntries(buffer);
  const plan = planPackImport(entries);
  const located = listZipEntries(buffer);
  const text = (entryName) => readZipEntryText(buffer, findZipEntry(located, entryName));
  const raw = await text(plan.notesEntry.entryName);
  const parsed = parseNotesFile(raw, { fileName: plan.notesEntry.baseName });
  const progress = plan.progressEntry ? parsePackProgress(await text(plan.progressEntry.entryName)) : null;
  const metadata = plan.metadataEntry ? parsePackMetadata(await text(plan.metadataEntry.entryName)) : null;
  const attached = attachPackProgress(parsed.notes, progress);
  return {
    fileName: file.name,
    buffer,
    plan,
    parsed,
    rows: attached.rows,
    metadata,
    progress: progress
      ? {
          cardCount: progress.cardCount,
          matchedNotes: attached.matchedNotes,
          matchedCards: attached.matchedCards,
          exportedAt: progress.exportedAt,
        }
      : null,
  };
}

// Groups for the preview and for memory.pack.import (one batch, one token).
export function packGroups(pack) {
  const rows = pack.rows ?? pack.parsed.notes;
  const fallbackName = learningDeck().name;
  const groups = new Map();
  for (const note of rows) {
    const name = note.deckName?.trim() || fallbackName;
    if (!groups.has(name)) groups.set(name, []);
    const { deckName: _deckName, ...row } = note;
    groups.get(name).push(row);
  }
  return {
    named: rows.some((note) => note.deckName),
    groups: attachDeckSourceIds([...groups].map(([name, notes]) => ({ name, notes })), pack.metadata),
  };
}

export async function commitPack(pack) {
  const { named, groups } = packGroups(pack);
  const noteResult = await importPackDecks(learningDeck().goalId, groups);
  if (!noteResult) {
    return null;
  }
  if (named && noteResult.decks.length === 1) {
    selectDeck(noteResult.decks[0].id);
  } else if (named) {
    selectDeck(null);
  }
  let audioResult = { imported: [], skipped: [] };
  if (pack.plan.audioEntries.length) {
    audioResult = await api.uploadPackMedia(pack.buffer);
    await refreshMedia();
  }
  return { noteResult, audioResult };
}

// ---- Pack export (zip = notes + progress + optional audio) ----

function exportScopeDecks() {
  const deckId = selectedDeckId();
  if (deckId) {
    return [store.decks.get(deckId)];
  }
  const goalId = learningDeck().goalId;
  return [...store.decks.values()].filter((deck) => deck.goalId === goalId);
}

export function estimatePackExport() {
  const decks = exportScopeDecks();
  const deckIds = new Set(decks.map((deck) => deck.id));
  const notes = [...store.notes.values()].filter((note) => deckIds.has(note.deckId));
  const noteIds = new Set(notes.map((note) => note.id));
  const loggedCardIds = new Set([
    ...store.reviewLogs.map((log) => log.cardId),
    ...store.practiceLogs.map((log) => log.cardId),
  ]);
  let progressCardCount = 0;
  for (const card of store.cards.values()) {
    if (!noteIds.has(card.noteId)) continue;
    if (card.state !== "new" || (card.reps ?? 0) > 0 || loggedCardIds.has(card.id)) {
      progressCardCount += 1;
    }
  }
  const audioNames = collectAudioRefs(notes.map((note) => ({ front: note.fields?.Front, back: note.fields?.Back })));
  const audio = audioNames.filter((name) => mediaIndex.has(name));
  const audioBytes = audio.reduce((sum, name) => sum + (mediaIndex.get(name) ?? 0), 0);
  const audioFits = audioBytes + 4 * 1024 * 1024 <= PACK_LIMITS.maxZipBytes;
  return {
    scopeName: selectedDeckId() ? store.decks.get(selectedDeckId()).name : "全部牌组",
    deckCount: decks.length,
    noteCount: notes.length,
    progressCardCount,
    audioCount: audio.length,
    missingAudioCount: audioNames.length - audio.length,
    audioBytes,
    audioFits,
  };
}

function stamp(now) {
  return now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

export async function exportPack({ includeAudio = false } = {}) {
  const deckId = selectedDeckId();
  const input = deckId ? { scope: "deck", deckId } : { scope: "goal", goalId: learningDeck().goalId };
  const payload = await invokeConfirmed(Capability.EXPORT_MEMORY, input);
  if (!payload) {
    return null;
  }
  const now = new Date();
  const files = buildPackFiles(payload, { now, title: deckId ? store.decks.get(deckId).name : undefined });
  if (!files.noteCount) {
    throw new Error("当前范围没有可导出的卡片");
  }
  const audio = files.audioFiles.filter((name) => mediaIndex.has(name));
  const entries = [
    { name: "notes.tsv", data: files.notesTsv },
    { name: "project.json", data: JSON.stringify(files.metadata, null, 2) },
    { name: "progress.json", data: JSON.stringify(files.progress) },
  ];
  let audioIncluded = 0;
  if (includeAudio) {
    for (const name of audio) {
      entries.push({ name: `media/${name}`, data: await api.fetchMedia(name) });
      audioIncluded += 1;
    }
  }
  const bytes = buildStoredZip(entries, { modifiedAt: now });
  if (bytes.length > PACK_LIMITS.maxZipBytes) {
    throw new Error(
      `卡包 ${(bytes.length / (1024 * 1024)).toFixed(0)}MB 超过导入上限 ${
        PACK_LIMITS.maxZipBytes / (1024 * 1024)
      }MB，请选择不含音频重新导出`,
    );
  }
  return {
    blob: new Blob([bytes], { type: "application/zip" }),
    fileName: `nk-pack-${stamp(now)}.zip`,
    bytes: bytes.length,
    noteCount: files.noteCount,
    progressCardCount: files.progressCardCount,
    deckCount: files.decks.length,
    audioIncluded,
    audioSkipped: audio.length - audioIncluded,
    missingAudio: files.audioFiles.length - audio.length,
  };
}

// ---- Whole-memory JSON export / import ----

export async function exportAll() {
  const payload = await invokeConfirmed(Capability.EXPORT_MEMORY, {});
  if (!payload) {
    return null;
  }
  return {
    payload,
    blob: new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: "application/json" }),
    fileName: `nk-memory-${stamp(new Date())}.json`,
  };
}

export function sanityCheckSnapshot(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: "不是合法的 JSON" };
  }
  if (!data || typeof data !== "object") {
    return { ok: false, reason: "内容不是对象" };
  }
  if (typeof data.version !== "number" || data.version > 5) {
    return { ok: false, reason: `不支持的版本: ${data.version}` };
  }
  if (!Array.isArray(data.notes) || !Array.isArray(data.cards)) {
    return { ok: false, reason: "缺少 notes/cards 数据" };
  }
  return { ok: true, data };
}

// Import replaces the whole snapshot (audit logs included) — a storage-level
// operation outside the capability registry, like swapping a hard drive. The
// server keeps the previous snapshot as snapshot.prev.json before overwriting;
// the browser build has no such backup (the UI says so).
export async function importSnapshot(raw) {
  const check = sanityCheckSnapshot(raw);
  if (!check.ok) {
    throw new Error(`导入校验失败：${check.reason}`);
  }
  await flush();
  const result = await api.saveMemory(check.data, version);
  version = result.version;
  return bootstrap(); // api already exists; reload from storage
}

// ---- Read-only helpers ----

export function listDrafts() {
  return core.listMemoryDrafts();
}

export function getAuditLogs(limit = 20) {
  return store.auditLogs.slice(-limit).reverse();
}

export function currentPlan() {
  return [...store.plans.values()].find((plan) => plan.goalId === learningDeck().goalId && plan.status === "active")
    ?? [...store.plans.values()][0];
}
