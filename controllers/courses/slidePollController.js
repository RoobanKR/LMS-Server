const mongoose = require("mongoose");
const SlidePoll = require("../../models/Courses/SlidePollModel");
const { isStaffUser } = require("../../utils/staffAccess");
const { answerFields, typeOf } = require("../../utils/mcqTypes");

// "Create Poll" on a slide, page or moment of a video (see SlidePollModel.js).
// Trainers and admins only, reading too: a student never gets a poll here.

const msg = (value, key = "error") => ({ message: [{ key, value }] });
const str = (v) => (v == null ? "" : String(v));
const FILE_TYPES = ["ppt", "pdf", "video", "word"];
const MAX_QUESTIONS = 50;
const MAX_ROWS = 26; // options, items, pairs: as many as the vote page takes (utils/pollVotes.js)
const rows = (v) => (Array.isArray(v) ? v : []).slice(0, MAX_ROWS);

// Polls that only ask: nothing to choose from, no right answer
const ASKS = { __proto__: null, cloud: "word cloud", ideas: "ideas poll", qna: "Q&A" };

// One question in the shape of a file MCQ → { question }, or { error } when it can't
// be answered. Of the MCQ types' answers a poll needs no right one.
function cleanQuestion(q) {
  const inner = q?.mcqQuestion || {};
  const asks = ASKS[str(q?.kind)];
  const image = str(inner.questionImageUrl);
  const asked = { questionTitle: str(inner.questionTitle).slice(0, 20000), ...(/^https?:\/\//i.test(image) && image.length <= 2000 ? { questionImageUrl: image } : {}) };
  if (!asked.questionTitle.trim()) return { error: `Every ${asks || "poll question"} needs its ${asks ? "question" : "text"}` };
  const id = str(q._id);
  const _id = mongoose.Types.ObjectId.isValid(id) ? id : new mongoose.Types.ObjectId().toString();
  if (asks) return { question: { _id, kind: q.kind, mcqQuestion: { ...asked, options: [] } } };

  const type = typeOf(inner);
  const { error, ...answers } = answerFields(type, {
    ...inner,
    mcqQuestionCorrectAnswers: [],
    mcqQuestionOptions: rows(inner.options || inner.mcqQuestionOptions).map((o) => ({ ...o, text: str(o?.text).trim() })).filter((o) => o.text || o.imageUrl),
    matchingPairs: rows(inner.matchingPairs),
    orderingItems: rows(inner.orderingItems),
  }, true);
  if (error) return { error: `A poll question is not complete: ${error}` };
  // Whether the order the trainer typed is the right one, or the class only ranks
  if (type === "ordering") answers.rightOrder = !!inner.rightOrder;
  return { question: { _id, mcqQuestion: { ...asked, explanation: str(inner.explanation).slice(0, 20000), ...answers } } };
}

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
    const cleaned = b.questions.map(cleanQuestion);
    const bad = cleaned.find((c) => c.error);
    if (bad) return res.status(400).json(msg(bad.error));
    const questions = cleaned.map((c) => c.question);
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
