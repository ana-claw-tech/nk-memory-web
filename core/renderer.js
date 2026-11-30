import { extractSoundRefs } from "./media.js";

function valueIsPresent(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function renderConditionals(template, fields) {
  return template
    .replace(/\{\{#([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_all, field, body) =>
      valueIsPresent(fields[field]) ? body : "",
    )
    .replace(/\{\{\^([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_all, field, body) =>
      valueIsPresent(fields[field]) ? "" : body,
    );
}

function stripHtml(value) {
  return value.replace(/<[^>]*>/g, "");
}

function renderHint(field, value) {
  if (!value.trim()) {
    return "";
  }
  const id = `hint-${field.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`;
  return `<details id="${id}" class="hint"><summary>${field}</summary>${value}</details>`;
}

function renderCloze(value, ordinal = 1) {
  const pattern = new RegExp(String.raw`\{\{c${ordinal}::(.*?)(?:::(.*?))?\}\}`, "g");
  return value.replace(pattern, (_all, hidden, hint) => {
    const label = hint || "...";
    return `<span class="cloze" data-cloze="${hidden}">[${label}]</span>`;
  });
}

function applyFilters(rawKey, fields) {
  const parts = rawKey.split(":").map((part) => part.trim());
  const field = parts.pop();
  let value = fields[field] ?? "";

  for (const filter of parts.reverse()) {
    if (filter === "text") {
      value = stripHtml(value);
    } else if (filter === "hint") {
      value = renderHint(field, value);
    } else if (filter === "cloze") {
      value = renderCloze(value);
    }
  }

  return value;
}

export function renderTemplate(template, fields, frontSide = "") {
  const withConditionals = renderConditionals(template, fields);
  return withConditionals.replace(/\{\{([^}]+)\}\}/g, (_all, rawKey) => {
    const key = rawKey.trim();
    if (key === "FrontSide") {
      return frontSide;
    }
    return applyFilters(key, fields);
  });
}

export function renderCard({ note, card, notetype }) {
  const template = notetype.templates[card.templateIndex];
  if (!template) {
    throw new Error(`missing template ${card.templateIndex}`);
  }

  const questionRaw = renderTemplate(template.qfmt, note.fields);
  const answerRaw = renderTemplate(template.afmt, note.fields, questionRaw);
  // [sound:...] tags are stripped from display HTML and surfaced separately;
  // the page renders native play controls (rich-text cannot bind events).
  const question = extractSoundRefs(questionRaw);
  const answer = extractSoundRefs(answerRaw);

  return {
    cardId: card.id,
    question: question.text,
    answer: answer.text,
    questionAudio: question.sounds,
    answerAudio: answer.sounds,
  };
}
