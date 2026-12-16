const express = require("express");
const {
  getAttendance,
  bulkSaveAttendance,
  resetAttendance,
  getAttendanceOverview,
  getAttendanceWindow,
  getAttendanceSummary,
  getAttendanceModuleSchedule,
} = require("../../controllers/courses/attendance");
const { userAuth } = require("../../middlewares/userAuth");
const { attachPocScope, guardCourseWrite } = require("../../middlewares/pocScope");

const router = express.Router();

router.use("/attendance", userAuth, attachPocScope);

// A POC may MARK attendance on the courses in its scope (its institution's
// courses) — same action space as an admin. Reads are still scoped through
// req.pocScope inside the handlers.
router.get("/attendance/overview", getAttendanceOverview);
router.get("/attendance/window/:courseId", getAttendanceWindow);
router.get("/attendance/get/:courseId", getAttendance);
router.get("/attendance/summary/:courseId", getAttendanceSummary);
// Which module the Program Calendar teaches each day — the Module Wise sheet.
router.get("/attendance/module-schedule/:courseId", getAttendanceModuleSchedule);
router.post("/attendance/save/:courseId", guardCourseWrite(), bulkSaveAttendance);
router.delete("/attendance/reset/:courseId", guardCourseWrite(), resetAttendance);

module.exports = router;
