// ─── Student View ───────────────────────────────────────────────────────────
// A staff user opens the student screens to check what they made, before the
// students get it. Everything works as it does for a student (open, answer,
// upload, run, submit), and NOTHING is stored.
//
// The page marks its requests with `X-Student-View: 1` (Client
// lib/studentView.ts). The mark can only take away, never give: it is honoured
// for a signed-in user whose role is not student, checked here against the
// database on every request, and refused (403) for a student. So it is no way
// around a test's start time, attempt limit or lock.
//
// A marked request runs inside an AsyncLocalStorage context, and while it runs:
//   • MongoDB: no write leaves the process. The real controllers run and get
//     the reply a successful write would have given.
//   • Reads: the staff user's own student-side records (answers, attempts,
//     drafts, locks, feedback given) read as empty, so nothing left from an
//     earlier check blocks the next one. The feedback forms outside their
//     dates read as open.
//   • Files, mail, WhatsApp and socket messages to other users are not sent.
//   • Requests that change something run their controller only when listed in
//     RUN_FOR_REAL; the others get a success reply and run nothing.
//
// Mounted in server.js right before the routes; sockets in attachSocket().

const { AsyncLocalStorage } = require("async_hooks");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const config = require("config");

const HEADER = "x-student-view";
const NOT_SAVED = "Student View: nothing is saved";

const als = new AsyncLocalStorage();
const current = () => als.getStore() || null;
/** True while a Student View request is being served. */
const isStudentView = () => !!als.getStore();

// ── Requests ────────────────────────────────────────────────────────────────

// The login itself: never part of the preview.
const SESSION_PATHS = /^\/(user\/(login|verify-token|refresh-token)|logout|logout-all|api\/payload-key)\/?$/;
// A course file turned into pictures / PDF for viewing: the same conversion
// opening the file anywhere else makes and keeps. It holds nothing of the viewer.
const FILE_VIEW_PATHS = /^\/api\/(ppt\/convert|ppt\/convert-show|doc\/pdf)\/?$/;

// Writes whose controller runs, under the guards, because the page shows
// what it answers (the judge's result, the clock, the submit reply).
const RUN_FOR_REAL = [
  /^\/courses\/answers\/(submit|submit-multiple-files)\/?$/,
  /^\/courses\/attempt\/(start|current-question|heartbeat)\/?$/,
  /^\/api\/run\/(piston|judge)\/?$/,
  /^\/api\/db\/(run|start)\/?$/,
  /^\/ai\/code-review\/?$/,
  /^\/slide-exercises\/item\/[^/]+\/(judge|attempt)\/?$/,
  /^\/student\/submit\/feedback\/[^/]+\/?$/,
  /^\/api\/extract-doc\//,
  /^\/api\/video\/extract-audio\/?$/,
];

const newId = () => String(new mongoose.Types.ObjectId());
const bodyOf = (req) => (req.body && typeof req.body === "object" ? req.body : {});

const closedAttempt = (req, ctx, status, reason) => {
  const now = new Date().toISOString();
  return {
    id: newId(),
    exerciseId: String(bodyOf(req).exerciseId || ""),
    studentId: ctx.userId,
    startedAt: now,
    lastSubmittedAt: status === "active" ? null : now,
    totalDurationSeconds: null,
    remainingSeconds: null,
    elapsedSeconds: 0,
    serverExpiresAt: null,
    status,
    terminationReason: reason,
    currentQuestionId: null,
    submittedAt: status === "active" ? null : now,
    resumeState: "active",
    resumeRequestedAt: null,
    resumeApprovedAt: null,
    tabSwitchCount: 0,
  };
};

// A file "uploaded" in Student View: its real name and type, and a link that
// names it but was never stored.
const uploadedFile = (req) => {
  const files = Object.values(req.files || {}).flat();
  const file = files[0] || {};
  const { publicUrlFor } = require("./storage");
  return {
    name: file.name || "file",
    mimeType: file.mimetype || "application/octet-stream",
    size: file.size || 0,
    url: publicUrlFor(`student-view-not-saved/${file.name || "file"}`),
  };
};

const noteOf = (req, id) => ({
  tags: [], isPinned: false, color: "#ffffff",
  ...bodyOf(req),
  _id: id || newId(),
  lastEdited: new Date().toISOString(),
});

// The replies of the writes that do not run, where the page reads more than
// "it worked".
const REPLIES = [
  [/^\/courses\/attempt\/submit\/?$/, (req, ctx) => ({
    attempt: closedAttempt(req, ctx, "submitted", bodyOf(req).terminationReason === "timer" ? "timer" : "submit"),
    serverNow: new Date(),
  })],
  [/^\/courses\/attempt\/request-resume\/?$/, (req, ctx) => ({ attempt: closedAttempt(req, ctx, "active", null), alreadyApproved: true })],
  [/^\/(upload\/question-file|upload\/question-image|storage\/upload-recording)\/?$/, (req) => uploadedFile(req)],
  [/^\/api\/code-files\/?$/, (req) => ({
    date: require("../services/codeFileStore").todayKey(),
    saved: (Array.isArray(bodyOf(req).files) ? bodyOf(req).files : []).map((f) => ({ path: f?.path })),
    skipped: [],
  })],
  [/^\/draft\/save\/?$/, (req) => ({ draft: { files: [], folders: [], ...bodyOf(req) } })],
  [/^\/create\/notes\/?$/, (req) => ({ data: noteOf(req) })],
  [/^\/(update|toggle-pin)\/notes\/([^/]+)\/?$/, (req, _ctx, m) => ({ data: noteOf(req, m[2]) })],
  [/^\/api\/chat\/sessions\/?$/, () => ({ data: { sessionId: newId(), messages: [], messageCount: 0 } })],
  [/^\/api\/chat\/sessions\/([^/]+)\/messages\/?$/, (req, _ctx, m) => ({
    data: { sessionId: m[1], message: { ...bodyOf(req), timestamp: new Date() } },
  })],
  [/^\/api\/assessment\/acknowledge\/?$/, () => ({ acknowledgedAt: new Date(), present: false })],
];

const standInReply = (req, ctx) => {
  const base = { success: true, studentView: true, message: NOT_SAVED };
  for (const [path, build] of REPLIES) {
    const m = path.exec(req.path);
    if (m) return { ...base, ...build(req, ctx, m) };
  }
  return base;
};

const refuse = (res, status, value) => res.status(status).json({
  success: false, code: "STUDENT_VIEW_REFUSED", message: [{ key: "error", value }],
});

async function signedInUser(req) {
  const token = String(req.headers.authorization || "").split(" ")[1];
  if (!token) return null;
  const Token = require("../models/tokenModal");
  if (!(await Token.findOne({ token }).select("_id").lean())) return null;
  let id;
  try { id = jwt.verify(token, config.get("JWT_TOKEN_KEY")).id; } catch { return null; }
  return require("../models/UserModel").findById(id).select("role institution").lean();
}

// The courses a Student View may open: the user's own institution's, and for
// those who teach batches only the courses they are on the roster of. The
// request names a course in its path, query or body; an id that is no course
// (a topic, an exercise) is not this check's business.
const OBJECT_ID = /^[a-f\d]{24}$/i;
async function courseRefused(req, user) {
  const ids = new Set([
    ...req.path.split("/"), req.query.courseId, bodyOf(req).courseId,
  ].map((v) => String(v || "")).filter((v) => OBJECT_ID.test(v)));
  if (!ids.size) return false;
  const CourseStructure = require("../models/Courses/courseStructureModal");
  const courses = await CourseStructure.find({ _id: { $in: [...ids] } })
    .select("institution batchAndParticipants.users.user batchAndParticipants.users.status").lean();
  if (!courses.length) return false;
  const { roleNameOf, isTrainerRoleName } = require("./courseVisibility");
  const teaches = isTrainerRoleName(await roleNameOf(user));
  const me = String(user._id);
  return courses.some((course) => {
    if (!user.institution || String(course.institution || "") !== String(user.institution)) return true;
    if (!teaches) return false;
    return !(course.batchAndParticipants || []).some((b) => (b?.users || []).some((u) =>
      String(u?.user || "") === me && !["suspended", "dropped"].includes(String(u?.status || "").toLowerCase())));
  });
}

async function studentViewRequests(req, res, next) {
  if (String(req.headers[HEADER] || "") !== "1") return next();
  if (SESSION_PATHS.test(req.path) || FILE_VIEW_PATHS.test(req.path)) return next();
  let ctx;
  try {
    // A call that names nobody (the workspace and progress routes take no
    // token) can still never store anything; what it reads is what it reads
    // without the mark.
    if (!req.headers.authorization) {
      return ["GET", "HEAD", "OPTIONS"].includes(req.method) ? next() : res.json(standInReply(req, { userId: "" }));
    }
    const user = await signedInUser(req);
    if (!user) return res.status(401).json({ message: [{ key: "error", value: "User is not logged in" }] });
    const { isStaffUser } = require("./staffAccess");
    if (!(await isStaffUser(user))) return refuse(res, 403, "Student View is for staff only");
    if (await courseRefused(req, user)) return refuse(res, 403, "This course is not allocated to you");
    ctx = {
      userId: String(user._id),
      submitsFeedback: /^\/student\/submit\/feedback\//.test(req.path),
    };
  } catch (err) {
    // Not certain it is a staff preview: nothing runs, so nothing is stored.
    console.error("[student-view]", err.message);
    return res.status(500).json({ success: false, message: "Student View is unavailable. Try again." });
  }
  const reads = ["GET", "HEAD", "OPTIONS"].includes(req.method);
  if (!reads && !RUN_FOR_REAL.some((p) => p.test(req.path))) return res.json(standInReply(req, ctx));
  return als.run(ctx, () => next());
}

// ── MongoDB ─────────────────────────────────────────────────────────────────

// Records a user leaves as a student. In Student View these start empty.
const STUDENT_RECORDS = [
  "ExamSession", "ExamDeviceLock", "StudentQuestionActivity", "QuestionDraft", "StudentWorkspace",
  "SlideExerciseAttempt", "RetestRequest", "AssessmentAcknowledgement", "AssessmentActivityLog",
  "ScreenViolation", "ProctorMessage",
];
const collectionNames = (models) =>
  models.map((name) => mongoose.models[name]?.collection?.name).filter(Boolean);
const isStudentRecords = (name) => collectionNames(STUDENT_RECORDS).includes(name);
const isCollectionOf = (name, model) => name === mongoose.models[model]?.collection?.name;

const NOTHING = { _id: { $in: [] } };

/** A stored document as Student View reads it. */
function asSeen(collection, doc, ctx) {
  if (!doc || typeof doc !== "object") return doc;
  if (isCollectionOf(collection, "LMS-User") && String(doc._id) === ctx.userId) {
    // `courses` holds only what the user did as a student: answers, progress.
    return Array.isArray(doc.courses) ? { ...doc, courses: [] } : doc;
  }
  if (isCollectionOf(collection, "Feedback")) {
    const out = { ...doc };
    if (Array.isArray(out.studentResponses)) out.studentResponses = [];
    const now = Date.now();
    const early = out.startDate && new Date(out.startDate).getTime() > now;
    const over = out.endDate && new Date(out.endDate).getTime() <= now;
    if ((early || over) && out.isDraft !== true) {
      out.isActive = true;
      out.isPublished = true;
      // The dates stay on screen; only handing the form in ignores them.
      if (ctx.submitsFeedback) { out.startDate = new Date(now - 60000); out.endDate = null; }
    }
    return out;
  }
  return doc;
}

const isPlain = (v) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype && !Buffer.isBuffer(v);
function setPath(doc, path, change) {
  const keys = path.split(".");
  const last = keys.pop();
  let at = doc;
  for (const k of keys) {
    if (k.startsWith("$")) return; // a positional path: left as it is
    if (at[k] == null || typeof at[k] !== "object") at[k] = {};
    at = at[k];
  }
  if (!last.startsWith("$")) at[last] = change(at[last]);
}
/** The document an update would have left, for a findOneAndUpdate's reply. */
function afterUpdate(doc, update, inserting) {
  const out = { ...doc };
  if (Array.isArray(update) || !update) return out;
  const each = (v) => (isPlain(v) && Array.isArray(v.$each) ? v.$each : [v]);
  for (const [op, fields] of Object.entries(update)) {
    if (!op.startsWith("$")) { out[op] = fields; continue; }
    for (const [path, value] of Object.entries(fields || {})) {
      if (op === "$set" || (op === "$setOnInsert" && inserting)) setPath(out, path, () => value);
      else if (op === "$unset") setPath(out, path, () => undefined);
      else if (op === "$inc") setPath(out, path, (v) => (Number(v) || 0) + Number(value));
      else if (op === "$push" || op === "$addToSet") setPath(out, path, (v) => [...(Array.isArray(v) ? v : []), ...each(value)]);
      else if (op === "$max") setPath(out, path, (v) => (v == null || v < value ? value : v));
      else if (op === "$min") setPath(out, path, (v) => (v == null || v > value ? value : v));
    }
  }
  return out;
}

const written = (n) => ({
  acknowledged: true, matchedCount: n, modifiedCount: n, upsertedCount: 0, upsertedId: null, deletedCount: n,
});

// What each write answers instead of reaching the database.
const PRETEND = {
  insertOne: async (_c, [doc]) => ({ acknowledged: true, insertedId: doc?._id }),
  insertMany: async (_c, [docs = []]) => ({
    acknowledged: true, insertedCount: docs.length, insertedIds: Object.fromEntries(docs.map((d, i) => [i, d?._id])),
  }),
  updateOne: async () => written(1),
  updateMany: async () => written(1),
  replaceOne: async () => written(1),
  deleteOne: async () => written(1),
  deleteMany: async () => written(1),
  bulkWrite: async (_c, [ops = []]) => ({
    ...written(ops.length), ok: 1, insertedCount: 0, insertedIds: {}, upsertedIds: {},
    getWriteErrors: () => [], hasWriteErrors: () => false,
  }),
  findOneAndUpdate: async (coll, args) => {
    const [filter, update, options = {}] = args;
    const found = await coll.findOne(filter || {}, { projection: options.projection, sort: options.sort });
    let after = null;
    if (found) after = afterUpdate(found, update, false);
    else if (options.upsert) {
      const seed = { _id: new mongoose.Types.ObjectId() };
      for (const [k, v] of Object.entries(filter || {})) {
        if (k.startsWith("$") || (isPlain(v) && Object.keys(v).some((x) => x.startsWith("$")))) continue;
        setPath(seed, k, () => v);
      }
      after = afterUpdate(seed, update, true);
    }
    const wantsNew = options.returnDocument === "after" || options.returnOriginal === false;
    const value = wantsNew ? after : found;
    return options.includeResultMetadata === false
      ? value
      : { value, ok: 1, lastErrorObject: { n: after ? 1 : 0, updatedExisting: !!found } };
  },
  findOneAndDelete: async (coll, [filter, options = {}]) => {
    const value = await coll.findOne(filter || {}, { projection: options.projection, sort: options.sort });
    return options.includeResultMetadata === false ? value : { value, ok: 1, lastErrorObject: { n: value ? 1 : 0 } };
  },
};
PRETEND.findOneAndReplace = (coll, args) => PRETEND.findOneAndUpdate(coll, args);
// Never used by a student screen; nothing sensible to pretend.
const FORBIDDEN = ["drop", "rename", "dropIndex", "dropIndexes", "initializeOrderedBulkOp", "initializeUnorderedBulkOp"];

const blocked = () => Object.assign(new Error(NOT_SAVED), { code: "STUDENT_VIEW" });

const nameOf = (coll) => coll.name || coll.collectionName;
const mapCursor = (cursor, fn) => {
  if (!cursor) return cursor;
  if (typeof cursor.then === "function") return cursor.then((c) => mapCursor(c, fn)); // still connecting
  return typeof cursor.map === "function" ? cursor.map(fn) : cursor;
};

function guardCollection(proto) {
  const wrap = (method, make) => {
    const original = proto[method];
    if (typeof original !== "function" || original.studentViewGuard) return;
    const guarded = make(original);
    guarded.studentViewGuard = true;
    proto[method] = guarded;
  };

  for (const [method, pretend] of Object.entries(PRETEND)) {
    wrap(method, (original) => function (...args) {
      if (!isStudentView()) return original.apply(this, args);
      const callback = typeof args[args.length - 1] === "function" ? args.pop() : null;
      const reply = pretend(this, args);
      if (!callback) return reply;
      reply.then((r) => callback(null, r), (e) => callback(e));
      return undefined;
    });
  }
  for (const method of FORBIDDEN) {
    wrap(method, (original) => function (...args) {
      if (isStudentView()) throw blocked();
      return original.apply(this, args);
    });
  }
  // Indexes are the server's own business (mongoose builds them once, whoever
  // happens to be the first to ask): never dropped, never guarded.

  wrap("findOne", (original) => function (filter, ...rest) {
    const ctx = current();
    if (!ctx) return original.call(this, filter, ...rest);
    const name = nameOf(this);
    const callback = typeof rest[rest.length - 1] === "function" ? rest.pop() : null;
    const reply = isStudentRecords(name)
      ? Promise.resolve(null)
      : Promise.resolve(original.call(this, filter, ...rest)).then((doc) => asSeen(name, doc, ctx));
    if (!callback) return reply;
    reply.then((d) => callback(null, d), (e) => callback(e));
    return undefined;
  });
  wrap("find", (original) => function (filter, ...rest) {
    const ctx = current();
    if (!ctx) return original.call(this, filter, ...rest);
    const name = nameOf(this);
    if (isStudentRecords(name)) return original.call(this, NOTHING, ...rest);
    const cursor = original.call(this, filter, ...rest);
    return isCollectionOf(name, "LMS-User") || isCollectionOf(name, "Feedback")
      ? mapCursor(cursor, (doc) => asSeen(name, doc, ctx))
      : cursor;
  });
  for (const method of ["countDocuments", "distinct", "count"]) {
    wrap(method, (original) => function (...args) {
      if (!isStudentView() || !isStudentRecords(nameOf(this))) return original.apply(this, args);
      return Promise.resolve(method === "distinct" ? [] : 0);
    });
  }
  wrap("aggregate", (original) => function (pipeline, ...rest) {
    if (!isStudentView()) return original.call(this, pipeline, ...rest);
    const stages = Array.isArray(pipeline) ? pipeline : [];
    if (stages.some((s) => s && (s.$out || s.$merge))) throw blocked();
    return original.call(this, isStudentRecords(nameOf(this)) ? [{ $match: NOTHING }, ...stages] : pipeline, ...rest);
  });
}

// ── Files, mail, messages ───────────────────────────────────────────────────

const replace = (target, key, make) => {
  const original = target[key];
  if (typeof original === "function") target[key] = make(original);
};

// Callers take these functions by name (`const { sendEmail } = require(…)`), so
// this must run before they load: server.js requires this file before the routes.
function guardOutputs() {
  const storageModule = require("./storage");
  const from = storageModule.storage.from;
  storageModule.storage.from = (...args) => {
    const api = from(...args);
    if (!isStudentView()) return api;
    const pathReply = (p) => ({ data: { path: storageModule.sanitizePath(p), publicUrl: storageModule.publicUrlFor(p) }, error: null });
    return {
      ...api,
      upload: async (p) => pathReply(p),
      copy: async (_from, to) => pathReply(to),
      remove: async (paths) => ({ data: [].concat(paths).filter(Boolean).map((p) => ({ path: p, result: "ok" })), error: null }),
    };
  };
  const files = require("../services/codeFileStore");
  replace(files, "replaceFiles", (original) => async (...args) => (isStudentView() ? [] : original(...args)));
  // The staff user's own program files of today are not the preview's.
  replace(files, "listFiles", (original) => async (...args) => (isStudentView() ? [] : original(...args)));

  const mail = require("./sendEmail");
  const whatsapp = require("./sendWhatsApp");
  const unsent = (original) => async (...args) =>
    (isStudentView() ? { success: false, skipped: true, error: NOT_SAVED } : original(...args));
  replace(mail, "sendEmail", unsent);
  replace(whatsapp, "sendWhatsApp", unsent);
}

// ── Sockets ─────────────────────────────────────────────────────────────────

// What a Student View page may send: running its code. The rest (joined,
// question changed, tab switch, violation, screen, messages, poll votes) would
// put the staff user on a trainer's Live Dashboard as if they were a student.
const SOCKET_ALLOWED = /^(compiler:|join-user-room$)/;

function attachSocket(io) {
  const adapter = io.of("/").adapter;
  for (const method of ["broadcast", "broadcastWithAck"]) {
    replace(adapter, method, (original) => function (...args) {
      if (isStudentView()) return undefined;
      return original.apply(this, args);
    });
  }
  // After server.js's own io.use(), which sets socket.userId from the token.
  io.use(async (socket, next) => {
    try {
      if (String(socket.handshake.auth?.studentView || "") !== "1" || !socket.userId) return next();
      const user = await require("../models/UserModel").findById(socket.userId).select("role").lean();
      // A student's mark counts for nothing: their events are watched as usual.
      if (!user || !(await require("./staffAccess").isStaffUser(user))) return next();
      socket.studentView = true;
      socket.use((packet, pass) => {
        if (SOCKET_ALLOWED.test(String(packet[0]))) return pass();
        const ack = packet[packet.length - 1];
        if (typeof ack === "function") ack({ ok: true, success: true, studentView: true });
        return undefined; // dropped
      });
      return next();
    } catch (err) {
      console.error("[student-view] socket:", err.message);
      return next(new Error("Student View is unavailable"));
    }
  });
}

guardCollection(mongoose.Collection.prototype);
guardCollection(mongoose.mongo.Collection.prototype);
guardOutputs();

module.exports = { studentViewRequests, attachSocket, isStudentView, HEADER };
