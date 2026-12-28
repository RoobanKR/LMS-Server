// Course access — may students open this course right now?
//
// Set for the whole course on the Participants page (Course access): a switch
// that closes it at once, and optional dates it opens from / closes at. Stored
// as `accessControl` on the course. A course with nothing set is open, so
// courses made before this existed are unchanged.
//
// A student whose own enrolment is suspended or dropped is refused the same way.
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
  enrolment: "You're not allowed in this course. Please contact administration.",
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

// Same rule as the client's enrollmentStatusOf: a student sits in one batch per
// phase, so an active (or completed) enrolment anywhere keeps the course open.
// No status, or not on the roster at all, is not a block.
const enrolmentBlocked = (course, userId) => {
  const held = new Set();
  for (const batch of course?.batchAndParticipants || []) {
    for (const entry of batch?.users || []) {
      if (entry?.status && String(entry.user?._id || entry.user || "") === String(userId)) {
        held.add(String(entry.status).toLowerCase());
      }
    }
  }
  return held.size > 0 && !held.has("active") && !held.has("completed");
};

/** The 403 body when `user` is a student who may not open this course, else
 *  null. Needs accessControl and batchAndParticipants on the course. */
const closedForUser = async (user, course) => {
  const access = course?.accessControl;
  const reason = enrolmentBlocked(course, user?._id) ? "enrolment" : closedReason(access);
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
    const course = await CourseStructure.findById(courseId)
      .select("accessControl batchAndParticipants.users.user batchAndParticipants.users.status")
      .lean();
    const closed = await closedForUser(req.user, course);
    return closed ? res.status(403).json(closed) : next();
  } catch (error) {
    console.error("refuseClosedCourse:", error.message);
    return res.status(500).json({ success: false, message: "Could not check course access" });
  }
};

module.exports = { closedReason, closedForUser, refuseClosedCourse };
