// The question types of a file's MCQs (Create MCQ in the PPT, PDF, Word and video
// viewers) and of its polls (Create Poll): the nine of an MCQ exercise. What each is
// stored with, and when an answer to it is right. A student's browser marks by the
// same rules as they answer (client quiz/mcqTypes.ts): what changes here changes there.

const TYPES = ["multiple_choice", "multiple_select", "true_false", "dropdown", "short_answer", "essay", "matching", "ordering", "numeric"];
const CHOICE = new Set(["multiple_choice", "multiple_select", "true_false", "dropdown"]);

const str = (v) => (v == null ? "" : String(v));
const list = (v) => (Array.isArray(v) ? v : []);
const same = (a, b) => str(a).trim() === str(b).trim();
const number = (v) => (str(v).trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** An MCQ's type; one saved before there were types is multiple choice. */
const typeOf = (mcq) => {
  const t = str(mcq?.mcqQuestionType);
  return t === "checkboxes" ? "multiple_select" : TYPES.includes(t) ? t : "multiple_choice";
};

/** The answer side of a question, as its type stores it, out of what the trainer's
 *  form sent. What another type had stored goes. → { error } when something is missing.
 *  `poll`: it may ask for an opinion, so it needs no right answer. */
function answerFields(type, d, poll = false) {
  const fields = {
    mcqQuestionType: type, options: [], correctAnswers: [], trueFalseAnswer: null, shortAnswer: "", essayAnswer: "",
    numericAnswer: null, numericTolerance: null, matchingPairs: [], orderingItems: [],
  };
  if (type === "true_false") {
    // Kept as two options too, so they count and show like those of any other question
    const right = { true: true, false: false }[str(d.trueFalseAnswer)];
    if (right === undefined && !poll) return { error: "Select True or False" };
    const options = [true, false].map((v) => ({ text: v ? "True" : "False", isCorrect: v === right }));
    return { ...fields, trueFalseAnswer: right ?? null, options, correctAnswers: options.filter((o) => o.isCorrect).map((o) => o.text) };
  }
  if (CHOICE.has(type)) {
    const right = list(d.mcqQuestionCorrectAnswers);
    const options = list(d.mcqQuestionOptions).map((o) => ({
      text: str(o?.text),
      isCorrect: !!o?.isCorrect || (!!str(o?.text) && right.includes(o.text)),
      imageUrl: o?.imageUrl || null,
      imageAlignment: o?.imageAlignment || "left",
      imageSizePercent: o?.imageSizePercent || 100,
    }));
    if (options.length < 2) return { error: "At least 2 options are required" };
    if (!poll && !options.some((o) => o.isCorrect)) return { error: "At least one correct answer is required" };
    return { ...fields, options, correctAnswers: options.filter((o) => o.isCorrect).map((o) => o.text) };
  }
  if (type === "matching") {
    const pairs = list(d.matchingPairs).map((p) => ({ left: str(p?.left).trim(), right: str(p?.right).trim() }));
    if (pairs.length < 2 || pairs.some((p) => !p.left || !p.right)) return { error: "Fill all matching pairs" };
    return { ...fields, matchingPairs: pairs, correctAnswers: pairs.map((p) => `${p.left}|${p.right}`) };
  }
  if (type === "ordering") {
    const items = list(d.orderingItems).map((i) => str(i?.text).trim());
    if (items.length < 2 || items.some((t) => !t)) return { error: "Fill all ordering items" };
    return { ...fields, orderingItems: items.map((text, i) => ({ text, order: i + 1 })), correctAnswers: items };
  }
  if (type === "numeric") {
    const answer = number(d.numericAnswer);
    if (answer === null && !poll) return { error: "Enter a numeric answer" };
    return { ...fields, numericAnswer: answer, numericTolerance: Math.abs(number(d.numericTolerance) || 0) || null, correctAnswers: answer === null ? [] : [String(answer)] };
  }
  // Short answer, essay. Without an expected answer nobody marks it: the trainer reads what was written
  const expected = str(d.shortAnswer || d.essayAnswer).trim();
  return { ...fields, shortAnswer: expected, essayAnswer: type === "essay" ? expected : "", correctAnswers: expected ? [expected] : [] };
}

/** The answer side of a stored question, for the report and for marking. */
function answerSide(mcq, options) {
  const type = typeOf(mcq);
  if (CHOICE.has(type)) return { type, options };
  if (type === "matching") return { type, options: [], pairs: list(mcq.matchingPairs).map((p) => ({ left: str(p?.left), right: str(p?.right) })) };
  if (type === "ordering") return { type, options: [], items: [...list(mcq.orderingItems)].sort((a, b) => (a?.order || 0) - (b?.order || 0)).map((i) => str(i?.text)) };
  if (type === "numeric") return { type, options: [], number: number(mcq.numericAnswer), tolerance: Math.abs(number(mcq.numericTolerance) || 0) };
  return { type, options: [], expected: str(mcq.shortAnswer || mcq.essayAnswer).trim() };
}

// ── Marking ─────────────────────────────────────────────────────────────────

// Words that say nothing about whether an answer is right: as in the MCQ exercise
const STOPWORDS = new Set("the a an is are was were be been being and or of to in on at for with it its this that as by from will can has have had not but they their there then than these those which what when where who how also into about over after before between out up down off again more most some such only own same so too very just should now do does did you your we our he she his her them if because while during each few both any all no nor other here why am i me my".split(" "));
const words = (s) => str(s).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
// "Operating System." and "operating  system" are the same; "C++" and "C" are not
const tight = (s) => {
  const t = str(s).normalize("NFC").toLowerCase().replace(/\s+/g, "");
  return t.replace(/[.,;:!?]+$/, "") || t;
};
/** What was written is the expected answer, or has at least 70 % of its key words. */
function textRight(said, expected) {
  if (!tight(said)) return false;
  if (tight(said) === tight(expected)) return true;
  const key = new Set(words(expected).filter((w) => w.length > 2 && !STOPWORDS.has(w)));
  const has = new Set(words(said));
  return key.size > 0 && [...key].filter((w) => has.has(w)).length / key.size >= 0.7;
}
// 0.4 is within 0.1 of 0.3, though not for a computer
const near = (n, answer, tolerance) => Math.abs(n - answer) <= tolerance + 1e-9 * Math.max(1, Math.abs(answer));

/** What an answer chose, kept with it: the options' texts (the address of a picture
 *  without one), the items in the student's order, or a matching's { left, right }. */
const cut = (v) => str(v).slice(0, 2000);
const givenOf = (v) => v.slice(0, 60).map((x) => (x && typeof x === "object" ? { left: cut(x.left), right: cut(x.right) } : cut(x)));

/** A stored answer on the question as it is now, so a key the trainer puts right after
 *  the class counts: → { picks, rows, correct }.
 *    picks    the options chosen, -1 = one no longer there
 *    rows     matching: what was put at each left item; ordering: the items as arranged
 *    correct  null = the question has no right answer set
 *  An answer the question has changed too much for keeps the mark it got. */
function readAnswer(q, r) {
  const was = !!r.isCorrect;
  const given = Array.isArray(r.given) ? r.given : null;
  if (CHOICE.has(q.type)) {
    const free = q.options.map((_, i) => i);
    const picks = (given || [r.selectedChoice]).map((k) => {
      const hits = free.filter((i) => same(q.options[i].text, k) || (!!k && q.options[i].image === k));
      const hit = hits.find((i) => q.options[i].correct === was) ?? hits[0] ?? -1;
      if (hit >= 0) free.splice(free.indexOf(hit), 1);
      return hit;
    });
    if (!picks.length || picks.includes(-1)) return { picks, correct: was };
    return { picks, correct: q.type === "multiple_select" ? q.options.every((o, i) => o.correct === picks.includes(i)) : q.options[picks[0]].correct };
  }
  if (q.type === "matching") {
    const left = list(given).filter((g) => g && typeof g === "object");
    const rows = q.pairs.map((p) => {
      const i = left.findIndex((g) => same(g.left, p.left));
      return i < 0 ? null : str(left.splice(i, 1)[0].right);
    });
    const whole = !left.length && !rows.includes(null);
    return { rows: rows.map(str), correct: whole ? rows.every((t, i) => same(t, q.pairs[i].right)) : was };
  }
  if (q.type === "ordering") {
    const rows = list(given).filter((g) => typeof g === "string");
    const sorted = (texts) => texts.map((t) => t.trim()).sort().join("\n");
    return { rows, correct: sorted(rows) === sorted(q.items) ? rows.every((t, i) => same(t, q.items[i])) : was };
  }
  if (q.type === "numeric") {
    const n = number(str(r.selectedChoice).replace(/[\s,]/g, ""));
    return { correct: q.number === null ? null : n === null ? was : near(n, q.number, q.tolerance) };
  }
  return { correct: q.expected ? textRight(r.selectedChoice, q.expected) : null };
}

module.exports = { typeOf, answerFields, answerSide, givenOf, readAnswer, textRight, near };
