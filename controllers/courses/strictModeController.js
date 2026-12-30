const mongoose = require("mongoose");
const CourseStructure = require("../../models/Courses/courseStructureModal");
const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const strict = require("../../utils/strictMode");
const StrictPlace = require("../../models/Courses/StrictPlaceModel");

// Strict mode (see utils/strictMode.js): the trainer's viewer says which slide
// the class is on, the students' viewers ask how far they may go. A change is
// also pushed to everyone with the file open, on their own socket room.
// When the trainer closes slides or pages, the place is kept per batch
// (StrictPlaceModel.js): the students can open the file up to there.

const msg = (value, key = "error") => ({ message: [{ key, value }] });
const KINDS = ["ppt", "pdf", "word", "video"];
// Private help is there for every type (raisedHandController.js)
const HELP_KINDS = [...KINDS, "image", "zip", "url"];

// Which types have strict mode on in this course, and who is on which batch.
// Every open viewer asks again and again, so this is read once a minute. Only
// viewers that were told it is on ask here: "off" may be just switched on, so
// that is read again after a few seconds.
const COURSE_TTL_MS = 60 * 1000;
const OFF_TTL_MS = 5 * 1000;
const courses = new Map();
// `flag`: "strictMode", "whiteboard" or "privateHelp" (their controllers read it here
// too; private help asks for all types at once, without a `kind`).
const courseOf = async (courseId, kind, flag = "strictMode") => {
  const key = String(courseId || "");
  const help = flag === "privateHelp";
  if (!mongoose.Types.ObjectId.isValid(key) || !(help || KINDS.includes(kind))) return null;
  const known = courses.get(key);
  const isOn = known && (help ? known.help.length > 0 : (flag === "whiteboard" ? known.board : known.on)[kind]);
  if (known && Date.now() - known.at < (isOn ? COURSE_TTL_MS : OFF_TTL_MS)) return known;
  const doc = await CourseStructure.findById(key)
    .select("institution resourcesType.iDo batchAndParticipants._id batchAndParticipants.archivedBySync batchAndParticipants.users.user batchAndParticipants.users.status")
    .lean();
  if (!doc) return null;
  const on = {}, board = {};
  for (const k of KINDS) {
    const type = doc.resourcesType?.iDo?.[k];
    on[k] = type?.enabled === true && type?.strictMode === true;
    board[k] = type?.enabled === true && type?.whiteboard === true;
  }
  const batches = new Map();
  for (const b of doc.batchAndParticipants || []) {
    if (b.archivedBySync) continue;
    for (const u of b.users || []) {
      if (!u.user || ["suspended", "dropped"].includes(u.status)) continue;
      const id = String(u.user);
      batches.set(id, [...(batches.get(id) || []), String(b._id)]);
    }
  }
  const course = { at: Date.now(), on, board, institution: doc.institution ? String(doc.institution) : "",
    help: HELP_KINDS.filter((k) => doc.resourcesType?.iDo?.[k]?.enabled === true && doc.resourcesType.iDo[k].privateHelp === true),
    batchesOf: (userId) => batches.get(String(userId)) || [],
    batchIds: (doc.batchAndParticipants || []).filter((b) => !b.archivedBySync).map((b) => String(b._id)) };
  courses.set(key, course);
  return course;
};

// ── Between classes: up to where each batch may open the file ──────────────
// fileId -> { at, places: Map<batchId, slide> }. Read again after a minute: the
// staging and development servers share a database.
const KEPT_TTL_MS = 60 * 1000;
const kept = new Map();
let keptWrites = 0;
const loadKept = async (fileId) => {
  const known = kept.get(fileId);
  if (known && Date.now() - known.at < KEPT_TTL_MS) return;
  const before = keptWrites;
  const docs = await StrictPlace.find({ fileId }).select("batchId limit").lean();
  // Changed here while this was read: that is newer
  if (before === keptWrites || !kept.has(fileId)) kept.set(fileId, { at: Date.now(), places: new Map(docs.map((d) => [d.batchId, d.limit])) });
};
const keepPlace = async (fileId, courseId, batchIds, userId, place) => {
  if (!(place >= 1) || !batchIds.length) return;
  await loadKept(fileId);
  keptWrites++;
  const { places } = kept.get(fileId);
  batchIds.forEach((b) => places.set(b, Math.max(places.get(b) || 0, place)));
  await StrictPlace.bulkWrite(batchIds.map((batchId) => ({
    updateOne: { filter: { fileId, batchId }, update: { $max: { limit: place }, $set: { courseId, closedBy: userId } }, upsert: true },
  })));
};
const openAll = async (fileId, batchIds) => {
  await loadKept(fileId);
  keptWrites++;
  const { places } = kept.get(fileId);
  batchIds.forEach((b) => places.delete(b));
  await StrictPlace.deleteMany({ fileId, batchId: { $in: batchIds } });
};
// A student's state with that: free only when nothing is kept for their batches
// (a student on no batch goes with the furthest one).
const withKept = (fileId, groups, state) => {
  if (state.held && !state.closed) return state;
  const places = kept.get(fileId)?.places;
  const mine = !places ? [] : groups && groups.length ? groups.map((g) => places.get(g)).filter(Boolean) : [...places.values()];
  const limit = Math.max(0, state.limit || 0, ...mine);
  return limit ? { held: true, closed: true, limit, at: state.at } : state;
};
// …and a trainer's: what all their students can open already
const withOpened = (fileId, groups, state) => {
  const places = kept.get(fileId)?.places;
  // An admin's students are looked up with their report only
  if (!state || !groups || !groups.length) return state;
  return { ...state, opened: places ? Math.min(...groups.map((g) => places.get(g) || 0)) : 0 };
};

// The class moved, or was let go: everyone with the file open hears it. Only
// what changed for someone is sent to them.
const heard = new Map(); // fileId -> Map<event + user, what they were last told>
const tellEveryone = (fileId) => {
  const before = heard.get(fileId);
  const after = new Map();
  const tell = (event, { userId, state }) => {
    if (!state) return;
    const { at, ...what } = state;
    const key = `${event}:${userId}`;
    after.set(key, JSON.stringify(what));
    if (global.io && before?.get(key) !== after.get(key)) global.io.to(`user-${userId}`).emit(event, { fileId, ...state });
  };
  const { students, trainers } = strict.everyone(fileId);
  students.forEach((s) => tell("strict:student", { ...s, state: withKept(fileId, s.groups, s.state) }));
  trainers.forEach((t) => tell("strict:trainer", { ...t, state: withOpened(fileId, t.groups, t.state) }));
  if (after.size) heard.set(fileId, after);
  else heard.delete(fileId);
};

// Viewers that went silent are closed, and a file left open for an hour frees
// its class: whoever this concerns hears it.
const SWEEP_MS = 15 * 1000;
setInterval(async () => {
  for (const k of strict.sweep()) {
    await keepPlace(k.fileId, "", k.groups, k.userId, k.place).catch((err) => console.error("strict mode keep:", err));
  }
  for (const fileId of new Set([...strict.files.keys(), ...heard.keys()])) tellEveryone(fileId);
  for (const [id, k] of kept) if (Date.now() - k.at > 10 * KEPT_TTL_MS) kept.delete(id);
  for (const [id, c] of courses) if (Date.now() - c.at > 10 * COURSE_TTL_MS) courses.delete(id);
}, SWEEP_MS).unref();

// PUT /strict-mode/:fileId?courseId=&kind=  { tab, position, playing, beat, on, way, was, quiz, leave, closed }
// A trainer's (or admin's) viewer: where it is, its switch, the way picked in its ⋮, or that it was closed
// (`closed`: with Yes on "Close at slide 30?", 30 being `position`).
exports.reportClass = async (req, res) => {
  try {
    const fileId = String(req.params.fileId);
    const { courseId, kind } = req.query;
    const b = req.body || {};
    const userId = String(req.user._id);
    const close = () => {
      strict.leave(fileId, userId, b.tab);
      tellEveryone(fileId);
      return res.json({ data: { enabled: false } });
    };
    const [course, staff, poc] = await Promise.all([courseOf(courseId, kind), isStaffUser(req.user), isPocUser(req.user)]);
    const leads = !!(staff && course?.on[kind] && !poc);
    const paged = kind !== "video";
    const position = Math.floor(Number(b.position));
    // Whose students these are: an admin's are all
    const own = leads ? course.batchesOf(userId) : [];
    const theirs = own.length ? own : course?.batchIds || [];
    if (b.leave) {
      const k = strict.leave(fileId, userId, b.tab);
      if (leads && paged && b.closed) await keepPlace(fileId, String(courseId), theirs, userId, position);
      else if (leads && k) await keepPlace(fileId, String(courseId), k.groups, userId, k.place);
      return close();
    }
    if (!staff) return res.status(403).json(msg("Only trainers and admins can lead a class"));
    // Off in Course Setup: no switch, no control. Nor for a college's own
    // contact looking at the file.
    if (!leads) return close();
    if (!b.tab || !(position >= 0)) return res.status(400).json(msg("tab and position are required"));
    await loadKept(fileId);
    strict.report(fileId, { userId, groups: own }, {
      tab: b.tab,
      position,
      paged,
      playing: b.playing === true,
      beat: b.beat === true,
      on: b.on,
      way: b.way,
      was: b.was,
      quiz: b.quiz === true,
    });
    // Switched off: the whole file is open, after the class too
    if (b.on === false && paged) await openAll(fileId, theirs);
    tellEveryone(fileId);
    return res.json({ data: { enabled: true, ...withOpened(fileId, theirs, strict.forTrainer(fileId, userId)) } });
  } catch (err) {
    console.error("strict mode report:", err);
    return res.status(500).json(msg("Could not save where the class is"));
  }
};

// GET /strict-mode/:fileId?courseId=&kind=
// A student's viewer: how far they may go now.
exports.readClass = async (req, res) => {
  try {
    const fileId = String(req.params.fileId);
    const { courseId, kind } = req.query;
    const course = await courseOf(courseId, kind);
    if (!course?.on[kind]) return res.json({ data: { held: false, at: Date.now() } });
    const batches = course.batchesOf(req.user._id);
    await loadKept(fileId);
    strict.watch(fileId, req.user._id, batches);
    return res.json({ data: withKept(fileId, batches, strict.forStudent(fileId, batches)) });
  } catch (err) {
    console.error("strict mode read:", err);
    return res.status(500).json(msg("Could not read where the class is"));
  }
};

exports.courseOf = courseOf;
/** The course was saved: its settings are read again at once. */
exports.forgetCourse = (courseId) => courses.delete(String(courseId));
