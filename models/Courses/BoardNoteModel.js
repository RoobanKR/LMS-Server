const mongoose = require("mongoose");

// A whiteboard drawing the trainer saved with a name ("Teacher Note 1"): the
// students see it on the slides / pages of the file from then on. One document
// per note; written by controllers/courses/boardNoteController.js.
const BoardNoteSchema = new mongoose.Schema(
  {
    courseId: { type: String, required: true },
    fileId: { type: String, required: true },
    name: { type: String, required: true, maxlength: 80 },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", required: true },
    by: { type: String, default: "" },
    // The batches it is for; empty = everyone in the course (an admin's note)
    groups: { type: [String], default: [] },
    boards: { type: Number, default: 0 },
    // { "b3-1": [items], p3: [items] } as JSON, gzipped (the keys: utils/whiteboard.js)
    drawing: { type: Buffer, required: true },
  },
  { timestamps: true }
);

BoardNoteSchema.index({ fileId: 1, courseId: 1, createdAt: 1 });

module.exports = mongoose.models.BoardNote || mongoose.model("BoardNote", BoardNoteSchema);
