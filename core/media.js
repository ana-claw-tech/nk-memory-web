// Anki-style [sound:file.mp3] handling. The tag stays inside note field text
// (matching Anki's TSV export format); the renderer strips it from display
// HTML and surfaces the file names separately, so the note/card model needs
// no audio-specific fields.

const SOUND_PATTERN = /\[sound:([^\]]+)\]/g;

export function extractSoundRefs(html) {
  const sounds = [];
  const text = String(html ?? "")
    .replace(SOUND_PATTERN, (_all, name) => {
      const trimmed = name.trim();
      if (trimmed) {
        sounds.push(trimmed);
      }
      return "";
    })
    .trim();
  return { text, sounds };
}

// Distinct audio file names referenced by a batch of {front, back} rows.
export function collectAudioRefs(rows) {
  const names = new Set();
  for (const row of rows) {
    for (const value of [row.front, row.back]) {
      for (const match of String(value ?? "").matchAll(SOUND_PATTERN)) {
        const name = match[1].trim();
        if (name) {
          names.add(name);
        }
      }
    }
  }
  return [...names];
}

export function countAudioRefs(rows) {
  let count = 0;
  for (const row of rows) {
    for (const value of [row.front, row.back]) {
      count += [...String(value ?? "").matchAll(SOUND_PATTERN)].length;
    }
  }
  return count;
}

// Whether any note field references audio (used to decide if the shadow task
// appears in the daily plan).
export function noteHasAudio(note) {
  return Object.values(note.fields ?? {}).some(
    (value) => typeof value === "string" && value.includes("[sound:"),
  );
}
