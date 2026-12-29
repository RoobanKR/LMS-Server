// ─── Typed answers to a live poll question ──────────────────────────────────
// The kinds of poll question a phone types an answer to (livePoll.js):
//   cloud                          a word, as many as one likes: the trainer's window
//                                  shows them as a cloud
//   short_answer, essay, numeric   one answer, which the phone may change
//   ideas, qna                     several ideas or questions; the phones see each
//                                  other's and like them
//
//   • "Agree", "AGREE" and "agree." are one answer. It is written the way most sent
//     it; of equals, the way it was sent last.
//   • What counts is how many phones sent it (or like it), so nobody can blow an
//     answer up by sending it again and again.
//   • The trainer can take an answer off the screen (and put it back).
//   • A phone may give a name ("Answering as"). Only the trainer's list has it, and
//     like the answers it is gone with the poll: nothing is stored.

const { createHash } = require("crypto");
const { near, textRight } = require("./mcqTypes");

// letters of one answer; answers from each phone; different ones at most
const KINDS = {
  __proto__: null,
  cloud: { letters: 30, each: 40, most: 600 },
  short_answer: { letters: 200, each: 1 },
  essay: { letters: 1500, each: 1, lines: true },
  numeric: { letters: 30, each: 1 },
  ideas: { letters: 200, each: 10, most: 300, likes: true },
  qna: { letters: 300, each: 10, most: 300, likes: true },
};
const MAX_NAME = 40;
const MAX_PHONES = 3000;
const MAX_WORDS_SHOWN = 120; // as many go to the screens, the ones sent most
const MAX_POSTS_SHOWN = 60; // the same for ideas and questions, the ones liked most
const MAX_COLUMNS = 12; // of a numeric question's chart

// Line breaks, marks that turn the writing direction and zero-width spaces go. The
// two joiners (200C, 200D) stay: Tamil and Hindi letters and emoji need them.
const line = (t) => t.replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, " ").replace(/\s+/gu, " ").trim();
const clean = (v, max, lines) => {
  const t = String(v ?? "").slice(0, 20000).normalize("NFC");
  const tidy = lines ? t.split(/\r\n?|\n/).map(line).join("\n").replace(/\n{3,}/g, "\n\n").trim() : line(t);
  return Array.from(tidy).slice(0, max).join("").trim();
};

// What two spellings of one answer share. "C#", "C++" and ".NET" keep their signs.
const keyOf = (t) => {
  const low = t.normalize("NFKC").toLowerCase();
  const key = low.replace(/^["'“‘\s]+|["'”’\s.,!?;:…]+$/gu, "") || low;
  return key.length > 60 ? createHash("sha1").update(key).digest("base64url") : key;
};

// "1,250.5" as a number, or null
const numberOf = (t) => {
  const s = t.replace(/[\s,]/g, "");
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d{1,3})?$/i.test(s) && Math.abs(Number(s)) <= 1e15 ? Number(s) : null;
};

// The right answer the trainer has set, if any: nothing else goes with these kinds.
const offer = (kind, q) => ({
  answer: kind === "numeric" ? numberOf(String(q.answer ?? "")) : null,
  tolerance: Math.abs(Number(q.tolerance)) || 0,
  expected: kind === "short_answer" || kind === "essay" ? String(q.expected ?? "").trim().slice(0, 4000) : "",
});

const create = (kind) => ({ kind, open: true, revealed: false, words: new Map(), phones: new Map(), next: 0, rev: 0, sum: null });
const changed = (e) => {
  e.sum = null;
  e.rev += 1; // the trainer's window loads its list again
};

// A phone that may give one answer gives another: the earlier one goes.
function takeBack(e, device, phone) {
  for (const [key, said] of phone.words) {
    const w = e.words.get(key);
    const form = w.forms.get(said);
    if (form.n > 1) form.n -= 1;
    else w.forms.delete(said);
    w.by.delete(device);
    w.sent -= 1;
    if (!w.by.size) e.words.delete(key);
  }
  phone.words.clear();
  phone.sent = 0;
}

// One phone's answer. Answers with why not, or null.
function add(e, device, { text, name } = {}, now = Date.now()) {
  const rule = KINDS[e.kind];
  let said = clean(text, rule.letters, rule.lines);
  if (!said) return "empty";
  if (e.kind === "numeric") {
    const n = numberOf(said);
    if (n === null) return "number";
    said = String(n);
  }
  const key = keyOf(said);
  let phone = e.phones.get(device);
  if (!phone && e.phones.size >= MAX_PHONES) return "full";
  if (phone && rule.each > 1 && phone.sent >= rule.each) return "enough";
  const there = e.words.get(key);
  if (there ? there.hidden : e.words.size >= (rule.most || MAX_PHONES)) return there ? "removed" : "full";
  if (phone && rule.each === 1) takeBack(e, device, phone);
  if (!phone) e.phones.set(device, (phone = { sent: 0, name: "", words: new Map() }));
  let w = e.words.get(key);
  if (!w) e.words.set(key, (w = { key, i: e.next++, sent: 0, at: 0, forms: new Map(), by: new Set(), likes: new Set(), hidden: false }));
  const form = w.forms.get(said) || { n: 0, at: 0 };
  w.forms.set(said, { n: form.n + 1, at: now });
  w.by.add(device);
  w.likes.delete(device); // it is its own now
  w.sent += 1;
  w.at = now;
  phone.sent += 1;
  phone.name = clean(name, MAX_NAME);
  phone.words.delete(key); // the newest last
  phone.words.set(key, said);
  changed(e);
  return null;
}

// A phone likes one of the ideas or questions of the others, or no longer.
function like(e, device, id, on) {
  const w = KINDS[e.kind].likes && [...e.words.values()].find((x) => x.i === Number(id) && !x.hidden);
  if (!w) return "removed";
  if (w.by.has(device)) return "own";
  if (w.likes.has(device) === on) return null;
  if (on && w.likes.size >= MAX_PHONES) return "full";
  if (on) w.likes.add(device);
  else w.likes.delete(device);
  changed(e);
  return null;
}

const writtenAs = (w) => {
  let best = null;
  for (const [text, f] of w.forms) if (!best || f.n > best.n || (f.n === best.n && f.at >= best.at)) best = { text, ...f };
  return best.text;
};
// Whoever sent the same one after the first is for it too
const likesOf = (w) => w.likes.size + w.by.size - 1;

// The numbers as a chart: a column for each; when there are too many different ones,
// even steps, with the few far out in the first and the last column.
function columnsOf(numbers) {
  if (numbers.length <= MAX_COLUMNS) return numbers.map(({ v, n }) => ({ from: v, to: v, n }));
  const each = numbers.flatMap(({ v, n }) => Array(n).fill(v));
  const lowest = each[0];
  const highest = each[each.length - 1];
  let lo = each[Math.floor(each.length * 0.05)];
  let hi = each[Math.ceil(each.length * 0.95) - 1];
  if (lo === hi) [lo, hi] = [lowest, highest];
  const whole = numbers.every(({ v }) => Number.isInteger(v));
  const power = 10 ** Math.floor(Math.log10((hi - lo) / 8));
  const step = Math.max(whole ? 1 : 0, [1, 2, 5, 10].find((m) => m * power * 8 >= (hi - lo) * 0.999) * power);
  const first = Math.floor(lo / step + 1e-9);
  const count = Math.floor(hi / step + 1e-9) - first + 1;
  const start = (k) => Number(((first + k) * step).toPrecision(12));
  const columns = Array.from({ length: count }, (_, k) => ({ from: start(k), to: whole ? start(k + 1) - 1 : start(k + 1), n: 0 }));
  for (const { v, n } of numbers) columns[Math.min(count - 1, Math.max(0, Math.floor(v / step + 1e-9) - first))].n += n;
  if (lowest < start(0)) columns[0].from = null; // and all below
  if (highest >= start(count)) columns[count - 1].to = null; // and all above
  return columns;
}

const SCREEN = {
  // Words sent by most phones first, of equals the one that came first (i: the
  // how-manieth it was, its colour)
  cloud: (on) => ({ words: on.map((w) => ({ key: w.key, text: writtenAs(w), n: w.by.size, i: w.i })).sort((a, b) => b.n - a.n).slice(0, MAX_WORDS_SHOWN) }),
  numeric: (on) => {
    const numbers = on.map((w) => ({ v: Number(w.key), n: w.by.size })).sort((a, b) => a.v - b.v);
    const people = numbers.reduce((sum, { n }) => sum + n, 0);
    return people
      ? { columns: columnsOf(numbers), lowest: numbers[0].v, highest: numbers[numbers.length - 1].v, average: numbers.reduce((sum, { v, n }) => sum + v * n, 0) / people }
      : { columns: [] };
  },
};
// The most liked first, of equals the newest
SCREEN.ideas = SCREEN.qna = (on) => ({ posts: on.map((w) => ({ id: w.i, text: writtenAs(w), n: likesOf(w) })).sort((a, b) => b.n - a.n || b.id - a.id).slice(0, MAX_POSTS_SHOWN) });

// What every screen gets, counted once after each change. `kinds`: how many different
// answers there are, also beyond the ones shown. Short answers and essays stay off
// the phones: the trainer's window asks for them (listOf).
function sumOf(e) {
  if (!e.sum) {
    const on = [...e.words.values()].filter((w) => !w.hidden);
    e.sum = {
      kinds: on.length,
      answers: on.reduce((n, w) => n + w.sent, 0),
      people: new Set(on.flatMap((w) => [...w.by])).size,
      ...SCREEN[e.kind]?.(on),
    };
  }
  return e.sum;
}

// What one phone sent itself: the words, the newest first; its one answer, or null;
// or which of the ideas and questions are its own, and which it likes.
function mineOf(e, device) {
  const phone = e.phones.get(device);
  const sent = phone ? [...phone.words].filter(([key]) => !e.words.get(key).hidden) : [];
  if (KINDS[e.kind].likes) return { sent: sent.map(([key]) => e.words.get(key).i), liked: [...e.words.values()].filter((w) => w.likes.has(device)).map((w) => w.i) };
  return KINDS[e.kind].each === 1 ? (sent.length ? sent[0][1] : null) : sent.map(([, text]) => text).reverse();
}

// Off the screen, or back on it.
function hide(e, key, off) {
  const w = e.words.get(String(key ?? ""));
  if (!w || w.hidden === off) return false;
  w.hidden = off;
  changed(e);
  return true;
}

const hasKey = (e) => e.answer !== null || !!e.expected;
const isRight = (e, w) => (e.answer !== null ? near(Number(w.key), e.answer, e.tolerance) : textRight(writtenAs(w), e.expected));

// The right answer and how many had it, for once the trainer shows it.
const solution = (e) =>
  hasKey(e)
    ? { ...(e.answer !== null ? { answer: e.answer, tolerance: e.tolerance } : { expected: e.expected }), right: [...e.words.values()].reduce((n, w) => n + (!w.hidden && isRight(e, w) ? w.by.size : 0), 0) }
    : {};

// Everything that was sent, for the trainer: who sent it where a name was given, how
// many phones gave none, whether it is right where that is known, and the answers
// taken off the screen (last). A cloud's words, the ones most sent first; ideas and
// questions, the most liked; the others, the newest.
function listOf(e) {
  const { likes, each } = KINDS[e.kind];
  return [...e.words.values()]
    .map((w) => {
      const names = [...w.by].map((d) => e.phones.get(d).name);
      return {
        key: w.key, text: writtenAs(w), n: w.by.size, names: [...new Set(names.filter(Boolean))].slice(0, 60), unnamed: names.filter((n) => !n).length, hidden: w.hidden,
        ...(likes ? { likes: likesOf(w) } : {}), ...(hasKey(e) ? { right: isRight(e, w) } : {}), at: w.at, i: w.i,
      };
    })
    .sort((a, b) => a.hidden - b.hidden || (likes ? b.likes - a.likes || b.i - a.i : each === 1 ? b.at - a.at || b.i - a.i : b.n - a.n))
    .map(({ at, i, ...row }) => row);
}

module.exports = { KINDS, offer, create, add, like, sumOf, mineOf, hide, solution, listOf };
