// ─── Typed answers to a live poll question ──────────────────────────────────
// The kinds of poll question a phone types an answer to (livePoll.js):
//   cloud   a word: the trainer's window shows them as a cloud
//   qna     a question to the trainer; the phones see each other's and like them
//
//   • A phone answers once, also when the trainer takes its answer off the screen.
//   • "Agree", "AGREE" and "agree." are one answer. It is written the way most sent
//     it; of equals, the way it was sent last.
//   • What counts is how many phones sent it (or like it).
//   • The trainer can take an answer off the screen (and put it back).
//   • A phone may give a name ("Answering as"). Only the trainer's list has it, and
//     like the answers it is gone with the poll: nothing is stored.

const { createHash } = require("crypto");

// letters of one answer; different ones at most
const KINDS = {
  __proto__: null,
  cloud: { letters: 30, most: 600 },
  qna: { letters: 300, most: 300, likes: true },
};
const MAX_NAME = 40;
const MAX_PHONES = 3000;
const MAX_WORDS_SHOWN = 120; // as many go to the screens, the ones sent most
const MAX_POSTS_SHOWN = 60; // the same for questions, the ones liked most

// Line breaks, marks that turn the writing direction and zero-width spaces go. The
// two joiners (200C, 200D) stay: Tamil and Hindi letters and emoji need them.
const line = (t) => t.replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, " ").replace(/\s+/gu, " ").trim();
const clean = (v, max) => Array.from(line(String(v ?? "").slice(0, 20000).normalize("NFC"))).slice(0, max).join("").trim();

// What two spellings of one answer share. "C#", "C++" and ".NET" keep their signs.
const keyOf = (t) => {
  const low = t.normalize("NFKC").toLowerCase();
  const key = low.replace(/^["'“‘\s]+|["'”’\s.,!?;:…]+$/gu, "") || low;
  return key.length > 60 ? createHash("sha1").update(key).digest("base64url") : key;
};

const create = (kind) => ({ kind, open: true, revealed: false, words: new Map(), phones: new Map(), next: 0, rev: 0, sum: null });
const changed = (e) => {
  e.sum = null;
  e.rev += 1; // the trainer's window loads its list again
};

// One phone's answer, its only one. Answers with why not, or null.
function add(e, device, { text, name } = {}, now = Date.now()) {
  if (e.phones.has(device)) return "answered";
  const rule = KINDS[e.kind];
  const said = clean(text, rule.letters);
  if (!said) return "empty";
  if (e.phones.size >= MAX_PHONES) return "full";
  const key = keyOf(said);
  let w = e.words.get(key);
  if (w ? w.hidden : e.words.size >= rule.most) return w ? "removed" : "full";
  if (!w) e.words.set(key, (w = { key, i: e.next++, forms: new Map(), by: new Set(), likes: new Set(), hidden: false }));
  w.forms.set(said, { n: (w.forms.get(said)?.n || 0) + 1, at: now });
  w.by.add(device);
  w.likes.delete(device); // it is its own now
  e.phones.set(device, { key, said, name: clean(name, MAX_NAME) });
  changed(e);
  return null;
}

// A phone likes one of the questions of the others, or no longer.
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

const SCREEN = {
  // Words sent by most phones first, of equals the one that came first (i: the
  // how-manieth it was, its colour)
  cloud: (on) => ({ words: on.map((w) => ({ key: w.key, text: writtenAs(w), n: w.by.size, i: w.i })).sort((a, b) => b.n - a.n).slice(0, MAX_WORDS_SHOWN) }),
  // The most liked first, of equals the newest
  qna: (on) => ({ posts: on.map((w) => ({ id: w.i, text: writtenAs(w), n: likesOf(w) })).sort((a, b) => b.n - a.n || b.id - a.id).slice(0, MAX_POSTS_SHOWN) }),
};

// What every screen gets, counted once after each change. `kinds`: how many different
// answers there are, also beyond the ones shown.
function sumOf(e) {
  if (!e.sum) {
    const on = [...e.words.values()].filter((w) => !w.hidden);
    const people = on.reduce((n, w) => n + w.by.size, 0);
    e.sum = { kinds: on.length, answers: people, people, ...SCREEN[e.kind](on) }; // one answer each
  }
  return e.sum;
}

// What one phone sent itself, or null; of questions which one is its own, and which
// it likes.
function mineOf(e, device) {
  const own = e.phones.get(device);
  if (!KINDS[e.kind].likes) return own ? own.said : null;
  return { sent: own ? [e.words.get(own.key).i] : [], liked: [...e.words.values()].filter((w) => w.likes.has(device)).map((w) => w.i) };
}

// Off the screen, or back on it.
function hide(e, key, off) {
  const w = e.words.get(String(key ?? ""));
  if (!w || w.hidden === off) return false;
  w.hidden = off;
  changed(e);
  return true;
}

// Everything that was sent, for the trainer: who sent it where a name was given, how
// many phones gave none, and the answers taken off the screen (last). A cloud's words,
// the ones most sent first; questions, the most liked.
function listOf(e) {
  const { likes } = KINDS[e.kind];
  return [...e.words.values()]
    .map((w) => {
      const names = [...w.by].map((d) => e.phones.get(d).name);
      return {
        key: w.key, text: writtenAs(w), n: w.by.size, names: [...new Set(names.filter(Boolean))].slice(0, 60), unnamed: names.filter((n) => !n).length, hidden: w.hidden,
        ...(likes ? { likes: likesOf(w) } : {}), i: w.i,
      };
    })
    .sort((a, b) => a.hidden - b.hidden || (likes ? b.likes - a.likes || b.i - a.i : b.n - a.n))
    .map(({ i, ...row }) => row);
}

module.exports = { KINDS, create, add, like, sumOf, mineOf, hide, listOf };
