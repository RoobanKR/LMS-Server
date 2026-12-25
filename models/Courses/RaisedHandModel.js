const mongoose = require("mongoose");

// Private help: a student's raised hand in a resource, there until they lower
// it. One per student and resource; written by
// controllers/courses/raisedHandController.js.
const RaisedHandSchema = new mongoose.Schema({
  courseId: { type: String, required: true },
  fileId: { type: String, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", required: true },
  // Which type's Private help switch it goes by (resourcesType.iDo.<kind>)
  kind: { type: String, required: true },
  // Where the resource is in the course
  nodeId: { type: String, required: true },
  tab: { type: String, required: true },
  // Where the student was: slide 5, page 2, second 200 ("time"); "" = no place
  word: { type: String, enum: ["slide", "page", "time", ""], default: "" },
  place: { type: Number, default: 0 },
  at: { type: Date, required: true },
});

RaisedHandSchema.index({ courseId: 1, fileId: 1, userId: 1 }, { unique: true });

module.exports = mongoose.models.RaisedHand || mongoose.model("RaisedHand", RaisedHandSchema);
