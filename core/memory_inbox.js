import { nextId } from "./id.js";

function cleanLine(line) {
  return line.trim().replace(/\s+/g, " ");
}

function isQuestionLine(line) {
  return /^(q|question)\s*[:：]/i.test(line);
}

function isAnswerLine(line) {
  return /^(a|answer)\s*[:：]/i.test(line);
}

function stripLabel(line) {
  return line.replace(/^(q|question|a|answer)\s*[:：]\s*/i, "").trim();
}

function splitParagraphs(text) {
  return text
    .split(/\n{2,}|[。！？!?]\s*/)
    .map(cleanLine)
    .filter(Boolean);
}

function draftFromPair(sourceText, question, answer, tags = []) {
  return {
    id: nextId("draft"),
    sourceType: "text",
    sourceExcerpt: sourceText.slice(0, 240),
    question,
    answer,
    tags,
    confidence: 0.9,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
}

function explicitQuestionAnswerDrafts(text, tags = []) {
  const inline = text.match(/(?:^|\s)(?:q|question)\s*[:：]\s*(.+?)\s+(?:a|answer)\s*[:：]\s*(.+)$/i);
  if (inline) {
    return [draftFromPair(text, inline[1].trim(), inline[2].trim(), tags)];
  }

  const lines = text.split(/\r?\n/).map(cleanLine).filter(Boolean);
  const drafts = [];
  let pendingQuestion = null;

  for (const line of lines) {
    if (isQuestionLine(line)) {
      pendingQuestion = stripLabel(line);
    } else if (isAnswerLine(line) && pendingQuestion) {
      drafts.push(draftFromPair(text, pendingQuestion, stripLabel(line), tags));
      pendingQuestion = null;
    }
  }

  return drafts;
}

function paragraphDrafts(text, tags = []) {
  return splitParagraphs(text)
    .filter((paragraph) => paragraph.length >= 12)
    .slice(0, 5)
    .map((paragraph) => ({
      id: nextId("draft"),
      sourceType: "text",
      sourceExcerpt: paragraph.slice(0, 240),
      question: "请回忆这条信息的核心含义。",
      answer: paragraph,
      tags,
      confidence: 0.55,
      status: "pending",
      createdAt: new Date().toISOString(),
    }));
}

export function proposeMemoryDrafts({ text, tags = [] }) {
  const sourceText = text.trim();
  if (!sourceText) {
    return [];
  }

  const explicit = explicitQuestionAnswerDrafts(sourceText, tags);
  if (explicit.length) {
    return explicit;
  }

  return paragraphDrafts(sourceText, tags);
}
