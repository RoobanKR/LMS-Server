const mongoose = require("mongoose");

// ─── Exam Device Lock ──────────────────────────────────────────────────────
// Which system a student has a test open on: one record per (student, test).
// A test — We Do or You Do: assessment, practice, practical — can be open on
// ONE system at a time. The open test page refreshes `lastSeenAt` every 20 s;
// a record not refreshed for a minute is free, so a student whose system
// shut down can continue on another one. See utils/examDeviceLock.js.
const examDeviceLockSchema = new mongoose.Schema(
  {
    studentId: { type: String, required: true },
    // The exercise _id, as a String (the same id the test page's URL carries).
    exerciseId: { type: String, required: true },
    // The browser's own id (the client keeps it in a cookie): one system.
    deviceId: { type: String, required: true },
    // "Chrome on Windows" — shown to the student on the other system.
    deviceLabel: { type: String, default: "" },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

examDeviceLockSchema.index({ studentId: 1, exerciseId: 1 }, { unique: true });
// Housekeeping only: freshness is decided by utils/examDeviceLock.js.
examDeviceLockSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

module.exports = mongoose.model("ExamDeviceLock", examDeviceLockSchema);
