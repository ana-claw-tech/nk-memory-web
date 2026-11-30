// Anki TSV/CSV parsing. Deliberately minimal (documented limits):
// - separator by extension (.csv -> comma, otherwise tab), overridable by an
//   Anki "#separator:" header line;
// - fixed column mapping: 1 Front, 2 Back, 3 optional space-separated tags,
//   4 optional stable source id (used by generated NK/Anki packs);
// - v2 NK packs opt into a 5th deck-name column with #nk-deck-column:5;
// - quoted fields containing the separator are NOT supported — prefer TSV
//   (Anki's default export format);
// - no .apkg parsing.
import { collectAudioRefs, countAudioRefs } from "./media.js";

export const IMPORT_MAX_ROWS = 2000;

function resolveSeparator(headerValue) {
  const value = headerValue.trim().toLowerCase();
  if (value === "tab" || value === "\\t") return "\t";
  if (value === "comma") return ",";
  if (value === "semicolon") return ";";
  return null;
}

export function parseNotesFile(raw, { fileName = "" } = {}) {
  let separator = fileName.toLowerCase().endsWith(".csv") ? "," : "\t";
  let deckColumn = null;
  const notes = [];
  let skipped = 0;

  for (const [lineIndex, line] of String(raw ?? "").split(/\r?\n/).entries()) {
    if (!line.trim()) {
      continue; // blank lines are structure, not data
    }
    if (line.startsWith("#")) {
      const match = line.match(/^#separator:(.+)$/i);
      if (match) {
        separator = resolveSeparator(match[1]) ?? separator;
      }
      const deckMatch = line.match(/^#nk-deck-column:(\d+)$/i);
      if (deckMatch) {
        const value = Number(deckMatch[1]);
        if (Number.isInteger(value) && value > 0 && value <= 20) {
          deckColumn = value - 1;
        }
      }
      continue; // Anki export headers (#separator, #html, #tags column, ...)
    }
    const columns = line.split(separator);
    const front = columns[0]?.trim();
    const back = columns[1]?.trim();
    if (!front || !back) {
      skipped += 1;
      continue;
    }
    const tags = columns[2] ? columns[2].trim().split(/\s+/).filter(Boolean) : [];
    const sourceId = columns[3]?.trim();
    const deckName = deckColumn === null ? "" : columns[deckColumn]?.trim();
    if (deckColumn !== null && !deckName) {
      throw new Error(`deck name is required at row ${lineIndex + 1}`);
    }
    notes.push({
      front,
      back,
      tags,
      ...(sourceId ? { sourceId } : {}),
      ...(deckName ? { deckName } : {}),
    });
    if (notes.length > IMPORT_MAX_ROWS) {
      throw new Error(`import exceeds ${IMPORT_MAX_ROWS} rows`);
    }
  }

  return {
    notes,
    skipped,
    separator,
    deckNames: [...new Set(notes.map((note) => note.deckName).filter(Boolean))],
    audioFiles: collectAudioRefs(notes),
    audioRefCount: countAudioRefs(notes),
  };
}
