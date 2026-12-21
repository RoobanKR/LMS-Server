// ─── Live poll: a slide's MCQs voted on from phones, in class ──────────────
// With strict mode on (utils/strictMode.js), a trainer who goes on from a slide,
// page or moment of a video that has MCQs gets a poll window with a QR code.
// Anyone in the room scans it and opens the vote page, without signing in. The
// trainer starts a question from the window's Questions list; the phones show
// it, and the window shows the votes as they come. Nobody's name is kept: only
// how many have the page open and how many picked each option.
//
// One code per trainer, so a phone that has the page open gets every next
// question of the class. Kept in memory like strict mode (one server process):
// the trainer's window says what it shows every 30 s, so after a restart the
// poll is back under the same code (its votes start again).

const SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // a code not used this long is forgotten
const HOST_GONE_MS = 90 * 1000; // the trainer's window silent this long: nothing is live
const HERE_MS = 75 * 1000; // a phone silent this long has left (it says so every 30 s)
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
    s = { code, owner: id, activeAt: now, saidAt: now, current: null, questions: new Map(), seen: new Map() };
    sessions.set(code, s);
    byOwner.set(id, code);
  }
  s.activeAt = now;
  s.saidAt = now;
  return s;
}

const get = (code) => sessions.get(String(code || "")) || null;

// The question on show, while the trainer's window is there.
function liveOf(s, now = Date.now()) {
  if (!s || !s.current || now - s.saidAt > HOST_GONE_MS) return null;
  return s.questions.get(s.current) || null;
}

// The trainer's window shows a question; null: none (only the QR code).
// { key, fileId, label, number, total, title, options: [{ text, image }], correct: [i] }
function show(s, q, now = Date.now()) {
  if (!q) {
    s.current = null;
    return;
  }
  const key = text(q.key, 300);
  const options = (Array.isArray(q.options) ? q.options : [])
    .slice(0, MAX_OPTIONS)
    .map((o) => ({ text: text(o && o.text, 600), image: webUrl(o && o.image) }));
  if (!key || options.length < 2) {
    const err = new Error("A question needs a key and at least two options");
    err.status = 400;
    throw err;
  }
  let e = s.questions.get(key);
  const sameOptions = e && e.options.length === options.length && e.options.every((o, i) => o.text === options[i].text);
  if (!sameOptions) e = { key, votes: options.map(() => 0), voters: new Map(), open: true, revealed: false };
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
  if (!e || e.key !== String(key || "")) return { error: "moved", s };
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

// What a phone (or the trainer's window) shows. `device`: that phone's own vote too.
function stateOf(s, device, now = Date.now()) {
  let here = 0;
  for (const t of s.seen.values()) if (now - t < HERE_MS) here += 1;
  const e = liveOf(s, now);
  return {
    code: s.code,
    here,
    question: e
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

// Votes a question got, for the trainer's Questions list: key -> number.
function tallies(s) {
  const out = {};
  for (const [key, e] of s.questions) out[key] = e.voters.size;
  return out;
}

// The code of the poll whose question on show is from this file, among these
// trainers' polls (the class's own trainers): for its students' viewers.
function codeFor(fileId, owners, now = Date.now()) {
  for (const o of owners || []) {
    const s = sessions.get(byOwner.get(String(o)));
    const e = liveOf(s, now);
    if (e && e.fileId === String(fileId)) return s.code;
  }
  return null;
}

// The file of the question on show (null: none).
const liveFileOf = (s, now = Date.now()) => (liveOf(s, now) || {}).fileId || null;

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

module.exports = { claim, get, show, setFlags, join, vote, stateOf, tallies, codeFor, liveFileOf, sweep, sessions, CODE_RE };
