// ─── Live poll: a slide's poll questions voted on from phones, in class ────
// A trainer who goes on from a slide, page or moment of a video that has a poll
// (SlidePollModel.js) gets a poll window: the question with its votes on the
// left, a QR code on the right. Anyone in the room scans it and opens the vote
// page, without signing in; the students' LMS pages show nothing. Nobody's name
// is kept: only how many have the page open and how many picked each option.
// A question may also be a word cloud, answered with words (wordCloud.js).
//
// One code per trainer, so a phone that has the page open gets every next
// question of the class. Kept in memory like strict mode (one server process):
// the trainer's window says what it shows every 30 s, so after a restart the
// poll is back under the same code (its votes start again).

const cloud = require("./wordCloud");

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // a code not used this long is forgotten
const HOST_GONE_MS = 90 * 1000; // the trainer's window silent this long: nothing is live
const HERE_MS = 75 * 1000; // a phone silent this long has left (it says so every 30 s)
const TYPING_MS = 4000; // a phone that typed within this time is still typing (it says so every 2 s)
const KEEP_QUESTIONS = 60; // questions remembered per code, with their votes
const MAX_DEVICES = 3000;
const MAX_OPTIONS = 10;

const CODE_RE = /^\d{6}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;

const sessions = new Map(); // code -> session
const byOwner = new Map(); // trainer's userId -> code

const text = (v, max) => String(v ?? "").trim().slice(0, max);
const webUrl = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) && v.length <= 2000 ? v : "");
const isDevice = (d) => DEVICE_RE.test(String(d || ""));

function newCode() {
  for (;;) {
    const code = String(100000 + Math.floor(Math.random() * 900000));
    if (!sessions.has(code)) return code;
  }
}

// The trainer's poll: the one they have, else one under the code their window
// already shows (the server restarted), else a new code.
function claim(owner, wanted, now = Date.now()) {
  const id = String(owner);
  let s = sessions.get(byOwner.get(id));
  if (!s) {
    const code = CODE_RE.test(String(wanted || "")) && !sessions.has(String(wanted)) ? String(wanted) : newCode();
    s = { code, owner: id, activeAt: now, saidAt: now, current: null, questions: new Map(), seen: new Map(), typing: new Map() };
    sessions.set(code, s);
    byOwner.set(id, code);
  }
  s.activeAt = now;
  s.saidAt = now;
  return s;
}

const get = (code) => sessions.get(String(code || "")) || null;
const ownedBy = (owner) => get(byOwner.get(String(owner)));

// The question on show, while the trainer's window is there.
function liveOf(s, now = Date.now()) {
  if (!s || !s.current || now - s.saidAt > HOST_GONE_MS) return null;
  return s.questions.get(s.current) || null;
}

// The trainer's window shows a question; null: none (only the QR code).
// { key, fileId, label, number, total, title, options: [{ text, image }], correct: [i] }
// or a word cloud: { kind: "cloud", key, fileId, label, number, total, title }
function show(s, q, now = Date.now()) {
  if (!q) {
    s.current = null;
    return;
  }
  const key = text(q.key, 300);
  const words = q.kind === "cloud";
  const options = (!words && Array.isArray(q.options) ? q.options : [])
    .slice(0, MAX_OPTIONS)
    .map((o) => ({ text: text(o && o.text, 600), image: webUrl(o && o.image) }));
  if (!key || (words ? !text(q.title, 4000) : options.length < 2)) {
    const err = new Error(words ? "A word cloud needs a key and its question" : "A question needs a key and at least two options");
    err.status = 400;
    throw err;
  }
  let e = s.questions.get(key);
  const same = e && !!e.words === words && e.options.length === options.length && e.options.every((o, i) => o.text === options[i].text);
  if (!same) e = words ? cloud.create(key) : { key, votes: options.map(() => 0), voters: new Map(), open: true, revealed: false };
  Object.assign(e, {
    fileId: text(q.fileId, 64),
    label: text(q.label, 60),
    number: Math.max(1, Math.floor(Number(q.number)) || 1),
    total: Math.max(1, Math.floor(Number(q.total)) || 1),
    title: text(q.title, 4000),
    options,
    correct: (Array.isArray(q.correct) ? q.correct : [])
      .map(Number)
      .filter((i) => Number.isInteger(i) && i >= 0 && i < options.length),
  });
  // Newest last, so the oldest is the one forgotten
  s.questions.delete(key);
  s.questions.set(key, e);
  if (s.current !== key) s.typing.clear();
  while (s.questions.size > KEEP_QUESTIONS) s.questions.delete(s.questions.keys().next().value);
  s.current = key;
  s.saidAt = now;
}

// Voting on the question on show: open or closed; its answer shown or not.
function setFlags(s, { open, reveal }) {
  const e = s.current && s.questions.get(s.current);
  if (!e) return;
  if (typeof open === "boolean") e.open = open;
  if (typeof reveal === "boolean") e.revealed = reveal;
}

// The trainer takes a word off the word cloud on show, or puts it back.
function hide(s, { word, off }) {
  const e = s.current && s.questions.get(s.current);
  return !!e && !!e.words && cloud.hide(e, word, off !== false);
}

// Every answer to the word cloud on show, for the trainer only.
const answersOf = (s) => {
  const e = s && s.current && s.questions.get(s.current);
  return e && e.words ? cloud.listOf(e) : [];
};

// A phone has the page open. Returns the poll, and whether the phone is new.
function join(code, device, now = Date.now()) {
  const s = get(code);
  if (!s) return null;
  let fresh = false;
  if (isDevice(device)) {
    const d = String(device);
    const before = s.seen.get(d);
    if (before !== undefined || s.seen.size < MAX_DEVICES) {
      fresh = before === undefined || now - before > HERE_MS;
      s.seen.set(d, now);
    }
  }
  return { s, fresh };
}

// A phone's vote; a new pick replaces its earlier one while voting is open.
function vote(code, device, key, option, now = Date.now()) {
  const s = get(code);
  if (!s) return { error: "gone" };
  if (!isDevice(device)) return { error: "device", s };
  const e = liveOf(s, now);
  if (!e || e.words || e.key !== String(key || "")) return { error: "moved", s };
  if (!e.open) return { error: "closed", s };
  const i = Number(option);
  if (!Number.isInteger(i) || i < 0 || i >= e.options.length) return { error: "option", s };
  const d = String(device);
  const before = e.voters.get(d);
  if (before === i) return { s };
  if (before === undefined && e.voters.size >= MAX_DEVICES) return { error: "full", s };
  if (before !== undefined) e.votes[before] -= 1;
  e.votes[i] += 1;
  e.voters.set(d, i);
  join(code, d, now);
  return { s };
}

// A phone's word for the word cloud on show: { text, name }.
function say(code, device, key, said, now = Date.now()) {
  const s = get(code);
  if (!s) return { error: "gone" };
  if (!isDevice(device)) return { error: "device", s };
  const e = liveOf(s, now);
  if (!e || !e.words || e.key !== String(key || "")) return { error: "moved", s };
  if (!e.open) return { error: "closed", s };
  const d = String(device);
  const error = cloud.add(e, d, said, now);
  if (error) return { error, s };
  s.typing.delete(d);
  join(code, d, now);
  return { s };
}

// A phone is typing a word. True when the others don't know that yet.
function type(code, device, now = Date.now()) {
  const s = get(code);
  const e = liveOf(s, now);
  const d = String(device || "");
  if (!e || !e.words || !e.open || !s.seen.has(d)) return false;
  const fresh = !(now - s.typing.get(d) < TYPING_MS);
  s.typing.set(d, now);
  return fresh;
}

function typingIn(s, now = Date.now()) {
  for (const [d, t] of s.typing) if (now - t >= TYPING_MS) s.typing.delete(d);
  return s.typing.size;
}

// How long until the next of them stops (0: nobody types).
const typingLeft = (s, now = Date.now()) => (s && typingIn(s, now) ? Math.min(...s.typing.values()) + TYPING_MS - now : 0);

// What a phone (or the trainer's window) shows. `device`: that phone's own vote (or
// words) too.
function stateOf(s, device, now = Date.now()) {
  let here = 0;
  for (const t of s.seen.values()) if (now - t < HERE_MS) here += 1;
  const e = liveOf(s, now);
  return {
    code: s.code,
    here,
    question: e && e.words
      ? {
          kind: "cloud",
          key: e.key,
          label: e.label,
          number: e.number,
          total: e.total,
          title: e.title,
          open: e.open,
          ...cloud.sumOf(e),
          typing: typingIn(s, now),
          // For a phone that still has the page of before word clouds open
          options: [], votes: [], correct: [], revealed: false, voted: 0,
          ...(device !== undefined ? { mine: cloud.sentBy(e, String(device)) } : {}),
        }
      : e
      ? {
          key: e.key,
          label: e.label,
          number: e.number,
          total: e.total,
          title: e.title,
          options: e.options,
          open: e.open,
          revealed: e.revealed,
          correct: e.revealed ? e.correct : [],
          votes: e.votes,
          voted: e.voters.size,
          ...(device !== undefined ? { mine: e.voters.has(String(device)) ? e.voters.get(String(device)) : null } : {}),
        }
      : null,
  };
}

// Votes (or words) a question got, for the trainer's Questions list: key -> number.
function tallies(s) {
  const out = {};
  for (const [key, e] of s.questions) out[key] = e.words ? cloud.sumOf(e).answers : e.voters.size;
  return out;
}

// Phones that went quiet are no longer counted, and unused codes are forgotten.
function sweep(now = Date.now()) {
  for (const [code, s] of sessions) {
    for (const [d, t] of s.seen) if (now - t > HERE_MS) s.seen.delete(d);
    if (now - s.activeAt > SESSION_IDLE_MS) {
      sessions.delete(code);
      if (byOwner.get(s.owner) === code) byOwner.delete(s.owner);
    }
  }
}

module.exports = { claim, get, ownedBy, show, setFlags, hide, answersOf, join, vote, say, type, typingLeft, stateOf, tallies, sweep, sessions, CODE_RE };
