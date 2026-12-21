const mongoose = require("mongoose");

// ─── Assessment activity log ────────────────────────────────────────────────
// One document per thing a student did in a test, or that happened to their
// attempt: Start clicked, instructions ticked, test started or reopened, a
// question submitted, a tab switch, a security try, going offline and back,
// the tab closed, the test finished or handed in by the server. The Live
// Dashboard's Activity log reads it (utils/assessmentActivityLog.js has the
// event list and writes every entry).
const assessmentActivityLogSchema = new mongoose.Schema(
  {
    assessmentId: { type: String, required: true },
    studentId:    { type: String, required: true },
    courseId:     { type: String, default: null },

    // What happened (see EVENTS in utils/assessmentActivityLog.js).
    type:     { type: String, required: true },
    // "flow" | "security" | "connection" — how the log groups it.
    category: { type: String, required: true },
    // The security setting a security entry belongs to: tabSwitch,
    // fullscreenExit, copyPaste, devTools, print, refresh, screenshot,
    // backNavigation, multipleFaces, noFace.
    kind:     { type: String, default: null },

    questionId: { type: String, default: null },
    // Short free text: an auto-submit's reason, a question's title…
    detail:     { type: String, default: "" },
    // Counts the entry carries (2 of 3 tab switches, 12 s away…).
    count:   { type: Number, default: null },
    limit:   { type: Number, default: null },
    seconds: { type: Number, default: null },

    // "client" (the test page told us) or "server" (the server saw it).
    source: { type: String, enum: ["client", "server"], default: "server" },
    // The system (browser) it came from: a short hash of the page's own id
    // (the lms_device_id cookie the one-system lock uses) and "Chrome on
    // Windows". The log numbers a student's systems System 1, 2… when they
    // used more than one. null: the server's own doing (a hand-in).
    systemId:    { type: String, default: null },
    systemLabel: { type: String, default: "" },
    // The IP address it reached the server from (systems on one network
    // share it). "": none (the server's own doing).
    ip: { type: String, default: "" },
    // When it happened, by the server's clock (a client time is corrected
    // for the page's clock offset).
    at: { type: Date, required: true },
    // The page's own id for an entry it sent, so a retry (an offline queue
    // sent twice) is stored once.
    clientEventId: { type: String, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// The dashboard's log: newest first, for the assessment or one student.
assessmentActivityLogSchema.index({ assessmentId: 1, at: -1, _id: -1 });
assessmentActivityLogSchema.index({ assessmentId: 1, studentId: 1, at: -1, _id: -1 });
assessmentActivityLogSchema.index(
  { studentId: 1, clientEventId: 1 },
  { unique: true, partialFilterExpression: { clientEventId: { $type: "string" } } }
);

module.exports = mongoose.model("AssessmentActivityLog", assessmentActivityLogSchema);
