const zlib = require("zlib");
const { promisify } = require("util");
const BoardNote = require("../../models/Courses/BoardNoteModel");
const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const { cleanDrawing } = require("../../utils/whiteboard");
const { courseOf } = require("./strictModeController");
const { tellNotes } = require("./whiteboardController");

// Teacher notes: whiteboard drawings saved under a name ("Save as"), shown to
// the trainer's batches on the slides / pages they were drawn on.
//
//   GET    /board-notes/:fileId?courseId=&kind=       the notes this person sees
//   POST   /board-notes/:fileId?…  { name, boards, pages }
//   PUT    /board-notes/:fileId/:noteId?…  { name?, boards?, pages? }
//   DELETE /board-notes/:fileId/:noteId?…
//
// Whoever saved a note changes or deletes it; an admin can delete any.
const gzip = promisify(zlib.gzip), gunzip = promisify(zlib.gunzip);
const msg = (value, key = "error") => ({ message: [{ key, value }] });
const MAX_NOTES = 60; // per file and trainer
const MAX_BYTES = 8 * 1024 * 1024; // one document holds 16 MB

// A lean read gives the database driver's Binary, not a Buffer
const bytesOf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer));
const nameOf = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
const forViewer = async (n, userId) => ({
  id: String(n._id),
  name: n.name,
  by: n.by,
  at: n.createdAt,
  boards: n.boards,
  mine: String(n.userId) === String(userId),
  pages: JSON.parse((await gunzip(bytesOf(n.drawing))).toString("utf8")),
});

// Who is asking: null when the whiteboard is off for this type
const asker = async (req) => {
  const { courseId, kind } = req.query;
  if (!["ppt", "pdf"].includes(kind)) return null;
  const course = await courseOf(courseId, kind, "whiteboard");
  if (!course?.board[kind]) return null;
  const [staff, poc] = await Promise.all([isStaffUser(req.user), isPocUser(req.user)]);
  const groups = course.batchesOf(req.user._id);
  return { courseId: String(courseId), fileId: String(req.params.fileId), userId: String(req.user._id), staff, groups, writes: staff && !poc, admin: staff && !poc && !groups.length };
};

const run = (writes, work, failed = writes ? "Could not save the note" : "Could not load the notes") => async (req, res) => {
  try {
    const who = await asker(req);
    if (!who) return writes ? res.status(403).json(msg("Whiteboard is off for this file type in Course Setup")) : res.json({ data: { notes: [] } });
    if (writes && !who.writes) return res.status(403).json(msg("Only trainers and admins can write on the whiteboard"));
    return await work(req, res, who);
  } catch (err) {
    console.error("board notes:", err);
    return res.status(500).json(msg(failed));
  }
};
// For the photos and files of the drawings too (boardFileController.js)
exports.byTrainer = (work, failed) => run(true, work, failed);
exports.msg = msg;

const drawingOf = async (body) => {
  const { pages, boards } = cleanDrawing(body?.pages, body?.boards);
  if (!Object.keys(pages).length) return { error: "There is nothing drawn to save" };
  const drawing = await gzip(JSON.stringify(pages));
  return drawing.length > MAX_BYTES ? { error: "This drawing is too big for one note. Save it in two" } : { drawing, boards, pages };
};

exports.listNotes = run(false, async (req, res, { courseId, fileId, userId, staff, groups }) => {
  const mine = [{ groups: { $size: 0 } }, { groups: { $in: groups } }, { userId }];
  const notes = await BoardNote.find({ fileId, courseId, ...(staff && !groups.length ? {} : { $or: mine }) }).sort({ createdAt: 1 }).lean();
  return res.json({ data: { notes: await Promise.all(notes.map((n) => forViewer(n, userId))) } });
});

exports.addNote = run(true, async (req, res, { courseId, fileId, userId, groups }) => {
  const name = nameOf(req.body?.name);
  if (!name) return res.status(400).json(msg("Give the note a name"));
  const d = await drawingOf(req.body);
  if (d.error) return res.status(400).json(msg(d.error));
  if ((await BoardNote.countDocuments({ fileId, courseId, userId })) >= MAX_NOTES) return res.status(400).json(msg(`This file has ${MAX_NOTES} notes already. Delete one first`));
  const by = [req.user.firstName, req.user.lastName].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
  const n = await BoardNote.create({ courseId, fileId, name, userId, by, groups, boards: d.boards, drawing: d.drawing });
  tellNotes(courseId, fileId);
  return res.json({ data: { note: { id: String(n._id), name, by, at: n.createdAt, boards: d.boards, mine: true, pages: d.pages } } });
});

const ownNote = ({ fileId, courseId, userId, admin }, noteId, any) =>
  /^[a-f\d]{24}$/i.test(noteId) ? { _id: noteId, fileId, courseId, ...(any && admin ? {} : { userId }) } : null;

exports.changeNote = run(true, async (req, res, who) => {
  const set = {};
  let pages;
  if (req.body?.name !== undefined) {
    set.name = nameOf(req.body.name);
    if (!set.name) return res.status(400).json(msg("Give the note a name"));
  }
  if (req.body?.pages) {
    const d = await drawingOf(req.body);
    if (d.error) return res.status(400).json(msg(d.error));
    Object.assign(set, { drawing: d.drawing, boards: d.boards });
    pages = d.pages;
  }
  const filter = ownNote(who, req.params.noteId);
  const n = filter && (await BoardNote.findOneAndUpdate(filter, { $set: set }, { new: true }).lean());
  if (!n) return res.status(404).json(msg("This note was deleted, or is another trainer's. Use Save as"));
  tellNotes(who.courseId, who.fileId);
  return res.json({ data: { note: { id: String(n._id), name: n.name, by: n.by, at: n.createdAt, boards: n.boards, mine: true, ...(pages ? { pages } : {}) } } });
});

exports.deleteNote = run(true, async (req, res, who) => {
  const filter = ownNote(who, req.params.noteId, true);
  const r = filter && (await BoardNote.deleteOne(filter));
  if (!r?.deletedCount) return res.status(404).json(msg("This note was deleted already, or is another trainer's"));
  tellNotes(who.courseId, who.fileId);
  return res.json({ data: { deleted: true } });
});
