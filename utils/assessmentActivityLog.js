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
//
// Each entry also keeps the system (browser) it came from and the IP address
// it reached the server from, so a student who opened the test on two or
// three systems shows each system's IP in the log (18 Dec 2026). The page's
// own id for its browser (the lms_device_id cookie, the one-system lock's id)
// is never stored as it is, only a short hash.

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

// ── The system an entry came from ───────────────────────────────────────────
const crypto = require("crypto");

/** The stored id of a system: a short hash of the page's own id, or null. */
function systemKey(rawId) {
  const s = String(rawId ?? "").trim();
  if (!s || s.length > 100) return null;
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
}

/** "Chrome on Windows" from a User-Agent (as the page's getDeviceLabel). */
function labelFromUserAgent(ua) {
  const s = String(ua || "");
  if (!s) return "";
  const browser =
    /Edg\//.test(s) ? "Edge"
    : /OPR\/|Opera/.test(s) ? "Opera"
    : /Firefox\//.test(s) ? "Firefox"
    : /Chrome\//.test(s) ? "Chrome"
    : /Safari\//.test(s) ? "Safari"
    : "Browser";
  const os =
    /Android/.test(s) ? "Android"
    : /iPhone|iPad|iPod/.test(s) ? "iOS"
    : /Windows/.test(s) ? "Windows"
    : /Mac OS X|Macintosh/.test(s) ? "macOS"
    : /CrOS/.test(s) ? "ChromeOS"
    : /Linux/.test(s) ? "Linux"
    : "";
  return os ? `${browser} on ${os}` : browser;
}

/**
 * The IP address a request (or socket) came from: the proxy's
 * x-forwarded-for first hop, else the connection's own address (as the login
 * log reads it). Systems on one network (a lab, one Wi-Fi) share it.
 */
function ipOf(headers, remoteAddress) {
  const fwd = String((headers && (headers["x-forwarded-for"] || headers["x-real-ip"])) || "").split(",")[0].trim();
  let ip = (fwd || String(remoteAddress || "").trim()).replace(/^::ffff:/i, "");
  if (ip === "::1") ip = "127.0.0.1";
  return ip.slice(0, 64);
}

/** What a request says about its system, to spread into record(). */
function systemOf(req) {
  return {
    deviceId: (req && req.body && req.body.deviceId) || undefined,
    userAgent: req && req.headers ? req.headers["user-agent"] : undefined,
    ip: req ? ipOf(req.headers, (req.socket && req.socket.remoteAddress) || req.ip) : undefined,
  };
}

// The system holding the student's test (the one-system lock), for an entry
// whose request didn't say which system sent it (an answer submit, a page
// opened before this shipped). { systemId, systemLabel } or null.
async function lockedSystem(studentId, assessmentId) {
  try {
    const Lock = require("../models/Courses/moduleStructure/ExamDeviceLockModel");
    const lock = await Lock.findOne({ studentId: String(studentId), exerciseId: String(assessmentId) })
      .select("deviceId deviceLabel").lean();
    const id = lock && systemKey(lock.deviceId);
    return id ? { systemId: id, systemLabel: String(lock.deviceLabel || "").slice(0, 80) } : null;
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
  // The camera face check is on for the test but is not running on this
  // student's system (no camera picture, its files blocked). 30 Dec 2026.
  face_check_off:       { category: "security", client: true },
  // Network and connection.
  offline:              { category: "connection", client: true },
  online:               { category: "connection", client: true },
  // Out of the test while it was offline (the Wi-Fi list, the network
  // settings): not a tab switch, noted with how long. 18 Dec 2026.
  left_offline:         { category: "connection", client: true },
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
    systemId: doc.systemId || null,
    systemLabel: doc.systemLabel || "",
    ip: doc.ip || "",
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
    // Worked out by record() / recordClientBatch(), never taken as sent.
    systemId: e.systemId || null,
    systemLabel: e.systemId ? String(e.systemLabel || "").slice(0, 80) : "",
    ip: String(e.ip || "").slice(0, 64),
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
 *            detail?, count?, limit?, seconds?, at?,
 *            deviceId?, deviceLabel?, userAgent?, ip? }
 * The system: `deviceId` (the page's own id; `...systemOf(req)`), else the
 * one holding the test's one-system lock. `deviceId: null` — the server's
 * own doing (a hand-in), from no system.
 */
async function record(entry) {
  try {
    const at = entry && entry.at ? new Date(entry.at) : new Date();
    let sys = { systemId: null, systemLabel: "" };
    if (entry && entry.deviceId !== null) {
      const key = systemKey(entry.deviceId);
      sys = key
        ? { systemId: key, systemLabel: entry.deviceLabel || labelFromUserAgent(entry.userAgent) }
        : (entry.studentId && entry.assessmentId && (await lockedSystem(entry.studentId, entry.assessmentId))) || sys;
    }
    const doc = clean(entry && { ...entry, ...sys }, {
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
 * What the trust report needs beside the counts on the attempt, per student:
 * time out of the test tab, systems used, tries from another system, and a
 * face check that did not run. `startOf`: studentId -> when their attempt
 * began, so an earlier attempt (before an Unlock) is left out.
 */
async function trustSignals(assessmentId, startOf) {
  const out = new Map();
  const at = (id) => {
    if (!out.has(id)) out.set(id, { awaySeconds: 0, systems: 0, blockedSystems: 0, faceCheckOff: "" });
    return out.get(id);
  };
  const started = (id) => { const d = startOf.get(id); return d ? new Date(d).getTime() : null; };
  try {
    const [systems, rows] = await Promise.all([
      Log().aggregate([
        { $match: { assessmentId: String(assessmentId), systemId: { $ne: null } } },
        { $group: { _id: { s: "$studentId", k: "$systemId" }, last: { $max: "$at" } } },
      ]),
      Log().find({ assessmentId: String(assessmentId), type: { $in: ["tab_returned", "blocked_other_system", "face_check_off"] } })
        .select("studentId type seconds detail at").sort({ at: 1 }).lean(),
    ]);
    for (const { _id, last } of systems) {
      const from = started(_id.s);
      if (from != null && new Date(last).getTime() >= from) at(_id.s).systems += 1;
    }
    for (const r of rows) {
      const from = started(r.studentId);
      if (from == null || new Date(r.at).getTime() < from) continue;
      const t = at(r.studentId);
      if (r.type === "tab_returned") t.awaySeconds += Number(r.seconds) || 0;
      else if (r.type === "blocked_other_system") t.blockedSystems += 1;
      else t.faceCheckOff = r.detail || "The face check did not run";
    }
  } catch (e) {
    console.error("[activity-log] trustSignals failed:", e && e.message ? e.message : e);
  }
  return out;
}

/**
 * Store what a test page sent: up to 50 entries of the client types, each
 * with its own id and time. `sentAt` is the page's clock when it sent them:
 * the difference to ours corrects every time (an entry queued while offline
 * keeps when it happened). Each entry's `deviceId` names its system (the
 * label comes from the request's User-Agent, the IP from the request).
 * Resolves to the count stored.
 */
async function recordClientBatch({ assessmentId, studentId, courseId, events, sentAt, userAgent, ip }) {
  const label = labelFromUserAgent(userAgent);
  const now = Date.now();
  const sent = Number(new Date(sentAt).getTime());
  const skew = Number.isFinite(sent) ? now - sent : 0;
  const docs = [];
  for (const e of (Array.isArray(events) ? events : []).slice(0, MAX_BATCH)) {
    const t = Number(new Date(e && e.at).getTime());
    let at = Number.isFinite(t) ? t + skew : now;
    at = Math.min(now, Math.max(now - MAX_BACKDATE_MS, at));
    const key = systemKey(e && e.deviceId);
    const doc = clean(e && { ...e, systemId: key, systemLabel: key ? label : "", ip: ip || "" }, {
      assessmentId, studentId, courseId, source: "client", at: new Date(at),
    });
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
async function readLog({ assessmentId, studentId, systemId, categories, kinds, types, before, limit = 100 }) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const q = { assessmentId: String(assessmentId) };
  if (studentId) q.studentId = String(studentId);
  if (systemId) q.systemId = String(systemId);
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

/**
 * The systems each student used in the assessment, in the order they first
 * appeared: { [studentId]: [{ id, label, ip, firstAt }] } — `ip`: the latest
 * the system came from. The log shows them only for a student with more
 * than one.
 */
async function readSystems({ assessmentId, studentId }) {
  const match = { assessmentId: String(assessmentId), systemId: { $type: "string" } };
  if (studentId) match.studentId = String(studentId);
  const rows = await Log().aggregate([
    { $match: match },
    { $sort: { at: 1, _id: 1 } },
    {
      $group: {
        _id: { s: "$studentId", d: "$systemId" },
        firstAt: { $min: "$at" }, label: { $max: "$systemLabel" }, ip: { $last: "$ip" },
      },
    },
    { $sort: { firstAt: 1, "_id.d": 1 } },
  ]);
  const out = {};
  for (const r of rows) {
    (out[r._id.s] = out[r._id.s] || []).push({ id: r._id.d, label: r.label || "", ip: r.ip || "", firstAt: r.firstAt });
  }
  return out;
}

module.exports = {
  EVENTS, SECURITY_KINDS, record, recordClientBatch, readLog, readSystems, trustSignals, serialise,
  systemKey, systemOf, labelFromUserAgent, ipOf,
};
