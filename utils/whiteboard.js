// ─── Whiteboard: the trainer's drawing on a PPT / PDF ───────────────────────
// Course Setup › Resource Type › PPT / PDF › Whiteboard. What a trainer writes
// on a slide or page (pen, highlighter, shapes, text) and on blank boards,
// kept for as long as the class lasts, so a student who joins late gets all of
// it. Who may draw and who sees whose board: whiteboardController.js.
//
// Kept in memory, like Strict mode (strictMode.js): there is one server
// process, and an open viewer sends its drawing again after a restart. Only a
// drawing the trainer chose to Save goes to the database, for the next session
// (models/Courses/WhiteboardModel.js).

// Closed (or silent) this long, the drawing is thrown away. Until then a
// trainer who opens the file again goes on with it.
const KEEP_MS = 30 * 60 * 1000;

// More than a class ever draws; against a broken or hostile client.
const MAX_PAGES = 600;
const MAX_ITEMS = 3000; // on one page
const MAX_POINTS = 8000; // numbers in one stroke
const MAX_NUMBERS = 1500000; // on the whole board
const MAX_TEXT = 1000;
const MAX_BOARDS = 30;

const TYPES = ["pen", "hl", "line", "arrow", "rect", "oval", "text"];
// p12 = slide / page 12, w2 = blank board 2
const PAGE = /^[pw][1-9]\d{0,3}$/;
const ID = /^[\w-]{1,32}$/;

// `${courseId}:${fileId}` -> Map<trainer's user id, board>
const files = new Map();

const newBoard = (userId, groups) => ({
  userId,
  groups, // batches they teach; null = all (an admin)
  epoch: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  rev: 0, // changes so far: a viewer that counted the same has everything
  pages: new Map(), // page -> Map<item id, item>
  numbers: 0,
  shown: false, // the toolbar is open: the students see it
  board: 0, // the blank board on show, 0 = the file
  boards: 0, // how many blank boards there are
  place: null, // the slide / page the trainer is on
  activeAt: Date.now(),
  sockets: new Set(),
  closedAt: 0,
  saved: false, // a drawing of theirs on this file is stored
  changes: 0, // to the drawing itself
  savedAt: 0, // `changes` when it was last the same as what is stored
});

const pointsOf = (list, room) => {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const n of list.slice(0, room)) {
    if (typeof n !== "number" || !Number.isFinite(n)) return null;
    out.push(Math.round(Math.max(-5000, Math.min(20000, n)) * 10) / 10);
  }
  if (out.length % 2) out.pop();
  return out;
};

// Only what a drawing is made of gets through to the students.
const cleanItem = (raw) => {
  if (!raw || !ID.test(raw.id) || !TYPES.includes(raw.t) || !/^#[0-9a-f]{6}$/i.test(raw.c)) return null;
  const w = Number(raw.w), z = Number(raw.z);
  const p = pointsOf(raw.p, MAX_POINTS);
  if (!(w > 0 && w <= 200) || !Number.isFinite(z) || !p || p.length < 2) return null;
  const item = { id: raw.id, t: raw.t, c: raw.c, w, z, p };
  if (raw.t === "text") {
    if (typeof raw.s !== "string" || !raw.s.trim()) return null;
    item.s = raw.s.slice(0, MAX_TEXT);
  }
  return item;
};

const drop = (b, page, id) => {
  const items = b.pages.get(page);
  const it = items?.get(id);
  if (!it) return;
  b.numbers -= it.p.length;
  items.delete(id);
  if (!items.size) b.pages.delete(page);
};

const put = (b, page, item) => {
  drop(b, page, item.id);
  let items = b.pages.get(page);
  if (!items) {
    if (b.pages.size >= MAX_PAGES) return false;
    b.pages.set(page, (items = new Map()));
  }
  if (items.size >= MAX_ITEMS || b.numbers + item.p.length > MAX_NUMBERS) return false;
  items.set(item.id, item);
  b.numbers += item.p.length;
  return true;
};

// One change by the trainer. Returns it as the students should get it, or null
// when there is nothing in it. It counts (rev) either way, as the viewer that
// sent it counted it.
//   { a: "put",  page, items }           new or changed items
//   { a: "more", page, id, p }           a stroke goes on
//   { a: "del",  page, ids }
//   { a: "view", shown, board, boards, place }
//   { a: "reset" }                       the viewer sends everything again
function apply(b, op, now = Date.now()) {
  b.rev += 1;
  b.activeAt = now;
  if (!op || typeof op !== "object") return null;
  if (op.a !== "view") b.changes += 1;
  if (op.a === "reset") {
    b.pages.clear();
    b.numbers = 0;
    return { a: "reset" };
  }
  if (op.a === "view") {
    const n = (v) => Math.max(0, Math.min(MAX_BOARDS, Math.floor(Number(v)) || 0));
    b.shown = op.shown === true;
    b.boards = n(op.boards);
    b.board = Math.min(n(op.board), b.boards);
    b.place = PAGE.test(op.place) ? op.place : null;
    return { a: "view", ...viewOf(b) };
  }
  if (!PAGE.test(op.page)) return null;
  if (op.a === "put") {
    const items = (Array.isArray(op.items) ? op.items.slice(0, MAX_ITEMS) : []).map(cleanItem).filter((i) => i && put(b, op.page, i));
    return items.length ? { a: "put", page: op.page, items } : null;
  }
  if (op.a === "more") {
    const it = b.pages.get(op.page)?.get(op.id);
    const p = it && pointsOf(op.p, Math.min(MAX_POINTS - it.p.length, MAX_NUMBERS - b.numbers));
    if (!p || !p.length) return null;
    it.p.push(...p);
    b.numbers += p.length;
    return { a: "more", page: op.page, id: it.id, p };
  }
  if (op.a === "del") {
    const ids = (Array.isArray(op.ids) ? op.ids : []).filter((id) => b.pages.get(op.page)?.has(id));
    ids.forEach((id) => drop(b, op.page, id));
    return ids.length ? { a: "del", page: op.page, ids } : null;
  }
  return null;
}

const viewOf = (b) => ({ shown: b.shown, board: b.board, boards: b.boards, place: b.place });

const stateOf = (b) => ({
  epoch: b.epoch,
  rev: b.rev,
  view: viewOf(b),
  pages: Object.fromEntries([...b.pages].map(([page, items]) => [page, [...items.values()]])),
});

// A trainer's viewer has the file open.
function open(key, userId, groups, socketId) {
  let boards = files.get(key);
  if (!boards) files.set(key, (boards = new Map()));
  let b = boards.get(String(userId));
  if (!b) boards.set(String(userId), (b = newBoard(String(userId), null)));
  b.groups = groups && groups.length ? groups.map(String) : null;
  b.sockets.add(socketId);
  b.closedAt = 0;
  return b;
}

function close(b, socketId, now = Date.now()) {
  if (!b.sockets.delete(socketId) || b.sockets.size) return;
  b.closedAt = now;
}

const has = (key, userId) => !!files.get(key)?.has(String(userId));

// The drawing goes on from what was saved in an earlier session.
function fill(b, kept) {
  for (const [page, items] of Object.entries(kept.pages || {})) {
    if (PAGE.test(page)) for (const raw of items) { const it = cleanItem(raw); if (it) put(b, page, it); }
  }
  b.boards = Math.max(b.boards, Math.min(MAX_BOARDS, kept.boards || 0));
  b.saved = true;
}
const unsaved = (b) => b.changes !== b.savedAt;

// Whose board the students on `groups` (batch ids; none = any) see: a trainer
// of their batch before an admin who has the file open too, and of two the one
// who drew last. A board whose viewer is gone counts for `graceMs` more: a
// dropped connection comes back in seconds.
function boardFor(key, groups, graceMs = 0, now = Date.now()) {
  const here = [...(files.get(key)?.values() || [])].filter((b) =>
    b.shown && (b.sockets.size || now - b.closedAt < graceMs) &&
    (!b.groups || !groups || !groups.length || b.groups.some((g) => groups.includes(g))));
  return here.sort((a, b) => !!b.groups - !!a.groups || b.activeAt - a.activeAt)[0] || null;
}

function sweep(now = Date.now()) {
  for (const [key, boards] of files) {
    for (const [id, b] of boards) if (!b.sockets.size && now - b.closedAt > KEEP_MS) boards.delete(id);
    if (!boards.size) files.delete(key);
  }
}

module.exports = { has, fill, unsaved, open, close, apply, stateOf, boardFor, sweep, files, KEEP_MS };
