const RaisedHand = require("../../models/Courses/RaisedHandModel");
const User = require("../../models/UserModel");
const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const { courseOf } = require("./strictModeController");
const { helpers: { findFile, loadNode } } = require("./fileReportController");

// Private help (Course Setup › Resource Type › Private help, for each type on
// its own): a student raises a hand in a resource, and only the trainers see it.
//
//   GET    /raised-hands/:courseId                  trainers: the hands, first raised first
//   GET    /raised-hands/:courseId/:fileId?kind=    a student: their own hand
//   PUT    /raised-hands/:courseId/:fileId          { kind, nodeId, tabType, word, place }
//   DELETE /raised-hands/:courseId/:fileId?kind=
//
// A trainer sees the students of their own batches, an admin everyone. Who has
// the list open is told "hands:changed" { courseId } when it changed: names are
// only in the answer to GET.
const msg = (value, key = "error") => ({ message: [{ key, value }] });
const str = (v) => (v == null ? "" : String(v));
const WORDS = ["slide", "page", "time"];
const TABS = ["I_Do", "We_Do", "You_Do"];

// The resource as it is in the course now: its name, and the batch whose own
// copy it is; null once deleted. Kept for a few minutes, as a class raises its
// hands at the same moment.
const FILE_TTL_MS = 5 * 60 * 1000;
const files = new Map();
const fileOf = ({ courseId, nodeId, tab, fileId }) => {
  const key = [courseId, nodeId, tab, fileId].join(":");
  const known = files.get(key);
  if (known && Date.now() - known.at < FILE_TTL_MS) return known.file;
  if (files.size > 1000) files.clear();
  const file = loadNode(nodeId, tab).then((node) => {
    const found = node && [].concat(node.courses).map(str).includes(courseId) && findFile(node, tab, fileId);
    return found ? { title: str(found.file.fileName || found.file.name) || "Resource", batchKey: found.batchKey } : null;
  });
  files.set(key, { at: Date.now(), file });
  file.catch(() => files.delete(key));
  return file;
};

// Trainers with a list open ask again every half minute: courseId -> Map<userId, when>
const WATCH_MS = 90 * 1000;
const watching = new Map();
const tellTrainers = (courseId) => {
  const list = watching.get(courseId) || new Map();
  for (const [userId, at] of list) {
    if (Date.now() - at > WATCH_MS) list.delete(userId);
    else if (global.io) global.io.to(`user-${userId}`).emit("hands:changed", { courseId });
  }
  if (!list.size) watching.delete(courseId);
};

const own = (h) => (h ? { word: h.word, place: h.place, at: h.at } : null);

const run = (failed, work) => async (req, res) => {
  try {
    const courseId = str(req.params.courseId);
    const course = await courseOf(courseId, null, "privateHelp");
    if (!course) return res.status(404).json(msg("Course not found"));
    return await work(req, res, { course, courseId, fileId: str(req.params.fileId), userId: str(req.user._id) });
  } catch (err) {
    console.error("raised hands:", err);
    return res.status(500).json(msg(failed));
  }
};

exports.listHands = run("Could not load the raised hands", async (req, res, { course, courseId, userId }) => {
  const [staff, poc] = await Promise.all([isStaffUser(req.user), isPocUser(req.user)]);
  if (!staff || poc || (course.institution && course.institution !== str(req.user.institution))) {
    return res.status(403).json(msg("Only trainers and admins can see raised hands"));
  }
  if (!watching.has(courseId)) watching.set(courseId, new Map());
  watching.get(courseId).set(userId, Date.now());

  const mine = course.batchesOf(userId);
  const sees = (h) => {
    const theirs = course.batchesOf(h.userId);
    return theirs.length > 0 && (!mine.length || theirs.some((b) => mine.includes(b)));
  };
  const rows = course.help.length
    ? (await RaisedHand.find({ courseId, kind: { $in: course.help } }).sort({ at: 1, _id: 1 }).lean()).filter(sees)
    : [];
  const [found, people] = await Promise.all([
    Promise.all(rows.map(fileOf)),
    rows.length ? User.find({ _id: { $in: rows.map((h) => h.userId) } }).select("firstName lastName email").lean() : [],
  ]);
  const names = new Map(people.map((u) => [str(u._id), [u.firstName, u.lastName].map((s) => str(s).trim()).filter(Boolean).join(" ") || str(u.email)]));
  const hands = rows
    .map((h, i) => ({ id: str(h._id), fileId: h.fileId, title: found[i]?.title, word: h.word, place: h.place, name: names.get(str(h.userId)), at: h.at }))
    .filter((h) => h.title && h.name); // the resource and the student are still there
  return res.json({ data: { kinds: course.help, hands } });
});

exports.myHand = run("Could not load your raised hand", async (req, res, { course, courseId, fileId, userId }) => {
  if (!course.help.includes(str(req.query.kind))) return res.json({ data: { on: false, hand: null } });
  return res.json({ data: { on: true, hand: own(await RaisedHand.findOne({ courseId, fileId, userId }).lean()) } });
});

exports.raiseHand = run("Could not raise your hand. Try again", async (req, res, { course, courseId, fileId, userId }) => {
  const b = req.body || {};
  const kind = str(b.kind);
  if (!course.help.includes(kind)) return res.json({ data: { on: false, hand: null } });
  if (await isStaffUser(req.user)) return res.status(403).json(msg("Only students can raise a hand"));
  const groups = course.batchesOf(userId);
  if (!groups.length) return res.status(403).json(msg("You are not enrolled in this course"));
  const nodeId = str(b.nodeId), tab = TABS.includes(b.tabType) ? b.tabType : "I_Do";
  const file = await fileOf({ courseId, nodeId, tab, fileId });
  if (!file || (course.batchIds.includes(file.batchKey) && !groups.includes(file.batchKey))) {
    return res.status(404).json(msg("This file is no longer in the course"));
  }
  const n = Math.floor(Number(b.place));
  const placed = WORDS.includes(b.word) && n >= (b.word === "time" ? 0 : 1) && n < 1e6;
  const which = { courseId, fileId, userId };
  // Already up, e.g. in another tab: it keeps its place in the order
  const hand = await RaisedHand.findOneAndUpdate(
    which,
    { $setOnInsert: { kind, nodeId, tab, word: placed ? b.word : "", place: placed ? n : 0, at: new Date() } },
    { upsert: true, new: true }
  ).lean().catch((err) => {
    if (err.code === 11000) return RaisedHand.findOne(which).lean(); // raised in both tabs at once
    throw err;
  });
  tellTrainers(courseId);
  return res.json({ data: { on: true, hand: own(hand) } });
});

exports.lowerHand = run("Could not lower your hand. Try again", async (req, res, { course, courseId, fileId, userId }) => {
  await RaisedHand.deleteOne({ courseId, fileId, userId });
  tellTrainers(courseId);
  return res.json({ data: { on: course.help.includes(str(req.query.kind)), hand: null } });
});
