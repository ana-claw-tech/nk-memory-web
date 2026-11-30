// Card-pack learning progress (progress.json). A pack exported from the Mini
// Program can carry per-card scheduling plus compact review/practice logs,
// keyed by the note's stable sourceId, so the same pack re-imported on a
// fresh device restores where the learner left off. Importers that predate
// this file ignore it (planPackImport used to drop unknown names), so the
// pack stays backward compatible. Zero dependencies.
import { collectAudioRefs } from "./media.js";
import { PRACTICE_DURATION_CAP_MS } from "./plan.js";
import { CardState, Rating } from "./types.js";

export const PACK_PROGRESS_FORMAT = "nk-pack-progress";
export const PACK_PROGRESS_VERSION = 1;
// Bounds keep a hostile or runaway progress.json from bloating the snapshot:
// 2,000 notes x a few cards is the pack ceiling already enforced upstream.
export const PACK_PROGRESS_LIMITS = Object.freeze({
  maxCards: 4000,
  maxCardsPerNote: 8,
  maxLogsPerCard: 200,
  maxIntervalDays: 36500,
  minEase: 1.3,
  maxEase: 10,
});

const PRACTICE_MODES = ["shadow", "drill"];
const PRACTICE_RATINGS = ["good", "hard"];
const NK_SOURCE_PREFIX = "nk:v1:";

function cell(value) {
  return String(value ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .trim();
}

function isIsoDate(value) {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(new Date(value).getTime());
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function isTemplateIndex(value) {
  return value === undefined || (Number.isInteger(value) && value >= 0 && value < 64);
}

// Notes that never had a source id (manual adds, older Studio packs) get a
// deterministic one derived from their note id. It is written into the pack
// only; the local note adopts it on the next re-import through the normal
// legacy content match, so no extra write happens at export time.
export function exportSourceId(note) {
  const own = typeof note?.sourceId === "string" ? note.sourceId.trim() : "";
  return own || `${NK_SOURCE_PREFIX}${note.id}`;
}

export function exportDeckSourceId(deck) {
  const own = typeof deck?.sourceId === "string" ? deck.sourceId.trim() : "";
  return own || `${NK_SOURCE_PREFIX}${deck.id}`;
}

function compactReviewLog(log) {
  const entry = { rating: log.rating, answeredAt: log.answeredAt };
  if (Number.isFinite(log.millisecondsTaken) && log.millisecondsTaken >= 0) {
    entry.millisecondsTaken = Math.round(log.millisecondsTaken);
  }
  const fromState = log.beforeState?.state;
  if (fromState && Object.values(CardState).includes(fromState)) {
    entry.fromState = fromState;
  }
  return entry;
}

function compactPracticeLog(log) {
  const entry = { mode: log.mode, selfRating: log.selfRating, createdAt: log.createdAt };
  if (isCount(log.playCount)) entry.playCount = log.playCount;
  if (Number.isFinite(log.durationMs) && log.durationMs >= 0) entry.durationMs = Math.round(log.durationMs);
  return entry;
}

function studied(card) {
  return card.state !== CardState.NEW || (card.reps ?? 0) > 0;
}

// Builds the three text artefacts of a progress-carrying pack from a
// memory.export payload (scope goal/deck/all): the v2 notes.tsv, the
// progress.json object, and the distinct audio names the notes reference.
// Pure: reads the payload only, never the live store.
export function buildPackFiles(payload, { now = new Date(), title } = {}) {
  const decks = new Map((payload?.decks ?? []).map((deck) => [deck.id, deck]));
  const notes = (payload?.notes ?? []).filter((note) => decks.has(note.deckId));
  const noteIds = new Set(notes.map((note) => note.id));
  const cards = (payload?.cards ?? []).filter((card) => noteIds.has(card.noteId));
  const notesById = new Map(notes.map((note) => [note.id, note]));

  const rows = [];
  const tsvRows = [];
  const deckCounts = new Map();
  const deckSourceIds = new Map();
  for (const note of notes) {
    const front = cell(note.fields?.Front);
    const back = cell(note.fields?.Back);
    if (!front || !back) {
      continue;
    }
    const deck = decks.get(note.deckId);
    const deckName = cell(deck.name) || "Default";
    const tags = (Array.isArray(note.tags) ? note.tags : []).map(cell).filter(Boolean);
    const sourceId = exportSourceId(note);
    rows.push({ front, back, tags, sourceId, deckName });
    tsvRows.push([front, back, tags.join(" "), sourceId, deckName].join("\t"));
    deckCounts.set(deckName, (deckCounts.get(deckName) ?? 0) + 1);
    // Decks travel with a stable id too, so renaming one here renames it on
    // the other phone instead of leaving an empty twin behind.
    if (!deckSourceIds.has(deckName)) {
      deckSourceIds.set(deckName, exportDeckSourceId(deck));
    }
  }

  const reviewByCard = new Map();
  for (const log of payload?.reviewLogs ?? []) {
    if (!reviewByCard.has(log.cardId)) reviewByCard.set(log.cardId, []);
    reviewByCard.get(log.cardId).push(log);
  }
  const practiceByCard = new Map();
  for (const log of payload?.practiceLogs ?? []) {
    if (!practiceByCard.has(log.cardId)) practiceByCard.set(log.cardId, []);
    practiceByCard.get(log.cardId).push(log);
  }

  const progressCards = [];
  for (const card of cards) {
    // Practice-only cards (shadowed but never scheduled) still carry history
    // the weak-card scoring and streak depend on, so they travel too.
    if (!studied(card) && !reviewByCard.has(card.id) && !practiceByCard.has(card.id)) {
      continue;
    }
    const note = notesById.get(card.noteId);
    const entry = {
      sourceId: exportSourceId(note),
      templateIndex: card.templateIndex ?? 0,
      state: card.state,
      dueAt: card.dueAt,
      intervalDays: card.intervalDays ?? 0,
      ease: card.ease ?? 2.5,
      reps: card.reps ?? 0,
      lapses: card.lapses ?? 0,
    };
    if (card.learningStep !== undefined && card.learningStep !== null) {
      entry.learningStep = card.learningStep;
    }
    const reviews = (reviewByCard.get(card.id) ?? [])
      .slice()
      .sort((a, b) => new Date(a.answeredAt) - new Date(b.answeredAt))
      .slice(-PACK_PROGRESS_LIMITS.maxLogsPerCard)
      .map(compactReviewLog);
    if (reviews.length) entry.reviewLogs = reviews;
    const practices = (practiceByCard.get(card.id) ?? [])
      .slice()
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .slice(-PACK_PROGRESS_LIMITS.maxLogsPerCard)
      .map(compactPracticeLog);
    if (practices.length) entry.practiceLogs = practices;
    progressCards.push(entry);
  }

  const deckList = [...deckCounts].map(([name, noteCount]) => ({
    name,
    noteCount,
    sourceId: deckSourceIds.get(name),
  }));
  const packTitle = cell(title) || (deckList.length === 1 ? deckList[0].name : "NK Memory");
  const progress = {
    format: PACK_PROGRESS_FORMAT,
    version: PACK_PROGRESS_VERSION,
    exportedAt: now.toISOString(),
    cards: progressCards,
  };
  const metadata = {
    format: "nk-card-pack",
    version: 2,
    title: packTitle,
    cardCount: rows.length,
    decks: deckList.map((deck) => ({ name: deck.name, sourceId: deck.sourceId })),
    progress: { file: "progress.json", cardCount: progressCards.length },
  };
  return {
    notesTsv: "#separator:tab\n#nk-pack-version:2\n#nk-deck-column:5\n" + tsvRows.join("\n") + "\n",
    rows,
    progress,
    metadata,
    audioFiles: collectAudioRefs(rows),
    noteCount: rows.length,
    progressCardCount: progressCards.length,
    decks: deckList,
  };
}

// Returns an error string or null. Shared by the pack parser and the import
// capability so an agent calling memory.pack.import directly is held to the
// same rules as a file picked from chat.
export function validateProgressCard(entry, label = "progress card") {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return `${label}: must be an object`;
  }
  if (!isTemplateIndex(entry.templateIndex)) {
    return `${label}: templateIndex must be a small non-negative integer`;
  }
  if (!Object.values(CardState).includes(entry.state)) {
    return `${label}: state must be one of ${Object.values(CardState).join(", ")}`;
  }
  if (!isIsoDate(entry.dueAt)) {
    return `${label}: dueAt must be an ISO date string`;
  }
  if (!isCount(entry.intervalDays) || entry.intervalDays > PACK_PROGRESS_LIMITS.maxIntervalDays) {
    return `${label}: intervalDays must be an integer between 0 and ${PACK_PROGRESS_LIMITS.maxIntervalDays}`;
  }
  if (
    typeof entry.ease !== "number" ||
    !Number.isFinite(entry.ease) ||
    entry.ease < PACK_PROGRESS_LIMITS.minEase ||
    entry.ease > PACK_PROGRESS_LIMITS.maxEase
  ) {
    return `${label}: ease must be a number between ${PACK_PROGRESS_LIMITS.minEase} and ${PACK_PROGRESS_LIMITS.maxEase}`;
  }
  if (!isCount(entry.reps) || !isCount(entry.lapses)) {
    return `${label}: reps and lapses must be non-negative integers`;
  }
  if (entry.learningStep !== undefined && entry.learningStep !== null && !isCount(entry.learningStep)) {
    return `${label}: learningStep must be null or a non-negative integer`;
  }
  if (entry.reviewLogs !== undefined) {
    if (!Array.isArray(entry.reviewLogs) || entry.reviewLogs.length > PACK_PROGRESS_LIMITS.maxLogsPerCard) {
      return `${label}: reviewLogs must be an array of at most ${PACK_PROGRESS_LIMITS.maxLogsPerCard} items`;
    }
    for (const [index, log] of entry.reviewLogs.entries()) {
      if (typeof log !== "object" || log === null) return `${label}: reviewLogs[${index}] must be an object`;
      if (!Object.values(Rating).includes(log.rating)) return `${label}: reviewLogs[${index}].rating is invalid`;
      if (!isIsoDate(log.answeredAt)) return `${label}: reviewLogs[${index}].answeredAt must be an ISO date`;
      if (
        log.millisecondsTaken !== undefined &&
        !(Number.isFinite(log.millisecondsTaken) && log.millisecondsTaken >= 0)
      ) {
        return `${label}: reviewLogs[${index}].millisecondsTaken must be a non-negative number`;
      }
      if (log.fromState !== undefined && !Object.values(CardState).includes(log.fromState)) {
        return `${label}: reviewLogs[${index}].fromState is invalid`;
      }
    }
  }
  if (entry.practiceLogs !== undefined) {
    if (!Array.isArray(entry.practiceLogs) || entry.practiceLogs.length > PACK_PROGRESS_LIMITS.maxLogsPerCard) {
      return `${label}: practiceLogs must be an array of at most ${PACK_PROGRESS_LIMITS.maxLogsPerCard} items`;
    }
    for (const [index, log] of entry.practiceLogs.entries()) {
      if (typeof log !== "object" || log === null) return `${label}: practiceLogs[${index}] must be an object`;
      if (!PRACTICE_MODES.includes(log.mode)) return `${label}: practiceLogs[${index}].mode is invalid`;
      if (!PRACTICE_RATINGS.includes(log.selfRating)) return `${label}: practiceLogs[${index}].selfRating is invalid`;
      if (!isIsoDate(log.createdAt)) return `${label}: practiceLogs[${index}].createdAt must be an ISO date`;
      if (log.playCount !== undefined && !isCount(log.playCount)) {
        return `${label}: practiceLogs[${index}].playCount must be a non-negative integer`;
      }
      if (log.durationMs !== undefined && !(Number.isFinite(log.durationMs) && log.durationMs >= 0)) {
        return `${label}: practiceLogs[${index}].durationMs must be a non-negative number`;
      }
    }
  }
  return null;
}

// Validates a whole `progress` block as it rides on an import row:
// { cards: [progress card, ...] }. Returns an error string or null.
export function validateRowProgress(progress, label = "progress") {
  if (typeof progress !== "object" || progress === null || Array.isArray(progress)) {
    return `${label}: must be an object`;
  }
  if (!Array.isArray(progress.cards) || !progress.cards.length) {
    return `${label}: cards must be a non-empty array`;
  }
  if (progress.cards.length > PACK_PROGRESS_LIMITS.maxCardsPerNote) {
    return `${label}: at most ${PACK_PROGRESS_LIMITS.maxCardsPerNote} cards per note`;
  }
  const seen = new Set();
  for (const [index, card] of progress.cards.entries()) {
    const error = validateProgressCard(card, `${label}.cards[${index}]`);
    if (error) return error;
    const templateIndex = card.templateIndex ?? 0;
    if (seen.has(templateIndex)) return `${label}: duplicate templateIndex ${templateIndex}`;
    seen.add(templateIndex);
  }
  return null;
}

// Parses progress.json text. Throws with a clear message on anything that is
// not a well-formed progress file; the caller decides whether that aborts the
// pack (it does — a corrupt progress file must not silently import as "no
// progress").
export function parsePackProgress(raw) {
  let data;
  try {
    data = JSON.parse(String(raw ?? ""));
  } catch (error) {
    throw new Error("progress.json is not valid JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("progress.json must contain an object");
  }
  if (data.format !== PACK_PROGRESS_FORMAT) {
    throw new Error(`progress.json has an unknown format (${String(data.format)})`);
  }
  if (!Number.isInteger(data.version) || data.version < 1 || data.version > PACK_PROGRESS_VERSION) {
    throw new Error(`progress.json version ${String(data.version)} is not supported`);
  }
  if (!Array.isArray(data.cards)) {
    throw new Error("progress.json is missing the cards array");
  }
  if (data.cards.length > PACK_PROGRESS_LIMITS.maxCards) {
    throw new Error(`progress.json lists too many cards (${data.cards.length} > ${PACK_PROGRESS_LIMITS.maxCards})`);
  }
  const bySource = new Map();
  for (const [index, entry] of data.cards.entries()) {
    const error = validateProgressCard(entry, `progress.json cards[${index}]`);
    if (error) {
      throw new Error(error);
    }
    const sourceId = typeof entry.sourceId === "string" ? entry.sourceId.trim() : "";
    if (!sourceId || sourceId.length > 256) {
      throw new Error(`progress.json cards[${index}]: sourceId must be a non-empty string`);
    }
    const templateIndex = entry.templateIndex ?? 0;
    if (!bySource.has(sourceId)) bySource.set(sourceId, []);
    const list = bySource.get(sourceId);
    if (list.some((item) => (item.templateIndex ?? 0) === templateIndex)) {
      throw new Error(`progress.json cards[${index}]: duplicate card for source ${sourceId}`);
    }
    if (list.length >= PACK_PROGRESS_LIMITS.maxCardsPerNote) {
      throw new Error(`progress.json cards[${index}]: too many cards for source ${sourceId}`);
    }
    const { sourceId: _sourceId, ...card } = entry;
    list.push({ ...card, templateIndex });
  }
  return {
    version: data.version,
    exportedAt: isIsoDate(data.exportedAt) ? data.exportedAt : null,
    cardCount: data.cards.length,
    bySource,
  };
}

// Attaches parsed progress to parsed notes rows by sourceId. Rows without a
// source id cannot carry progress. Returns new row objects (the input rows
// stay untouched) plus match counts for the import preview.
export function attachPackProgress(rows, progress) {
  if (!progress) {
    return { rows, matchedNotes: 0, matchedCards: 0, unmatchedSources: 0 };
  }
  const used = new Set();
  let matchedNotes = 0;
  let matchedCards = 0;
  const out = rows.map((row) => {
    const sourceId = typeof row.sourceId === "string" ? row.sourceId.trim() : "";
    const cards = sourceId ? progress.bySource.get(sourceId) : undefined;
    if (!cards || used.has(sourceId)) {
      return row;
    }
    used.add(sourceId);
    matchedNotes += 1;
    matchedCards += cards.length;
    return { ...row, progress: { cards: cards.map((card) => ({ ...card })) } };
  });
  return { rows: out, matchedNotes, matchedCards, unmatchedSources: progress.bySource.size - used.size };
}

// Turns one compact progress entry into store-shaped review/practice logs
// for a concrete local card. Ids are minted by the caller's store helpers.
export function expandProgressLogs(entry, cardId, { nextId }) {
  const reviewLogs = (entry.reviewLogs ?? []).map((log) => ({
    id: nextId("rev"),
    cardId,
    rating: log.rating,
    answeredAt: log.answeredAt,
    millisecondsTaken: Number.isFinite(log.millisecondsTaken) ? log.millisecondsTaken : 0,
    ...(log.fromState ? { beforeState: { state: log.fromState } } : {}),
    imported: true,
  }));
  const practiceLogs = (entry.practiceLogs ?? []).map((log) => ({
    id: nextId("prac"),
    cardId,
    mode: log.mode,
    selfRating: log.selfRating,
    playCount: isCount(log.playCount) ? log.playCount : 0,
    durationMs: Math.min(Number.isFinite(log.durationMs) ? log.durationMs : 0, PRACTICE_DURATION_CAP_MS),
    createdAt: log.createdAt,
    imported: true,
  }));
  return { reviewLogs, practiceLogs };
}
