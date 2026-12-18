// ─── Assessment activity log ────────────────────────────────────────────────
// Writes the Live Dashboard's Activity log (models/.../AssessmentActivityLog):
// what a student did in a test and what happened to the attempt. The server
// records what it sees itself (start, reopen, instructions ticked, question
// submitted, finish, hand-in, tab switches, security tries, lost connection);
// the test page sends what only it knows (Start clicked, network off and on,
// back in the tab or in fullscreen, the page closed) through
// POST /api/assessment/activity-log, queued while the page is offline.
//
// Every write is best effort: logging never fails or slows the request it
// rides on. Each entry is also sent at once to the trainers watching the
// assessment ("dashboard:activity"), so an open log grows live.

let _model = null;
function Log() {
  if (!_model) _model = require("../models/Courses/moduleStructure/AssessmentActivityLogModel");
  return _model;
}
let _socket = null;
function io() {
  try {
    if (!_socket) _socket = require("./socket");
    return _socket.getIO ? _socket.getIO() : null;
  } catch {
    return null;
  }
}

// type → category. The client may only send the types marked `client`.
const EVENTS = {
  // The test's own steps.
  start_clicked:        { category: "flow", client: true },  // Start Assessment on the list
  instructions_ack:     { category: "flow" },                // ticked "I've read the instructions"
  start_confirmed:      { category: "flow", client: true },  // Start on the instructions page
  attempt_started:      { category: "flow" },
  attempt_resumed:      { category: "flow" },
  blocked_other_system: { category: "flow" },
  question_opened:      { category: "flow" },
  question_submitted:   { category: "flow" },
  run_code:             { category: "flow", client: true },
  test_finished:        { category: "flow" },
  handed_in:            { category: "flow" },                // the server handed it in
  page_closed:          { category: "flow", client: true },
  // Security settings.
  tab_switch:           { category: "security" },
  tab_returned:         { category: "security", client: true },
  violation:            { category: "security" },
  fullscreen_entered:   { category: "security", client: true },
  // Network and connection.
  offline:              { category: "connection", client: true },
  online:               { category: "connection", client: true },
  connection_lost:      { category: "connection" },
  connection_back:      { category: "connection" },
};

const SECURITY_KINDS = new Set([
  "tabSwitch", "copyPaste", "devTools", "print", "refresh", "screenshot",
  "backNavigation", "fullscreenExit", "multipleFaces", "noFace",
]);

const MAX_BATCH = 50;
const MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000;

const str = (v, max = 120) => (v == null || v === "" ? null : String(v).slice(0, max));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 1e7) : null;
};

/** One stored entry, as the dashboard reads it. */
function serialise(doc) {
  return {
    id: String(doc._id),
    studentId: doc.studentId,
    type: doc.type,
    category: doc.category,
    kind: doc.kind || null,
    questionId: doc.questionId || null,
    detail: doc.detail || "",
    count: doc.count ?? null,
    limit: doc.limit ?? null,
    seconds: doc.seconds ?? null,
    source: doc.source,
    at: doc.at,
  };
}

// The fields of an entry, or null for one that can't be stored.
function clean(e, { assessmentId, studentId, courseId, source, at }) {
  const meta = EVENTS[e && e.type];
  if (!meta || !assessmentId || !studentId) return null;
  if (source === "client" && !meta.client) return null;
  const kind = e.kind && SECURITY_KINDS.has(String(e.kind)) ? String(e.kind) : null;
  if (e.type === "violation" && !kind) return null;
  return {
    assessmentId: String(assessmentId),
    studentId: String(studentId),
    courseId: str(courseId || e.courseId, 64),
    type: e.type,
    category: meta.category,
    kind: kind || (e.type === "tab_switch" || e.type === "tab_returned" ? "tabSwitch"
      : e.type === "fullscreen_entered" ? "fullscreenExit" : null),
    questionId: str(e.questionId, 64),
    detail: String(e.detail || "").slice(0, 300),
    count: num(e.count),
    limit: num(e.limit),
    seconds: num(e.seconds),
    source,
    at,
    ...(source === "client" && e.id ? { clientEventId: String(e.id).slice(0, 80) } : {}),
  };
}

function broadcast(docs) {
  const socket = io();
  if (!socket) return;
  for (const d of docs) {
    try {
      socket.to(`assessment_${d.assessmentId}_teachers`).emit("dashboard:activity", serialise(d));
    } catch { /* the log still has it */ }
  }
}

/**
 * Record what the server saw. Never throws; resolves to the entry or null.
 * `entry`: { assessmentId, studentId, courseId?, type, kind?, questionId?,
 *            detail?, count?, limit?, seconds?, at? }
 */
async function record(entry) {
  try {
    const at = entry && entry.at ? new Date(entry.at) : new Date();
    const doc = clean(entry, {
      assessmentId: entry && entry.assessmentId,
      studentId: entry && entry.studentId,
      courseId: entry && entry.courseId,
      source: "server",
      at: Number.isFinite(at.getTime()) ? at : new Date(),
    });
    if (!doc) return null;
    const saved = await Log().create(doc);
    broadcast([saved]);
    return saved;
  } catch (e) {
    console.error("[activity-log] record failed:", e && e.message ? e.message : e);
    return null;
  }
}

/**
 * Store what a test page sent: up to 50 entries of the client types, each
 * with its own id and time. `sentAt` is the page's clock when it sent them:
 * the difference to ours corrects every time (an entry queued while offline
 * keeps when it happened). Resolves to the count stored.
 */
async function recordClientBatch({ assessmentId, studentId, courseId, events, sentAt }) {
  const now = Date.now();
  const sent = Number(new Date(sentAt).getTime());
  const skew = Number.isFinite(sent) ? now - sent : 0;
  const docs = [];
  for (const e of (Array.isArray(events) ? events : []).slice(0, MAX_BATCH)) {
    const t = Number(new Date(e && e.at).getTime());
    let at = Number.isFinite(t) ? t + skew : now;
    at = Math.min(now, Math.max(now - MAX_BACKDATE_MS, at));
    const doc = clean(e, { assessmentId, studentId, courseId, source: "client", at: new Date(at) });
    if (doc) docs.push(doc);
  }
  if (!docs.length) return 0;
  let saved = [];
  try {
    saved = await Log().insertMany(docs, { ordered: false });
  } catch (e) {
    // Entries already stored by an earlier send of the same queue: the rest
    // went in.
    saved = (e && (e.insertedDocs || (e.result && e.result.insertedDocs))) || [];
    if (!e || (e.code !== 11000 && !(e.writeErrors || []).every((w) => (w.code || (w.err && w.err.code)) === 11000))) {
      console.error("[activity-log] client batch failed:", e && e.message ? e.message : e);
    }
  }
  broadcast(saved);
  return saved.length;
}

/**
 * A page of the log, newest first. `before`: an entry's id the page ends
 * after (the last one shown). Resolves to { events, hasMore }.
 */
async function readLog({ assessmentId, studentId, categories, kinds, types, before, limit = 100 }) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const q = { assessmentId: String(assessmentId) };
  if (studentId) q.studentId = String(studentId);
  const or = [];
  if (categories && categories.length) or.push({ category: { $in: categories } });
  if (kinds && kinds.length) or.push({ kind: { $in: kinds } });
  if (types && types.length) or.push({ type: { $in: types } });
  if (or.length) q.$or = or;
  if (before) {
    const last = await Log().findById(before).select("at").lean().catch(() => null);
    if (last) {
      const cursor = [{ at: { $lt: last.at } }, { at: last.at, _id: { $lt: last._id } }];
      if (q.$or) { q.$and = [{ $or: q.$or }, { $or: cursor }]; delete q.$or; } else q.$or = cursor;
    }
  }
  const rows = await Log().find(q).sort({ at: -1, _id: -1 }).limit(lim + 1).lean();
  return { events: rows.slice(0, lim).map(serialise), hasMore: rows.length > lim };
}

module.exports = { EVENTS, SECURITY_KINDS, record, recordClientBatch, readLog, serialise };
