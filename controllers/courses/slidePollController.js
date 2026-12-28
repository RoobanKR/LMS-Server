const mongoose = require("mongoose");
const SlidePoll = require("../../models/Courses/SlidePollModel");
const { isStaffUser } = require("../../utils/staffAccess");

// "Create Poll" on a slide, page or moment of a video, and "Create Word Cloud" on a
// slide or page (see SlidePollModel.js).
// Trainers and admins only, reading too: a student never gets a poll here.

const msg = (value, key = "error") => ({ message: [{ key, value }] });
const str = (v) => (v == null ? "" : String(v));
const FILE_TYPES = ["ppt", "pdf", "video", "word"];
const MAX_QUESTIONS = 50;
const MAX_OPTIONS = 10; // as many as the vote page takes (utils/livePoll.js)

// One question in the shape of a file MCQ, or null when it can't be voted on. A word
// cloud (kind "cloud") has only its question: it is answered with words.
const cleanQuestion = (q) => {
  const inner = q?.mcqQuestion || {};
  const options = (Array.isArray(inner.options) ? inner.options : [])
    .map((o) => ({ text: str(o?.text).trim(), isCorrect: !!o?.isCorrect, ...(o?.imageUrl ? { imageUrl: str(o.imageUrl) } : {}) }))
    .filter((o) => o.text || o.imageUrl)
    .slice(0, MAX_OPTIONS);
  const questionTitle = str(inner.questionTitle).slice(0, 20000);
  const cloud = q?.kind === "cloud";
  if (!questionTitle.trim() || (!cloud && options.length < 2)) return null;
  const id = str(q._id);
  const _id = mongoose.Types.ObjectId.isValid(id) ? id : new mongoose.Types.ObjectId().toString();
  if (cloud) return { _id, kind: "cloud", mcqQuestion: { questionTitle, options: [] } };
  return { _id, mcqQuestion: { questionTitle, explanation: str(inner.explanation).slice(0, 20000), options } };
};

// GET /slide-polls/:entityType/:entityId?fileId=   — every place of the file with a poll
exports.listSlidePolls = async (req, res) => {
  try {
    if (!(await isStaffUser(req.user))) return res.status(403).json(msg("Only trainers and admins can see polls"));
    const fileId = str(req.query.fileId);
    if (!fileId) return res.status(400).json(msg("fileId is required"));
    const docs = await SlidePoll.find({ entityId: str(req.params.entityId), fileId }).sort({ position: 1 }).lean();
    return res.json({ data: { polls: docs.map((d) => ({ position: d.position, questions: d.questions || [] })) } });
  } catch (err) {
    console.error("listSlidePolls:", err);
    return res.status(500).json(msg("Could not load the polls"));
  }
};

// PUT /slide-polls/:entityType/:entityId  { fileId, position, questions, fileName, fileType, courseId }
// The poll of one place as it is now; an empty list removes it.
exports.saveSlidePoll = async (req, res) => {
  try {
    if (!(await isStaffUser(req.user))) return res.status(403).json(msg("Only trainers and admins can change polls"));
    const b = req.body || {};
    const fileId = str(b.fileId);
    const fileType = FILE_TYPES.includes(b.fileType) ? b.fileType : "ppt";
    const position = Number(b.position);
    if (!fileId || !Number.isInteger(position) || position < (fileType === "video" ? 0 : 1)) {
      return res.status(400).json(msg("fileId and a slide, page or time are required"));
    }
    if (!Array.isArray(b.questions) || b.questions.length > MAX_QUESTIONS) return res.status(400).json(msg("Bad questions"));
    const questions = b.questions.map(cleanQuestion);
    const bad = b.questions[questions.indexOf(null)];
    if (questions.includes(null)) return res.status(400).json(msg(bad?.kind === "cloud" ? "Every word cloud needs its question" : "Every poll question needs its text and at least 2 options"));
    const key = { entityId: str(req.params.entityId), fileId, position };
    if (!questions.length) {
      await SlidePoll.deleteOne(key);
      return res.json({ data: { questions: [] } });
    }
    await SlidePoll.updateOne(
      key,
      {
        $set: { entityType: str(req.params.entityType), fileType, fileName: str(b.fileName), courseId: str(b.courseId), questions, updatedBy: req.user._id },
        $setOnInsert: { createdBy: req.user._id },
      },
      { upsert: true }
    );
    return res.json({ data: { questions } });
  } catch (err) {
    console.error("saveSlidePoll:", err);
    return res.status(500).json(msg("Could not save the poll"));
  }
};
