const mongoose = require("mongoose");

// ─── Exam Session ──────────────────────────────────────────────────────────
// One record per (assessment, student). Drives the teacher Live Dashboard.
// assessmentId === the exercise _id (assessments are embedded exercises in the
// pedagogy tree, so we store the id as a String for reliable matching against
// query params and socket payloads).
const examSessionSchema = new mongoose.Schema(
  {
    assessmentId:   { type: String, required: true, index: true },
    studentId:      { type: String, required: true, index: true },

    joinedAt:       { type: Date, default: Date.now },
    submittedAt:    { type: Date, default: null },

    // ── Attempt lifecycle (Recovery & Resume) ─────────────────────────────
    // startedAt is stamped once by /courses/attempt/start and NEVER overwritten
    // — refreshing / reopening the assessment reuses this timestamp so the
    // student can't reset their timer. joinedAt above still moves whenever
    // the student re-enters, so the two together tell the story of the
    // attempt (started once, joined/reconnected N times).
    startedAt:       { type: Date, default: null },
    // Total duration (seconds) the exercise allows for the whole attempt,
    // stamped once at start. Together with `lastSubmittedAt` this drives the
    // elapsed-time timer: `remaining = totalDurationSeconds - max(0,
    // (lastSubmittedAt || startedAt) - startedAt)`. `null` when the exercise
    // has no timer configured.
    totalDurationSeconds: { type: Number, default: null },
    // Moment of the most recent question submission. Freezes the clock — time
    // between the last submit and now doesn't count against the student, so
    // leaving/reopening the assessment doesn't burn time. Written by
    // submitAnswer + submitMultipleFiles on every question submission.
    lastSubmittedAt:      { type: Date, default: null },
    // Deprecated wall-clock deadline. Kept on the model so pre-existing rows
    // don't break, but no longer authoritative — the new elapsed-time model
    // uses `totalDurationSeconds` + `lastSubmittedAt` instead. Read paths
    // fall back to this only for legacy rows without totalDurationSeconds.
    serverExpiresAt:      { type: Date, default: null },
    // ── Clock: time used while the test is open (utils/attemptClock.js) ───
    // Closing the test and reopening it resumes with the time it had left.
    // usedSeconds = earlier stretches; activeSince = the open stretch's start;
    // lastBeatAt = the page's last heartbeat. No default on usedSeconds: rows
    // without it predate this clock and keep the freeze-at-last-answer rule.
    usedSeconds:          { type: Number },
    activeSince:          { type: Date, default: null },
    lastBeatAt:           { type: Date, default: null },
    // ── Resume permission gate ─────────────────────────────────────────────
    // Closing and reopening the test resumes it straight away (2026-12-06);
    // leaving no longer arms the gate. `rejected` (a trainer's Reject on the
    // Live Dashboard) still keeps the student out until approved, and
    // `approved_for_resume` is consumed by the next start. `awaiting_approval`
    // rows armed before then resume on their next start.
    resumeState: {
      type: String,
      enum: ["active", "awaiting_approval", "approved_for_resume", "rejected"],
      default: "active",
      index: true,
    },
    resumeRequestedAt: { type: Date, default: null },
    resumeApprovedAt:  { type: Date, default: null },
    resumeApprovedBy:  { type: String, default: null }, // trainer's userId
    // Attempt lifecycle, distinct from the socket-presence `inProgress` flag
    // below. `active`  → resume path applies.
    //                    `submitted`   → student pressed Submit (terminal).
    //                    `terminated`  → server ended the attempt (timer expiry
    //                                    OR a proctor / admin action).
    status: {
      type: String,
      enum: ["active", "submitted", "terminated"],
      default: "active",
      index: true,
    },
    // Why the attempt ended. `submit` for user-initiated; `timer` for the
    // sweep job's expiry finalisation; `security` reserved for future
    // proctoring integration. Null while status === 'active'.
    terminationReason: {
      type: String,
      enum: ["submit", "timer", "security", null],
      default: null,
    },
    // The security rule that ended the attempt ("Terminated" on the Live
    // Dashboard), saved as it ends: code (tabSwitch, noFace, multipleFaces,
    // other), the page's own reason, and the count against the limit. Null:
    // submitted, timed out, still under way, or ended before this was kept.
    // See utils/misuseEnd.js.
    misuseEnd: {
      type: new mongoose.Schema({
        code:   { type: String, required: true },
        reason: { type: String, default: "" },
        count:  { type: Number, default: null },
        limit:  { type: Number, default: null },
        at:     { type: Date, default: null },
      }, { _id: false }),
      default: null,
    },

    isOnline:       { type: Boolean, default: true },
    lastActivityAt: { type: Date, default: Date.now },

    totalQuestions:    { type: Number, default: 0 },
    completedCount:    { type: Number, default: 0 },
    notAttemptedCount: { type: Number, default: 0 },

    // current question the student is viewing (for the details view)
    currentQuestionId: { type: String, default: null },

    // Where the test lives, as the start request named it: lets the server
    // hand in an attempt nobody came back to (utils/abandonedAttemptSweep.js).
    courseId:    { type: String, default: null },
    nodeId:      { type: String, default: null },
    nodeType:    { type: String, default: null },
    category:    { type: String, default: null },
    subcategory: { type: String, default: null },
    // When the server handed the attempt in because the student never came
    // back to it before the test closed (null = handed in by the student),
    // and when it first tried (a failing judge is retried for 6 hours).
    autoClosedAt:  { type: Date, default: null },
    handInTriedAt: { type: Date, default: null },

    // Live socket-presence flag — true while the student's browser tab is
    // connected. The 30 s grace timer in liveDashboardSocket.js flips this
    // to false on disconnect. This is NOT the attempt-lifecycle signal —
    // use `status` above for that.
    inProgress: { type: Boolean, default: true },

    // ── Live Screen Monitoring ──────────────────────────────────────────────
    // Whether the student is currently sharing their screen, and how many
    // proctoring warnings/violations they have accumulated.
    isSharingScreen: { type: Boolean, default: false },
    warningCount:    { type: Number, default: 0 },

    // ── Tab switches (Security › Prevent Tab Switching) ─────────────────────
    // Every time the test tab is hidden. Counted here across reloads, so the
    // trainer's live dashboard can flag the row (liveDashboardSocket.js
    // `student:tab_switch`); the limit is the test's own "Allow up to".
    tabSwitchCount:  { type: Number, default: 0 },
    tabSwitchLimit:  { type: Number, default: null },
    lastTabSwitchAt: { type: Date, default: null },
    // When the count reached the limit (not stamped while the page runs in
    // test mode). An attempt still active a little later is ended by the
    // server (utils/attemptSecurityEnd.js), and never offered as Resume.
    tabLimitReachedAt: { type: Date, default: null },

    // ── Other security settings ──────────────────────────────────────────────
    // Tries of what an enabled setting blocks (copy / paste, developer tools,
    // print, refresh, Back, leaving fullscreen) and failed face checks, by
    // kind, plus the latest one, so the trainer's live dashboard can flag the
    // row (liveDashboardSocket.js `student:security_violation`).
    securityViolations: { type: Map, of: Number, default: undefined },
    lastViolationAt:    { type: Date, default: null },
    lastViolationType:  { type: String, default: null },
  },
  { timestamps: true }
);

// One session per student per assessment.
examSessionSchema.index({ assessmentId: 1, studentId: 1 }, { unique: true });
// Sweep job in liveDashboardSocket.js scans `status: 'active'` sessions past
// their `serverExpiresAt` — this compound index makes that query cheap. Still
// used by the legacy wall-clock fallback for pre-existing rows.
examSessionSchema.index({ status: 1, serverExpiresAt: 1 });
// The new elapsed-time sweep scans on (status, startedAt, lastSubmittedAt).
// Same index shape — mongo can prefix-match the first two columns.
examSessionSchema.index({ status: 1, startedAt: 1 });

module.exports = mongoose.model("ExamSession", examSessionSchema);
