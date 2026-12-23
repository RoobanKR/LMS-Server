const mongoose = require("mongoose");

// Strict mode, between classes: the slide or page a batch's trainer closed the
// file at. Its students can open the file up to there until the trainer goes
// further in class, or turns strict mode off (then the document is deleted).
// One per file and batch; written by controllers/courses/strictModeController.js.
const StrictPlaceSchema = new mongoose.Schema(
  {
    fileId: { type: String, required: true },
    batchId: { type: String, required: true },
    courseId: { type: String, default: "" },
    limit: { type: Number, required: true, min: 1 },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User" },
  },
  { timestamps: true }
);

StrictPlaceSchema.index({ fileId: 1, batchId: 1 }, { unique: true });

module.exports = mongoose.models.StrictPlace || mongoose.model("StrictPlace", StrictPlaceSchema);
