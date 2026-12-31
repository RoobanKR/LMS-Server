const mongoose = require("mongoose");

// One thing of a course waiting for (or through) its approval chain, for
// everything that is NOT an exercise: new course structure, a program calendar,
// an uploaded resource (file / page / link) and a feedback form. We Do / You Do
// exercises keep their own `approvalWorkflow` on the exercise itself.
//
// Until `overallStatus` is "approved", every id in `refIds` is held back from
// students (utils/courseApproval.js heldRefs). Something with no request here
// was never sent for approval, so it shows as before.
const stepSchema = new mongoose.Schema({
  order: { type: Number, required: true },
  roleId: { type: mongoose.Schema.Types.ObjectId, ref: "Role", required: true },
  roleName: { type: String, default: "" },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", default: null },
  userName: { type: String, default: "" },
  status: { type: String, enum: ["waiting", "pending", "approved", "rejected"], default: "waiting" },
  decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", default: null },
  decidedByName: { type: String, default: "" },
  decidedAt: { type: Date, default: null },
  comment: { type: String, default: "" },
}, { _id: false });

// One earlier time it was sent, with what was decided on it then. Sending again
// starts the steps over, so this is the only place an old rejection survives.
const pastRoundSchema = new mongoose.Schema({
  steps: { type: [stepSchema], default: [] },
  currentStep: { type: Number, default: 1 },
  overallStatus: { type: String, enum: ["in_progress", "approved", "rejected"], default: "in_progress" },
  submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", default: null },
  submittedByName: { type: String, default: "" },
  submittedByEmail: { type: String, default: "" },
  submittedAt: { type: Date, default: null },
}, { _id: false });

const approvalRequestSchema = new mongoose.Schema({
  institution: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-Institution", required: true },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course-Structure", required: true },
  kind: { type: String, enum: ["structure", "calendar", "resource", "feedback"], required: true },
  title: { type: String, default: "" },

  // What is held: node ids (structure, several per request), or the one
  // calendar / file / page / feedback id.
  refIds: { type: [String], default: [] },
  // Structure only: what was added, in order. One that is not in `refIds` was
  // already in use when it was sent, so students keep seeing it.
  nodes: [{
    _id: false,
    refId: String,
    nodeType: { type: String, enum: ["module", "submodule", "topic", "subtopic"] },
    title: String,
  }],
  // Structure only: what was changed in what was already there. Not held back:
  // it works at once (utils/structureChanges.js).
  changes: [{
    _id: false,
    key: String,
    label: String,
    title: String,
    under: { type: String, default: "" },
    from: { type: String, default: "" },
    to: { type: String, default: "" },
    removed: { type: Boolean, default: false },
    refs: { type: [String], default: [] },
  }],
  // Resource only: where it sits.
  location: {
    nodeType: { type: String, default: "" },
    nodeId: { type: String, default: "" },
    nodeTitle: { type: String, default: "" },
    tabType: { type: String, default: "" },
    subcategory: { type: String, default: "" },
  },
  // Calendar only: the version students keep seeing while a changed one waits.
  // null = none was ever approved.
  approvedSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },

  steps: { type: [stepSchema], default: [] },
  currentStep: { type: Number, default: 1 },
  overallStatus: { type: String, enum: ["in_progress", "approved", "rejected"], default: "in_progress" },
  // false = held back but not sent yet (a feedback form with no questions).
  ready: { type: Boolean, default: true },
  // Oldest first. Written by utils/approvalWorkflow.js withCurrentRound.
  pastRounds: { type: [pastRoundSchema], default: [] },
  resubmissionCount: { type: Number, default: 0 },
  // Bumped on every change, so a decision made on an older view is refused.
  revision: { type: Number, default: 1 },
  // Structure only: what the course's approvers added themselves. Approved from
  // the start and never sent, so it has no steps and is in nobody's list.
  // `partial`: other structure was still not approved when it was added.
  direct: { type: Boolean, default: false },
  partial: { type: Boolean, default: false },

  submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "LMS-User", default: null },
  submittedByName: { type: String, default: "" },
  submittedByEmail: { type: String, default: "" },
  submittedAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
}, { timestamps: true });

approvalRequestSchema.index({ courseId: 1, overallStatus: 1 });
approvalRequestSchema.index({ refIds: 1 });
approvalRequestSchema.index({ institution: 1, overallStatus: 1 });

module.exports = mongoose.model("Approval-Request", approvalRequestSchema);
