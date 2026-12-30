const mongoose = require("mongoose");

// The live poll questions a trainer keeps on one slide of a PPT, one page of a
// PDF / Word document or one moment of a video ("Create Poll"). They are shown
// in class with a QR code (utils/livePoll.js) and answered from phones.
//
// A question is of one of the types of the file MCQs that have options
// (mcqQuestion.mcqQuestionType; none: multiple choice), its right answer optional, or
// of a kind that only polls have: "cloud" (word cloud) or "qna" (students' questions).
//
// They are kept here and not beside the file's MCQs, because those go to the
// students with the file and pop up as a quiz. A poll never reaches a
// student's page, and never counts in their progress or a report.
//
// The file is found as SlideExerciseModel.js finds it. One document per place;
// its questions have the shape of the file MCQs, so the same form edits them.
const SlidePollSchema = new mongoose.Schema(
  {
    courseId: { type: String, default: "" },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    fileId: { type: String, required: true },
    fileName: { type: String, default: "" },
    fileType: { type: String, enum: ["ppt", "pdf", "video", "word"], default: "ppt" },
    // Slide / page number from 1; for a video, the whole second
    position: { type: Number, required: true, min: 0 },
    questions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User" },
  },
  { timestamps: true, minimize: false }
);

SlidePollSchema.index({ entityId: 1, fileId: 1, position: 1 }, { unique: true });

module.exports = mongoose.models.SlidePoll || mongoose.model("SlidePoll", SlidePollSchema);
