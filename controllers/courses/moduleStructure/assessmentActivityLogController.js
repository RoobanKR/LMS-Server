// ─── Assessment activity log routes ─────────────────────────────────────────
// POST /api/assessment/activity-log — a test page's own entries (Start
//   clicked, network off / on, back in the tab, the page closed…), queued
//   while it was offline. Stored for the caller.
//   { assessmentId, courseId?, sentAt, events: [{ id, type, at, deviceId,
//     kind?, questionId?, detail?, count?, limit?, seconds? }] }  (at most 50)
// GET  /api/assessment/activity-log — the Live Dashboard's log, staff only.
//   ?assessmentId&studentId?&systemId?&categories=flow,connection
//   &kinds=tabSwitch,…&types=offline,…&before=<entry id>&limit=100
//   The first page (no `before`) also carries `systems`: the systems each
//   student used, in the order they first appeared.
// See utils/assessmentActivityLog.js.

const activityLog = require("../../../utils/assessmentActivityLog");
const { isStudentUser } = require("../../../utils/batchResources");

const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20);

exports.postActivityLog = async (req, res) => {
  try {
    const studentId = String(req.user?._id || "");
    const { assessmentId, courseId, events, sentAt } = req.body || {};
    if (!studentId) return res.status(401).json({ success: false, message: "Unauthenticated" });
    if (!assessmentId) return res.status(400).json({ success: false, message: "assessmentId is required" });
    if (!Array.isArray(events)) return res.status(400).json({ success: false, message: "events must be a list" });
    const stored = await activityLog.recordClientBatch({
      assessmentId: String(assessmentId), studentId, courseId, events, sentAt,
      userAgent: req.headers ? req.headers["user-agent"] : undefined,
      ip: activityLog.ipOf(req.headers, (req.socket && req.socket.remoteAddress) || req.ip),
    });
    return res.status(200).json({ success: true, stored });
  } catch (err) {
    console.error("postActivityLog error:", err);
    return res.status(500).json({ success: false, message: "Failed to store the activity" });
  }
};

exports.getActivityLog = async (req, res) => {
  try {
    if (!req.user?._id) return res.status(401).json({ success: false, message: "Unauthenticated" });
    // A student never reads the log (their own neither: it is the proctor's).
    if (isStudentUser(req.user)) return res.status(403).json({ success: false, message: "Staff only" });
    const { assessmentId, studentId, systemId, categories, kinds, types, before, limit } = req.query || {};
    if (!assessmentId) return res.status(400).json({ success: false, message: "assessmentId is required" });
    const page = await activityLog.readLog({
      assessmentId: String(assessmentId),
      studentId: studentId ? String(studentId) : null,
      systemId: systemId ? String(systemId) : null,
      categories: list(categories),
      kinds: list(kinds),
      types: list(types),
      before: before ? String(before) : null,
      limit,
    });
    const systems = before ? undefined : await activityLog.readSystems({
      assessmentId: String(assessmentId), studentId: studentId ? String(studentId) : null,
    });
    return res.status(200).json({ success: true, ...page, ...(systems ? { systems } : {}), serverNow: new Date() });
  } catch (err) {
    console.error("getActivityLog error:", err);
    return res.status(500).json({ success: false, message: "Failed to load the activity log" });
  }
};
