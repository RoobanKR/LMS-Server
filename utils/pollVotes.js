// ─── Picked answers to a live poll question ─────────────────────────────────
// The kinds of poll question a phone answers by tapping (livePoll.js):
//   multiple_choice, true_false, dropdown   one of the options
//   multiple_select                         one or more of them
//   ordering                                all the items, put in an order
//   matching                                for each left item one of the right ones
// An answer is a list of option numbers: the ones picked; for ordering the item at
// each place; for matching the one put at each left item. A phone may change its
// answer while voting is open.

const KINDS = new Set(["multiple_choice", "true_false", "dropdown", "multiple_select", "ordering", "matching"]);
const MAX_OPTIONS = 26; // A to Z, as many as the form has
const MAX_PHONES = 3000;

const list = (v) => (Array.isArray(v) ? v.slice(0, MAX_OPTIONS) : []);
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const webUrl = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) && v.length <= 2000 ? v : "");

// An order that says nothing about the right one: the same each time, and never the
// one the trainer typed.
function mixed(n, seed) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h ^= h >>> 13;
    const j = (h >>> 0) % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order.every((from, i) => from === i) ? [...order.slice(1), 0] : order;
}

// What the phones choose from, out of the question of the trainer's window; null:
// too little to choose from. `correct` is an answer too, [] = none is set.
function offer(kind, q, key) {
  if (kind === "matching") {
    const pairs = list(q.pairs).map((p) => ({ left: text(p?.left, 600), right: text(p?.right, 600) }));
    if (pairs.length < 2 || pairs.some((p) => !p.left || !p.right)) return null;
    const mix = mixed(pairs.length, key);
    return { lefts: pairs.map((p) => p.left), options: mix.map((i) => ({ text: pairs[i].right })), correct: pairs.map((_, i) => mix.indexOf(i)) };
  }
  if (kind === "ordering") {
    const items = list(q.items).map((t) => text(t, 600)).filter(Boolean);
    if (items.length < 2) return null;
    const mix = mixed(items.length, key);
    // Without a right order it is a ranking: what the class thinks
    return { options: mix.map((i) => ({ text: items[i] })), correct: q.rightOrder ? items.map((_, i) => mix.indexOf(i)) : [] };
  }
  const options = list(q.options).map((o) => ({ text: text(o?.text, 600), image: webUrl(o?.image) }));
  if (options.length < 2) return null;
  return { options, correct: list(q.correct).map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < options.length) };
}

const create = (kind) => ({ kind, open: true, revealed: false, given: new Map(), sum: null });

// One phone's answer, instead of its earlier one. Answers with why not, or null.
function add(e, device, answer) {
  const picks = (Array.isArray(answer) ? answer : [answer]).map((v) => (typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN));
  const all = e.kind === "ordering" || e.kind === "matching";
  const ok = picks.every((i) => Number.isInteger(i) && i >= 0 && i < e.options.length)
    && new Set(picks).size === picks.length
    && (all ? picks.length === e.options.length : e.kind === "multiple_select" ? picks.length > 0 : picks.length === 1);
  if (!ok) return "option";
  if (!e.given.has(device) && e.given.size >= MAX_PHONES) return "full";
  e.given.set(device, picks);
  e.sum = null;
  return null;
}

const sameOption = (e, a, b) => a === b || e.options[a].text === e.options[b].text;

// What every screen gets; counted once after each change.
//   votes     per option: how many phones picked it
//   places    ordering, per item: its place on average, from 1 (0: no answer yet)
//   matched   matching, per left item: how many put each right one there
function sumOf(e) {
  if (!e.sum) {
    const all = [...e.given.values()];
    const count = (hit) => e.options.map((_, i) => all.filter((picks) => hit(picks, i)).length);
    e.sum = { people: all.length };
    if (e.kind === "ordering") {
      e.sum.places = e.options.map((_, i) => (all.length ? Math.round((all.reduce((n, picks) => n + picks.indexOf(i) + 1, 0) / all.length) * 100) / 100 : 0));
    } else if (e.kind === "matching") {
      // Two right sides that read the same count as one
      const first = e.options.map((_, i) => e.options.findIndex((__, j) => sameOption(e, i, j)));
      e.sum.matched = e.lefts.map((_, row) => count((picks, i) => first[picks[row]] === i));
    } else {
      e.sum.votes = count((picks, i) => picks.includes(i));
    }
  }
  return e.sum;
}

// What one phone picked itself.
const mineOf = (e, device) => {
  const picks = e.given.get(device);
  return !picks ? null : ["multiple_choice", "true_false", "dropdown"].includes(e.kind) ? picks[0] : picks;
};

const isRight = (e, picks) =>
  e.kind === "ordering" || e.kind === "matching" ? picks.every((o, i) => sameOption(e, o, e.correct[i]))
  : e.kind === "multiple_select" ? picks.length === e.correct.length && picks.every((i) => e.correct.includes(i))
  : e.correct.includes(picks[0]);

// The right answer and how many had it, for once the trainer shows it.
const solution = (e) => (e.correct.length ? { correct: e.correct, right: [...e.given.values()].filter((picks) => isRight(e, picks)).length } : {});

module.exports = { KINDS, offer, create, add, sumOf, mineOf, solution, text, webUrl };
