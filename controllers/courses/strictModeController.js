const mongoose = require("mongoose");
const CourseStructure = require("../../models/Courses/courseStructureModal");
const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const strict = require("../../utils/strictMode");

// Strict mode (see utils/strictMode.js): the trainer's viewer says which slide
// the class is on, the students' viewers ask how far they may go. A change is
// also pushed to everyone with the file open, on their own socket room.

const msg = (value, key = "error") => ({ message: [{ key, value }] });
const KINDS = ["ppt", "pdf", "word", "video"];

// Which types have strict mode on in this course, and who is on which batch.
// Every open viewer asks again and again, so this is read once a minute. Only
// viewers that were told it is on ask here: "off" may be just switched on, so
// that is read again after a few seconds.
const COURSE_TTL_MS = 60 * 1000;
const OFF_TTL_MS = 5 * 1000;
const courses = new Map();
// `flag`: "strictMode", or "whiteboard" (whiteboardController.js reads it here too).
const courseOf = async (courseId, kind, flag = "strictMode") => {
  const key = String(courseId || "");
  if (!mongoose.Types.ObjectId.isValid(key) || !KINDS.includes(kind)) return null;
  const known = courses.get(key);
  if (known && Date.now() - known.at < ((flag === "whiteboard" ? known.board : known.on)[kind] ? COURSE_TTL_MS : OFF_TTL_MS)) return known;
  const doc = await CourseStructure.findById(key)
    .select("resourcesType.iDo batchAndParticipants._id batchAndParticipants.archivedBySync batchAndParticipants.users.user batchAndParticipants.users.status")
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
  const course = { at: Date.now(), on, board, batchesOf: (userId) => batches.get(String(userId)) || [] };
  courses.set(key, course);
  return course;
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
  students.forEach((s) => tell("strict:student", s));
  trainers.forEach((t) => tell("strict:trainer", t));
  if (after.size) heard.set(fileId, after);
  else heard.delete(fileId);
};

// Viewers that went silent are closed, and a file left open for an hour frees
// its class: whoever this concerns hears it.
const SWEEP_MS = 15 * 1000;
setInterval(() => {
  strict.sweep();
  for (const fileId of new Set([...strict.files.keys(), ...heard.keys()])) tellEveryone(fileId);
  for (const [id, c] of courses) if (Date.now() - c.at > 10 * COURSE_TTL_MS) courses.delete(id);
}, SWEEP_MS).unref();

// PUT /strict-mode/:fileId?courseId=&kind=  { tab, position, playing, beat, on, was, leave }
// A trainer's (or admin's) viewer: where it is, its switch, or that it was closed.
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
    if (b.leave) return close();
    const [course, staff, poc] = await Promise.all([courseOf(courseId, kind), isStaffUser(req.user), isPocUser(req.user)]);
    if (!staff) return res.status(403).json(msg("Only trainers and admins can lead a class"));
    // Off in Course Setup: no switch, no control. Nor for a college's own
    // contact looking at the file.
    if (!course?.on[kind] || poc) return close();
    const position = Math.floor(Number(b.position));
    if (!b.tab || !(position >= 0)) return res.status(400).json(msg("tab and position are required"));
    strict.report(fileId, { userId, groups: course.batchesOf(userId) }, {
      tab: b.tab,
      position,
      playing: b.playing === true,
      beat: b.beat === true,
      on: b.on,
      was: b.was,
    });
    tellEveryone(fileId);
    return res.json({ data: { enabled: true, ...strict.forTrainer(fileId, userId) } });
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
    strict.watch(fileId, req.user._id, batches);
    return res.json({ data: strict.forStudent(fileId, batches) });
  } catch (err) {
    console.error("strict mode read:", err);
    return res.status(500).json(msg("Could not read where the class is"));
  }
};

// The live poll (livePollController.js) tells a file's students when its
// trainer's question comes or goes.
exports.tellEveryone = tellEveryone;
exports.courseOf = courseOf;
