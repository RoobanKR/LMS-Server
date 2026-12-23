// A whiteboard the trainer chose to Save when closing it: what they drew on one
// PPT / PDF of a course, for their next session (utils/whiteboard.js holds it
// while the class lasts). One per trainer and file; saving again replaces it.
const mongoose = require("mongoose");

const whiteboardSchema = new mongoose.Schema(
  {
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course-Structure", required: true },
    fileId: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    // gzip of JSON { boards, pages: { p3: [items], w1: [items] } }: a stroke is
    // hundreds of numbers, which would take many times the room as BSON.
    data: { type: Buffer, required: true },
  },
  { timestamps: true }
);
whiteboardSchema.index({ courseId: 1, fileId: 1, userId: 1 }, { unique: true });

module.exports = mongoose.models.Whiteboard || mongoose.model("Whiteboard", whiteboardSchema);
