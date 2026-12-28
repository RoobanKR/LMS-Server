// ─── Word cloud: a live poll question answered with words ───────────────────
// "Create Word Cloud" on a slide or page (SlidePollModel.js, kind "cloud"), live
// like the other poll questions (livePoll.js). A phone types a word, or a few, and
// may send as many as it likes; the trainer's window shows them all as a cloud.
//
//   • "Agree", "AGREE" and "agree." are one word. It is written the way most sent
//     it; of equals, the way it was sent last.
//   • How large a word is follows how many phones sent it, so nobody can blow a
//     word up by sending it again and again.
//   • The trainer can take a word off the screen (and put it back).
//   • A phone may give a name ("Answering as"). Only the trainer's list has it,
//     and like the words it is gone with the poll: nothing is stored.

const MAX_TEXT = 30; // letters of one answer
const MAX_NAME = 40;
const MAX_WORDS = 600; // different words in one cloud
const MAX_PHONES = 3000;
const MAX_PER_PHONE = 40; // answers from one phone
const SHOWN = 120; // as many go to the screens, the ones sent most

// Line breaks, marks that turn the writing direction and zero-width spaces go. The
// two joiners (200C, 200D) stay: Tamil and Hindi letters and emoji need them.
const clean = (v, max) => {
  const t = String(v ?? "").normalize("NFC").replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, " ").replace(/\s+/gu, " ").trim();
  return Array.from(t).slice(0, max).join("").trim();
};

// What two spellings of one word share. "C#", "C++" and ".NET" keep their signs.
const keyOf = (t) => {
  const low = t.normalize("NFKC").toLowerCase();
  return low.replace(/^["'“‘\s]+|["'”’\s.,!?;:…]+$/gu, "") || low;
};

const create = (key) => ({ key, kind: "cloud", open: true, revealed: false, words: new Map(), phones: new Map(), sum: null });

// One phone's word. Answers with why not, or null.
function add(e, device, { text, name } = {}, now = Date.now()) {
  const said = clean(text, MAX_TEXT);
  if (!said) return "empty";
  const key = keyOf(said);
  let phone = e.phones.get(device);
  if (phone ? phone.sent >= MAX_PER_PHONE : e.phones.size >= MAX_PHONES) return phone ? "enough" : "full";
  let w = e.words.get(key);
  if (w ? w.hidden : e.words.size >= MAX_WORDS) return w ? "removed" : "full";
  if (!w) e.words.set(key, (w = { key, i: e.words.size, sent: 0, forms: new Map(), by: new Set(), hidden: false }));
  if (!phone) e.phones.set(device, (phone = { sent: 0, name: "", words: new Map() }));
  const form = w.forms.get(said) || { n: 0, at: 0 };
  w.forms.set(said, { n: form.n + 1, at: now });
  w.by.add(device);
  w.sent += 1;
  phone.sent += 1;
  phone.name = clean(name, MAX_NAME);
  phone.words.delete(key); // the newest last
  phone.words.set(key, said);
  e.sum = null;
  return null;
}

const writtenAs = (w) => {
  let best = null;
  for (const [text, f] of w.forms) if (!best || f.n > best.n || (f.n === best.n && f.at >= best.at)) best = { text, ...f };
  return best.text;
};

// The cloud as every screen gets it: words sent by most phones first, of equals the
// one that came first (i: the how-manieth it was, its colour). `kinds`: how many
// different words there are, also beyond the ones shown. Counted once after each change.
function sumOf(e) {
  if (!e.sum) {
    const on = [...e.words.values()].filter((w) => !w.hidden);
    e.sum = {
      words: on.map((w) => ({ key: w.key, text: writtenAs(w), n: w.by.size, i: w.i })).sort((a, b) => b.n - a.n).slice(0, SHOWN),
      kinds: on.length,
      answers: on.reduce((n, w) => n + w.sent, 0),
      people: new Set(on.flatMap((w) => [...w.by])).size,
    };
  }
  return e.sum;
}

// What one phone sent itself, the newest first.
const sentBy = (e, device) => {
  const phone = e.phones.get(device);
  return phone ? [...phone.words].filter(([key]) => !e.words.get(key)?.hidden).map(([, text]) => text).reverse() : [];
};

// Off the screen, or back on it.
function hide(e, key, off) {
  const w = e.words.get(String(key ?? ""));
  if (!w || w.hidden === off) return false;
  w.hidden = off;
  e.sum = null;
  return true;
}

// Everything that was sent, for the trainer's list: who sent it where a name was
// given, how many phones gave none, and the words taken off the screen (last).
const listOf = (e) =>
  [...e.words.values()]
    .map((w) => {
      const names = [...w.by].map((d) => e.phones.get(d).name);
      return { key: w.key, text: writtenAs(w), n: w.by.size, names: [...new Set(names.filter(Boolean))].slice(0, 60), unnamed: names.filter((n) => !n).length, hidden: w.hidden };
    })
    .sort((a, b) => a.hidden - b.hidden || b.n - a.n);

module.exports = { create, add, sumOf, sentBy, hide, listOf, MAX_TEXT, MAX_NAME };
