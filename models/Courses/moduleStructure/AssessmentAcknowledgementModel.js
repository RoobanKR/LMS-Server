const mongoose = require("mongoose");

// ─── Assessment acknowledgement ("I've read the instructions") ─────────────
// One row per (assessment, student): when the student ticked the box on the
// You Do instructions page. The Live Dashboard counts a student who ticked it
// on the test day — or started the test — as Present
// (utils/liveDashboardTiming.js). Kept apart from ExamSession on purpose: an
// ExamSession row means "started", and ticking the box is not starting.
const assessmentAcknowledgementSchema = new mongoose.Schema(
  {
    assessmentId: { type: String, required: true, index: true },
    studentId: { type: String, required: true },
    courseId: { type: String, default: null },
    // First tick ever, and the latest one (the box starts unticked on every
    // visit, so a student who comes back on the test day ticks it again).
    firstAcknowledgedAt: { type: Date, default: null },
    acknowledgedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

assessmentAcknowledgementSchema.index({ assessmentId: 1, studentId: 1 }, { unique: true });

module.exports =
  mongoose.models.AssessmentAcknowledgement ||
  mongoose.model("AssessmentAcknowledgement", assessmentAcknowledgementSchema);
