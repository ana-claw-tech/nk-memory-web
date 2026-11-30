// Quiz-shaped cards (learner feedback 2026-11-04: "只让我看答案，没有参与"):
// classify a card's question face so the client can ask for a commitment
// BEFORE revealing the answer, and auto-check it where the answer text makes
// that safe. Pure functions over plain text (HTML already stripped), shared by
// the mini program and the web client through the core mirror.
//
//   judge    "…对吗？/ 哪里不对 / 错在哪" → the learner taps 对 / 不对
//   fill     "(a) … ___ … (b) … ___" or a single ___ → the learner types each blank
//   explain  "A vs B 区别 / 为什么 / 什么时候用…" → the learner writes one line first
//   none     statement-style fronts (plain recall cards)

const JUDGE = /对吗|对不对|对么|哪里不对|错在哪|有没有错|有错吗|正确吗|可以吗|行吗|能这么说吗/;
const OPTION = /\(([a-f])\)/gi;
const BLANK = /_{3,}/g;
const EXPLAIN = /区别|差在哪|有何不同|有什么不同|\bvs\.?\b|为什么|怎么|什么时候|哪个|哪种|如何|什么意思|[?？]/i;

// Answer backs that start with a verdict let a judge card be auto-checked.
const VERDICT_FALSE = /^\s*(?:❌|✗|✘|×|不对|不行|错|错了|不可以|不能|不地道|不自然)/;
const VERDICT_TRUE = /^\s*(?:✓|✔|√|对|对的|没问题|正确|可以|行|能|地道|自然)(?![a-z])/;

export function normalizeAnswer(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// "(a)  up until  — explanation" → "up until". Only the first em-dash/colon
// delimited chunk counts; anything longer than a short phrase is not an answer.
function optionAnswersFromBack(answer) {
  const found = new Map();
  // The English word/phrase right after "(a)", ending at phonetics, CJK text,
  // a dash/colon, a parenthesis or the line end.
  const pattern = /\(([a-f])\)\s*([A-Za-z][A-Za-z'’\- ]{0,39}?)\s*(?=$|\n|[—–:：/（()]|[^\x00-\x7F])/gi;
  for (const match of answer.matchAll(pattern)) {
    const text = match[2].trim();
    if (text && !found.has(match[1].toLowerCase())) {
      found.set(match[1].toLowerCase(), text);
    }
  }
  return found;
}

// Answer faces are rendered as {{FrontSide}} + separator + back, so the plain
// answer text starts with the question; only the part after it is the answer.
export function answerOnly(question, answer) {
  const q = String(question ?? "").trim();
  let a = String(answer ?? "").trim();
  if (q && a.startsWith(q)) {
    a = a.slice(q.length);
  } else if (q) {
    const squash = (text) => text.replace(/\s+/g, " ");
    const sq = squash(q);
    const sa = squash(a);
    if (sa.startsWith(sq)) a = sa.slice(sq.length);
  }
  return a.replace(/^[\s\-—–_·.。]+/, "").trim();
}

export function classifyQuiz(question, answer = "") {
  const q = String(question ?? "").trim();
  const a = answerOnly(q, answer);
  if (!q) return { type: "none", blanks: [], expected: null };

  const options = [...new Set([...q.matchAll(OPTION)].map((m) => m[1].toLowerCase()))];
  const blankCount = (q.match(BLANK) ?? []).length;
  if (options.length >= 2 || blankCount >= 1) {
    const answers = optionAnswersFromBack(a);
    const labels = options.length >= 2 ? options : Array.from({ length: Math.max(blankCount, 1) }, (_u, i) => String(i + 1));
    return {
      type: "fill",
      blanks: labels.map((label) => ({ label, answer: answers.get(label) ?? null })),
      expected: null,
    };
  }
  if (JUDGE.test(q)) {
    const expected = VERDICT_FALSE.test(a) ? false : VERDICT_TRUE.test(a) ? true : null;
    return { type: "judge", blanks: [], expected };
  }
  if (EXPLAIN.test(q)) {
    return { type: "explain", blanks: [], expected: null };
  }
  return { type: "none", blanks: [], expected: null };
}

// Per-blank verdict: true / false when the back names the answer, null when it
// cannot be checked (the client then shows both for self-judgement).
export function checkFill(blanks, inputs) {
  return blanks.map((blank, index) => {
    const given = normalizeAnswer(inputs?.[index]);
    if (!blank.answer || !given) return null;
    const want = normalizeAnswer(blank.answer);
    return given === want || (want.length >= 4 && (given.includes(want) || want.includes(given)) && Math.abs(given.length - want.length) <= 3);
  });
}

export function checkJudge(expected, given) {
  if (expected === null || expected === undefined || given === null || given === undefined) return null;
  return Boolean(expected) === Boolean(given);
}

// Suggested rating from the auto-check (null = no suggestion).
export function suggestRating(results) {
  const known = results.filter((item) => item !== null && item !== undefined);
  if (!known.length) return null;
  return known.every(Boolean) ? "good" : "again";
}
