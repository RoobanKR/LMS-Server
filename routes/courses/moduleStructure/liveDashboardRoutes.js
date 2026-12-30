const express = require("express");
const router = express.Router();
const { userAuth } = require("../../../middlewares/userAuth");
const { requireStaff } = require("../../../middlewares/requireStaff");
const { attachPocScope } = require("../../../middlewares/pocScope");
const {
  getLiveDashboard,
  getStudentDetails,
  getMessages,
  sendMessage,
  markMessagesRead,
  getLiveSessionsList,
  getLiveDashboardTimers,
  acknowledgeAssessment,
} = require("../../../controllers/courses/moduleStructure/liveDashboard");
const { getActivityLog, postActivityLog } = require("../../../controllers/courses/moduleStructure/assessmentActivityLogController");
const { getStudentFilesSummary, downloadStudentFiles } = require("../../../controllers/courses/moduleStructure/studentFiles");

router.get("/api/assessment/live-dashboard", userAuth, requireStaff, getLiveDashboard);
// Timer + Present/Absent refresh (the page asks every 20 s).
router.get("/api/assessment/live-dashboard/timers", userAuth, requireStaff, getLiveDashboardTimers);
// The student ticked "I've read the instructions" (You Do instructions page).
router.post("/api/assessment/acknowledge", userAuth, acknowledgeAssessment);
router.get("/api/assessment/student-details", userAuth, requireStaff, getStudentDetails);
router.get("/api/assessment/messages", userAuth, getMessages);
// Staff → one student: the dashboard's Send Message and Request for Retest.
router.post("/api/assessment/messages", userAuth, sendMessage);
// Activity log: the test page's own entries (POST), the dashboard's log (GET,
// staff only). See utils/assessmentActivityLog.js.
router.post("/api/assessment/activity-log", userAuth, postActivityLog);
router.get("/api/assessment/activity-log", userAuth, getActivityLog);
router.post("/api/assessment/messages/read", userAuth, markMessagesRead);
// An Other exercise's ⋮ › Download files: every student's uploads in one ZIP
// (staff only, checked in the controller).
router.get("/api/assessment/student-files", userAuth, getStudentFilesSummary);
router.get("/api/assessment/student-files/download", userAuth, downloadStudentFiles);

// Live Dashboard list page — one row per You_Do assessment across every course
// the caller can see. POC scoping is required here because the endpoint spans
// courses (the per-assessment routes above already ride on a courseId/nodeId
// the guard middlewares check individually).
router.get("/api/live-dashboard/sessions", userAuth, requireStaff, attachPocScope, getLiveSessionsList);

module.exports = router;
