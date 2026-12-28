// Course access — may students open this course right now?
//
// Set for the whole course on the Participants page (Course access): a switch
// that closes it at once, and optional dates it opens from / closes at. Stored
// as `accessControl` on the course. A course with nothing set is open, so
// courses made before this existed are unchanged.
//
// Only STUDENTS are held to it: trainers and admins keep the course for
// marking and reports. The course stays on the student's list, shown as
// closed; what is refused is opening it and starting a test in it.
const mongoose = require("mongoose");
const CourseStructure = require("../models/Courses/courseStructureModal");

/** null while open, else "disabled" | "not_started" | "ended". */
const closedReason = (access, now = new Date()) => {
  if (!access) return null;
  if (access.disabled) return "disabled";
  if (access.startAt && now < new Date(access.startAt)) return "not_started";
  if (access.endAt && now >= new Date(access.endAt)) return "ended";
  return null;
};

const MESSAGES = {
  disabled: "Access to this course is turned off. Please contact administration.",
  not_started: "This course is not open yet.",
  ended: "Access to this course has ended. Please contact administration.",
};

const closedBody = (reason, access) => ({
  success: false,
  code: "COURSE_CLOSED",
  reason,
  startAt: access?.startAt || null,
  message: MESSAGES[reason],
});

/** The 403 body when `user` is a student and the course is closed, else null. */
const closedForUser = async (user, access) => {
  const reason = closedReason(access);
  if (!reason) return null;
  // Required here: approvalWorkflow pulls in models and mail.
  const { isStudentRequester } = require("./approvalWorkflow");
  return (await isStudentRequester(user)) ? closedBody(reason, access) : null;
};

/** Route guard, after the caller is identified. */
const refuseClosedCourse = (courseIdOf = (req) => req.params.courseId) => async (req, res, next) => {
  try {
    const courseId = String(courseIdOf(req) || "");
    // A missing or malformed id is the controller's to answer.
    if (!mongoose.Types.ObjectId.isValid(courseId)) return next();
    const course = await CourseStructure.findById(courseId).select("accessControl").lean();
    const closed = await closedForUser(req.user, course?.accessControl);
    return closed ? res.status(403).json(closed) : next();
  } catch (error) {
    console.error("refuseClosedCourse:", error.message);
    return res.status(500).json({ success: false, message: "Could not check course access" });
  }
};

module.exports = { closedReason, closedForUser, refuseClosedCourse };
