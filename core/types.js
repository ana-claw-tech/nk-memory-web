export const Rating = Object.freeze({
  AGAIN: "again",
  HARD: "hard",
  GOOD: "good",
  EASY: "easy",
});

export const CardState = Object.freeze({
  NEW: "new",
  LEARNING: "learning",
  REVIEW: "review",
});

export const DefaultBasicNotetype = Object.freeze({
  id: "nt_basic",
  name: "Basic",
  fields: ["Front", "Back"],
  templates: [
    {
      name: "Card 1",
      qfmt: "{{Front}}",
      afmt: "{{Front}}<hr>{{Back}}",
    },
  ],
});
