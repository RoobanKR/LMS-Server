// ─── Picked answers to a live poll question ─────────────────────────────────
// The kinds of poll question a phone answers by tapping (livePoll.js):
//   multiple_choice, true_false, dropdown   one of the options
//   multiple_select                         one or more of them
// An answer is a list of the numbers of the options picked. A phone answers once.

const KINDS = new Set(["multiple_choice", "true_false", "dropdown", "multiple_select"]);
const MAX_OPTIONS = 26; // A to Z, as many as the form has
const MAX_PHONES = 3000;

const list = (v) => (Array.isArray(v) ? v.slice(0, MAX_OPTIONS) : []);
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const webUrl = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) && v.length <= 2000 ? v : "");

// What the phones choose from, out of the question of the trainer's window; null:
// too little to choose from. `correct` is an answer too, [] = none is set.
function offer(q) {
  const options = list(q.options).map((o) => ({ text: text(o?.text, 600), image: webUrl(o?.image) }));
  if (options.length < 2) return null;
  return { options, correct: list(q.correct).map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < options.length) };
}

const create = (kind) => ({ kind, open: true, revealed: false, given: new Map(), sum: null });

// One phone's answer, its only one. Answers with why not, or null.
function add(e, device, answer) {
  if (e.given.has(device)) return "answered";
  const picks = (Array.isArray(answer) ? answer : [answer]).map((v) => (typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN));
  const ok = picks.every((i) => Number.isInteger(i) && i >= 0 && i < e.options.length)
    && new Set(picks).size === picks.length
    && (e.kind === "multiple_select" ? picks.length > 0 : picks.length === 1);
  if (!ok) return "option";
  if (e.given.size >= MAX_PHONES) return "full";
  e.given.set(device, picks);
  e.sum = null;
  return null;
}

// What every screen gets, counted once after each change: `votes` has for each option
// how many phones picked it.
function sumOf(e) {
  if (!e.sum) {
    const all = [...e.given.values()];
    e.sum = { people: all.length, votes: e.options.map((_, i) => all.filter((picks) => picks.includes(i)).length) };
  }
  return e.sum;
}

// What one phone picked itself.
const mineOf = (e, device) => {
  const picks = e.given.get(device);
  return !picks ? null : e.kind === "multiple_select" ? picks : picks[0];
};

const isRight = (e, picks) =>
  e.kind === "multiple_select" ? picks.length === e.correct.length && picks.every((i) => e.correct.includes(i)) : e.correct.includes(picks[0]);

// The right answer and how many had it, for once the trainer shows it.
const solution = (e) => (e.correct.length ? { correct: e.correct, right: [...e.given.values()].filter((picks) => isRight(e, picks)).length } : {});

module.exports = { KINDS, offer, create, add, sumOf, mineOf, solution, text, webUrl };
