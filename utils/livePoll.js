// ─── Live poll: a slide's poll questions voted on from phones, in class ────
// A trainer who goes on from a slide, page or moment of a video that has a poll
// (SlidePollModel.js) gets a poll window: the question with its votes on the
// left, a QR code on the right. Anyone in the room scans it and opens the vote
// page, without signing in; the students' LMS pages show nothing. Nobody's name
// is kept: only how many have the page open and what they answered.
//
// A question is of one kind: answered by picking (pollVotes.js: multiple choice,
// ranking, matching…) or by typing (pollTexts.js: word cloud, short answer, ideas…).
//
// One code per trainer, so a phone that has the page open gets every next
// question of the class. Kept in memory like strict mode (one server process):
// the trainer's window says what it shows every 30 s, so after a restart the
// poll is back under the same code (its votes start again).

const picked = require("./pollVotes");
const typed = require("./pollTexts");

const { text, webUrl } = picked;
const isTyped = (kind) => kind in typed.KINDS;
const engineOf = (kind) => (isTyped(kind) ? typed : picked);

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // a code not used this long is forgotten
const HOST_GONE_MS = 90 * 1000; // the trainer's window silent this long: nothing is live
const HERE_MS = 75 * 1000; // a phone silent this long has left (it says so every 30 s)
const TYPING_MS = 4000; // a phone that typed within this time is still typing (it says so every 2 s)
const KEEP_QUESTIONS = 60; // questions remembered per code, with their votes
const MAX_DEVICES = 3000;

const CODE_RE = /^\d{6}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;

const sessions = new Map(); // code -> session
const byOwner = new Map(); // trainer's userId -> code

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
// { kind, key, fileId, label, number, total, title, image, why } and what its kind has:
//   options: [{ text, image }], correct: [i]    multiple_choice (also when kind is left
//                                               out), multiple_select, true_false, dropdown
//   items: [text], rightOrder                   ordering
//   pairs: [{ left, right }]                    matching
//   answer, tolerance                           numeric
//   expected                                    short_answer, essay
//   nothing more                                cloud, ideas, qna
function show(s, q, now = Date.now()) {
  if (!q) {
    s.current = null;
    return;
  }
  const key = text(q.key, 300);
  const kind = isTyped(q.kind) || picked.KINDS.has(q.kind) ? q.kind : "multiple_choice";
  const engine = engineOf(kind);
  const title = text(q.title, 4000);
  const offered = engine.offer(kind, q, key);
  if (!key || !offered || (isTyped(kind) && !title)) {
    const err = new Error(isTyped(kind) ? "This poll needs a key and its question" : "A question needs a key and at least two options");
    err.status = 400;
    throw err;
  }
  // The same thing to choose from: its answers stay, also when its text is a new one
  const shape = JSON.stringify([kind, (offered.options || []).map((o) => o.text), offered.lefts]);
  let e = s.questions.get(key);
  if (!e || e.shape !== shape) e = { key, shape, ...engine.create(kind) };
  Object.assign(e, offered, {
    fileId: text(q.fileId, 64),
    label: text(q.label, 60),
    number: Math.max(1, Math.floor(Number(q.number)) || 1),
    total: Math.max(1, Math.floor(Number(q.total)) || 1),
    title,
    image: webUrl(q.image),
    why: text(q.why, 4000),
  });
  // Newest last, so the oldest is the one forgotten
  s.questions.delete(key);
  s.questions.set(key, e);
  if (s.current !== key) s.typing.clear();
  while (s.questions.size > KEEP_QUESTIONS) s.questions.delete(s.questions.keys().next().value);
  s.current = key;
  s.saidAt = now;
}

const onShow = (s) => (s && s.current && s.questions.get(s.current)) || null;

// Voting on the question on show: open or closed; its answer shown or not.
function setFlags(s, { open, reveal }) {
  const e = onShow(s);
  if (!e) return;
  if (typeof open === "boolean") e.open = open;
  if (typeof reveal === "boolean") e.revealed = reveal;
}

// The trainer takes a typed answer off the screen, or puts it back.
function hide(s, { word, off }) {
  const e = onShow(s);
  return !!e && isTyped(e.kind) && typed.hide(e, word, off !== false);
}

// Every typed answer to the question on show, for the trainer only.
const answersOf = (s) => {
  const e = onShow(s);
  return e && isTyped(e.kind) ? typed.listOf(e) : [];
};

// The kind of question on show.
const kindOn = (s) => onShow(s)?.kind || null;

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

// A phone answers the question on show with `give`, when it is answered that way
// (`engine`) and still open. → { error: why not, s }
function answer(code, device, key, engine, give, now) {
  const s = get(code);
  if (!s) return { error: "gone" };
  if (!isDevice(device)) return { error: "device", s };
  const e = liveOf(s, now);
  if (!e || engineOf(e.kind) !== engine || e.key !== String(key || "")) return { error: "moved", s };
  if (!e.open) return { error: "closed", s };
  const d = String(device);
  const error = give(e, d);
  if (error) return { error, s };
  join(code, d, now);
  return { s };
}

// Its vote (an option, or a list of them: pollVotes.js); a new one replaces the earlier.
const vote = (code, device, key, picks, now = Date.now()) => answer(code, device, key, picked, (e, d) => picked.add(e, d, picks), now);

// What it typed: { text, name }.
const say = (code, device, key, said, now = Date.now()) =>
  answer(code, device, key, typed, (e, d) => {
    const error = typed.add(e, d, said, now);
    if (!error) get(code).typing.delete(d);
    return error;
  }, now);

// It likes an idea or a question of the others (on: false, no longer).
const like = (code, device, key, id, on, now = Date.now()) => answer(code, device, key, typed, (e, d) => typed.like(e, d, id, on), now);

// A phone is typing an answer. True when the others don't know that yet.
function type(code, device, now = Date.now()) {
  const s = get(code);
  const e = liveOf(s, now);
  const d = String(device || "");
  if (!e || !isTyped(e.kind) || !e.open || !s.seen.has(d)) return false;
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

// The question as every screen gets it: what its kind counts (sumOf in pollVotes.js
// and pollTexts.js), and once the trainer shows it the right answer.
function questionOf(s, e, device, now) {
  const engine = engineOf(e.kind);
  const sum = engine.sumOf(e);
  return {
    ...(e.kind === "multiple_choice" ? {} : { kind: e.kind }),
    key: e.key,
    label: e.label,
    number: e.number,
    total: e.total,
    title: e.title,
    ...(e.image ? { image: e.image } : {}),
    options: e.options || [],
    ...(e.lefts ? { lefts: e.lefts } : {}),
    open: e.open,
    revealed: e.revealed,
    correct: [],
    votes: [],
    voted: sum.people,
    ...sum,
    ...(isTyped(e.kind) ? { typing: typingIn(s, now), rev: e.rev } : {}),
    ...(e.revealed ? { ...engine.solution(e), ...(e.why ? { why: e.why } : {}) } : {}),
    ...(device !== undefined ? { mine: engine.mineOf(e, String(device)) } : {}),
  };
}

// What a phone (or the trainer's window) shows. `device`: that phone's own answer too.
function stateOf(s, device, now = Date.now()) {
  let here = 0;
  for (const t of s.seen.values()) if (now - t < HERE_MS) here += 1;
  const e = liveOf(s, now);
  return { code: s.code, here, question: e ? questionOf(s, e, device, now) : null };
}

// Answers a question got, for the trainer's Questions list: key -> number.
function tallies(s) {
  const out = {};
  for (const [key, e] of s.questions) out[key] = isTyped(e.kind) ? typed.sumOf(e).answers : picked.sumOf(e).people;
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

module.exports = { claim, get, ownedBy, show, setFlags, hide, answersOf, kindOn, join, vote, say, like, type, typingLeft, stateOf, tallies, sweep, sessions, CODE_RE };
