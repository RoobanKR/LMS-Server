const mongoose = require("mongoose");

// A slide exercise: programming questions a trainer attaches to one slide of a
// PPT, one page of a PDF / Word document, or one moment of a video in Course
// Resources. Students meet it in a small pop-up over that slide where they
// write code and press Run; it is practice, not graded. Only who ran which
// question is kept (SlideExerciseAttempt), never the code.
//
// The file is found the way the file MCQs find theirs: the course node
// (entityType / entityId), the tab (I_Do …), the subcategory and folder path,
// and the file's id inside that folder. One exercise per file slide.
const SlideExerciseSchema = new mongoose.Schema(
  {
    courseId: { type: String, default: "" },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    tabType: { type: String, default: "" },
    subcategory: { type: String, default: "" },
    folderPath: { type: [String], default: [] },
    fileId: { type: String, required: true },
    fileName: { type: String, default: "" },
    fileType: { type: String, enum: ["ppt", "pdf", "video", "word"], default: "ppt" },
    // Slide (PPT) or page (PDF / Word) number, 1-based; for a video, the
    // second it opens at (whole seconds, from 0)
    position: { type: Number, required: true, min: 0 },
    title: { type: String, default: "" },
    // Which question form / student editor: "Core Programming" (multi-file
    // code editor), "Frontend" (web workspace) or "Database" (SQL editor),
    // and the course's languages for it (e.g. ["Python", "Java"]).
    module: { type: String, enum: ["Core Programming", "Frontend", "Database"], default: "Core Programming" },
    languages: { type: [String], default: [] },
    // Programming questions in the Question Bank form's own shape, each with
    // a stable `_id` (string) the attempts point at.
    questions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User" },
  },
  { timestamps: true, minimize: false }
);

SlideExerciseSchema.index({ entityId: 1, fileId: 1, position: 1 }, { unique: true });
SlideExerciseSchema.index({ fileId: 1 });

// One student's work on one question of a slide exercise. Since the pop-up has
// only Run, that is status "ran": one record per student, question and day, with
// how often they ran it and no code. Submits made before that (with their code
// and test results, attemptNo counting up per student + question) stay as they are.
const SlideExerciseAttemptSchema = new mongoose.Schema(
  {
    exerciseId: { type: mongoose.Schema.Types.ObjectId, ref: "SlideExercise", required: true },
    questionId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", required: true },
    courseId: { type: String, default: "" },
    fileId: { type: String, default: "" },
    position: { type: Number, default: 0 },
    attemptNo: { type: Number, default: 1 },
    language: { type: String, default: "" },
    code: { type: String, default: "" },
    // Test results at submit: how many cases passed, and each case's outcome
    // (hidden cases keep only pass / fail)
    passed: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    status: { type: String, enum: ["passed", "partial", "failed", "error", "submitted", "ran"], default: "failed" },
    results: { type: [mongoose.Schema.Types.Mixed], default: [] },
    // Status "ran": how often they pressed Run that day
    runs: { type: Number, default: 0 },
    // Status "ran": the first Run of that day
    submittedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, minimize: false }
);

SlideExerciseAttemptSchema.index({ exerciseId: 1, userId: 1, questionId: 1, attemptNo: -1 });
SlideExerciseAttemptSchema.index({ userId: 1, fileId: 1 });

module.exports = {
  SlideExercise: mongoose.models.SlideExercise || mongoose.model("SlideExercise", SlideExerciseSchema),
  SlideExerciseAttempt:
    mongoose.models.SlideExerciseAttempt || mongoose.model("SlideExerciseAttempt", SlideExerciseAttemptSchema),
};
