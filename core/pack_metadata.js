// project.json inside a card pack. It has always been optional and never
// blocked an import, so parsing stays lenient: anything malformed simply
// yields no deck identities and the importer falls back to matching decks
// by name. What we do read is the per-deck stable sourceId (Anki deck id,
// Studio project, another phone's deck) that lets a renamed deck update the
// existing local deck instead of spawning a new one.

const MAX_SOURCE_ID = 256;

function cleanId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_SOURCE_ID || /[\u0000-\u001f\u007f]/.test(text)) {
    return "";
  }
  return text;
}

// Returns { ok, reason?, title, version, deckSourceIds: Map<lowercased deck name, sourceId> }.
export function parsePackMetadata(raw) {
  const empty = { ok: false, title: "", version: null, deckSourceIds: new Map() };
  let data;
  try {
    data = JSON.parse(String(raw ?? ""));
  } catch (error) {
    return { ...empty, reason: "project.json is not valid JSON" };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ...empty, reason: "project.json must contain an object" };
  }
  const deckSourceIds = new Map();
  for (const deck of Array.isArray(data.decks) ? data.decks : []) {
    const name = typeof deck?.name === "string" ? deck.name.trim() : "";
    const sourceId = cleanId(deck?.sourceId);
    if (!name || !sourceId) {
      continue;
    }
    const key = name.toLowerCase();
    // Two decks claiming the same name is ambiguous; trust neither.
    if (deckSourceIds.has(key)) {
      deckSourceIds.set(key, "");
      continue;
    }
    deckSourceIds.set(key, sourceId);
  }
  for (const [key, value] of [...deckSourceIds]) {
    if (!value) deckSourceIds.delete(key);
  }
  return {
    ok: true,
    title: typeof data.title === "string" ? data.title.trim() : "",
    version: Number.isInteger(data.version) ? data.version : null,
    deckSourceIds,
  };
}

// Attaches deck sourceIds from metadata to import groups [{ name, notes }].
export function attachDeckSourceIds(groups, metadata) {
  if (!metadata?.deckSourceIds?.size) {
    return groups;
  }
  return groups.map((group) => {
    const sourceId = metadata.deckSourceIds.get(String(group.name ?? "").trim().toLowerCase());
    return sourceId ? { ...group, sourceId } : group;
  });
}
