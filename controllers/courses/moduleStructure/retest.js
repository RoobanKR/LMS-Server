const mongoose = require("mongoose");
const User = require("../../../models/UserModel");
const Role = require("../../../models/RoleModel");
const RetestRequest = require("../../../models/Courses/RetestRequestModel");
const ExamSession = require("../../../models/Courses/moduleStructure/ExamSessionModel");
const { isStaffUser } = require("../../../utils/staffAccess");
const { trainersForStudent } = require("../../../utils/notificationRouting");
const socketIO = require("../../../utils/socket");
const CourseStructure = require("../../../models/Courses/courseStructureModal");
const { mergeSectionAcrossBatches } = require("../../../utils/pedagogyScope");

const NODE_MODELS = ["Module1", "SubModule1", "Topic1", "SubTopic1"];

// True when the student sits in one of the course's batches. Such a student
// is on Manage Users' list (exerciseAndQuestion.js getEnrolledStudentsForExercise
// adds the roster) even before they first open the course.
async function onCourseRoster(courseId, userId) {
  const course = await CourseStructure.findById(courseId).select("batchAndParticipants").lean();
  return (course?.batchAndParticipants || []).some((b) =>
    !b?.archivedBySync &&
    (b.users || []).some((m) => String(m?.user?._id || m?.user || "") === String(userId)));
}

// The pedagogy map KEY the exercise is stored under (e.g. "assesment") — the
// key the student's test page files answers under. Manage Users sends the
// LABEL ("Assesment"); a new record filed under the label is never read by
// the test. Looks on `nodeId` when given, else across the course's nodes.
async function pedagogyKeyOf({ courseId, nodeId, exerciseId, category }) {
  const query = nodeId && mongoose.isValidObjectId(String(nodeId)) ? { _id: nodeId } : { courses: courseId };
  for (const name of NODE_MODELS) {
    let Model;
    try { Model = mongoose.model(name); } catch { continue; }
    const docs = await Model.find(query).select(`pedagogy.${category} batchPedagogy`).lean();
    for (const doc of docs) {
      for (const [key, list] of mergeSectionAcrossBatches(doc, category)) {
        if (Array.isArray(list) && list.some((e) => e && String(e._id) === String(exerciseId))) return key;
      }
    }
  }
  return null;
}


// ── POST /retest/request — student submits a retest request ──────────────────
exports.createRetestRequest = async (req, res) => {
  try {
    const studentId = req.user._id || req.user.id;
    const {
      courseId,
      exerciseId,
      exerciseName,
      subcategory,
      nodeId,
      nodeType,
      message,
    } = req.body;

    if (!courseId || !exerciseId || !message || !message.trim()) {
      return res.status(400).json({
        success: false,
        message: "courseId, exerciseId and a non-empty message are required",
      });
    }

    // Block duplicate while a request is still pending for this student+exercise
    const existing = await RetestRequest.findOne({
      courseId,
      exerciseId,
      studentId,
      status: "Pending",
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: "You already have a pending retest request for this assessment.",
        data: existing,
      });
    }

    const student = await User.findById(studentId)
      .select("firstName lastName email")
      .lean();
    const studentName = student
      ? `${student.firstName || ""} ${student.lastName || ""}`.trim()
      : req.body.studentName || "";
    const studentEmail = student?.email || req.body.studentEmail || "";

    const request = await RetestRequest.create({
      courseId,
      exerciseId,
      exerciseName: exerciseName || "",
      subcategory: subcategory || "",
      nodeId: nodeId || "",
      nodeType: nodeType || "",
      studentId,
      studentName,
      studentEmail,
      message: message.trim(),
      status: "Pending",
    });

    // Notify the student's trainers — the staff of the student's batch in this
    // course (see utils/notificationRouting.js) — not every admin. Best-effort:
    // never fails the request.
    const { recipients: trainers } = await trainersForStudent({ courseId, studentId }).catch((e) => {
      console.error("retest recipients failed:", e.message);
      return { recipients: [] };
    });
    await Promise.all(
      trainers.map(async (t) => {
        try {
          const coord = await User.findById(t._id);
          if (!coord || typeof coord.addNotification !== "function") return;
          await coord.addNotification({
            title: "New Retest Request",
            message: `${studentName || "A student"} requested a retest for "${
              exerciseName || "an assessment"
            }": ${message.trim()}`,
            type: "info",
            relatedEntity: "assignment",
            relatedEntityId: mongoose.Types.ObjectId.isValid(exerciseId)
              ? new mongoose.Types.ObjectId(exerciseId)
              : undefined,
            metadata: {
              kind: "retest_request",
              studentName,
              studentEmail,
              exerciseName: exerciseName || "",
              courseId: String(courseId),
              exerciseId: String(exerciseId),
              subcategory: subcategory || "",
              nodeId: nodeId || "",
              nodeType: nodeType || "",
              requestId: String(request._id),
            },
          });
        } catch (e) {
          console.error("notify coordinator failed:", e.message);
        }
      })
    );

    // A Manage Users page open on this test shows the new request at once.
    try {
      socketIO.getIO().to(`assessment_${exerciseId}_teachers`).emit("dashboard:retest_request", {
        studentId: String(request.studentId || ""),
      });
    } catch (e) {
      console.error("retest request broadcast failed:", e.message);
    }

    return res.status(201).json({
      success: true,
      message: "Retest request submitted successfully",
      data: request,
    });
  } catch (error) {
    console.error("createRetestRequest error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /retest/requests/:courseId/:exerciseId — coordinator Request List ────
exports.getRetestRequests = async (req, res) => {
  try {
    const { courseId, exerciseId } = req.params;
    const { status } = req.query;

    if (!courseId || !exerciseId) {
      return res.status(400).json({
        success: false,
        message: "courseId and exerciseId are required",
      });
    }

    const query = { courseId, exerciseId };
    if (status) query.status = status;

    const requests = await RetestRequest.find(query).sort({ createdAt: -1 }).lean();
    return res.status(200).json({ success: true, data: requests });
  } catch (error) {
    console.error("getRetestRequests error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── GET /retest/my-requests/:courseId — student's own requests (pending state) ──
exports.getStudentRetestRequests = async (req, res) => {
  try {
    const studentId = req.user._id || req.user.id;
    const { courseId } = req.params;
    const { exerciseId } = req.query;

    const query = { courseId, studentId };
    if (exerciseId) query.exerciseId = exerciseId;

    const requests = await RetestRequest.find(query).sort({ createdAt: -1 }).lean();
    return res.status(200).json({ success: true, data: requests });
  } catch (error) {
    console.error("getStudentRetestRequests error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ── POST /retest/unlock — coordinator resets a student's submission + grants window ──
exports.unlockAssessment = async (req, res) => {
  try {
    // Staff only: this resets ANY student's attempt and deletes their exam
    // session, and targetUserId comes straight from the body.
    if (!(await isStaffUser(req.user))) {
      return res.status(403).json({
        success: false,
        message: "Only staff can unlock an assessment",
      });
    }

    const coordinatorId = req.user._id || req.user.id;
    const {
      targetUserId,
      courseId,
      exerciseId,
      subcategory,
      category = "You_Do",
      exerciseName,
      retestStart,
      retestEnd,
      requestId,
      nodeId,
    } = req.body;

    if (!targetUserId || !courseId || !exerciseId || !subcategory) {
      return res.status(400).json({
        success: false,
        message: "targetUserId, courseId, exerciseId and subcategory are required",
      });
    }

    const user = await User.findById(targetUserId);
    if (!user) {
      return res.status(404).json({ success: false, message: "Student not found" });
    }

    let courseIndex = user.courses.findIndex(
      (c) => c.courseId && c.courseId.toString() === courseId
    );
    if (courseIndex === -1) {
      // In a batch of this course but never opened it: no `courses` entry
      // yet. Create it, as the first answer save would (answer.js), so the
      // Unlock can be stored. Someone on no batch of the course is refused.
      if (!(await onCourseRoster(courseId, targetUserId))) {
        return res
          .status(404)
          .json({ success: false, message: "Student is not enrolled in this course" });
      }
      user.courses.push({
        courseId: new mongoose.Types.ObjectId(courseId),
        answers: { I_Do: new Map(), We_Do: new Map(), You_Do: new Map() },
      });
      courseIndex = user.courses.length - 1;
    }

    const userCourse = user.courses[courseIndex];
    if (!userCourse.answers) {
      userCourse.answers = { I_Do: new Map(), We_Do: new Map(), You_Do: new Map() };
    }
    if (!userCourse.answers[category]) userCourse.answers[category] = new Map();
    const categoryMap = userCourse.answers[category];

    // Unlock the student's REAL attempt. Manage Users sends the subcategory
    // LABEL ("Assesment") while the student's player filed the attempt under
    // the pedagogy map key ("assesment"); a lookup by the label alone missed
    // it and pushed a second, empty record beside it — the real attempt
    // stayed submitted and the student never got Start back. Find the bucket
    // already holding this exercise, preferring the one with answers in it.
    let bucketKey = subcategory;
    let hasRecord = false;
    if (typeof categoryMap.entries === "function") {
      let best = null;
      for (const [key, arr] of categoryMap.entries()) {
        if (!Array.isArray(arr)) continue;
        const ex = arr.find((e) => e?.exerciseId && e.exerciseId.toString() === exerciseId);
        if (ex && (!best || (ex.questions || []).length > best.count)) {
          best = { key, count: (ex.questions || []).length };
        }
      }
      if (best) { bucketKey = best.key; hasRecord = true; }
    }
    // No attempt on record (missed the test): file the new record where the
    // student's test page will look for it.
    if (!hasRecord) {
      try {
        const key = await pedagogyKeyOf({ courseId, nodeId, exerciseId, category });
        if (key) bucketKey = key;
      } catch (e) {
        console.error("unlock: pedagogy key lookup failed:", e.message);
      }
    }

    let exercisesArray = categoryMap.get(bucketKey) || [];
    if (exercisesArray.toObject) exercisesArray = exercisesArray.toObject();

    const start = retestStart ? new Date(retestStart) : null;
    const end = retestEnd ? new Date(retestEnd) : null;
    // Stamped on EVERY unlock, dates or not: `unlockedAt` is how the student's
    // list tells the kept answers of the previous attempt (pre-filled for the
    // retake) from a fresh submission, so it can show Start again. Without
    // start/end it opens no extra window — the assessment's own schedule
    // still applies.
    const retestWindow = { startDate: start, endDate: end, unlockedAt: new Date(), unlockedBy: coordinatorId };

    const idx = exercisesArray.findIndex(
      (ex) => ex.exerciseId && ex.exerciseId.toString() === exerciseId
    );

    if (idx > -1) {
      // Reset the COUNTERS/state so it's a fresh attempt, but KEEP the previous
      // answers (questions[]) so the retest can pre-fill them — editable, and
      // overwritten on resubmit. (Previously this did `questions = []`, which
      // deleted every stored answer and made the retest start blank.)
      exercisesArray[idx].testSubmissions = 0;
      exercisesArray[idx].userAttempts = 0;
      exercisesArray[idx].status = "in-progress";
      exercisesArray[idx].isLocked = false;
      exercisesArray[idx].lastTestSubmittedAt = null;
      exercisesArray[idx].lateSubmission = false;
      // Why the previous attempt ended (a security limit, time up) is not the
      // retake's: left here, it would be read as the reason for this one.
      exercisesArray[idx].submitType = null;
      exercisesArray[idx].autoSubmitReason = null;
      exercisesArray[idx].retestWindow = retestWindow;
    } else {
      // No prior submission (e.g. missed the test entirely) — create a fresh entry
      exercisesArray.push({
        exerciseId: new mongoose.Types.ObjectId(exerciseId),
        exerciseName: exerciseName || "",
        questions: [],
        status: "in-progress",
        isLocked: false,
        testSubmissions: 0,
        userAttempts: 0,
        subcategory: bucketKey,
        retestWindow,
      });
    }

    categoryMap.set(bucketKey, exercisesArray);
    user.markModified(`courses.${courseIndex}.answers.${category}`);
    await user.save();

    // The previous attempt's exam SESSION (timer + submitted/terminated state)
    // outlives the answer reset, and every You_Do write checks it: while it
    // says "terminated", each save is refused with `attempt_terminal`, so the
    // retake can't keep a line of code. One session exists per student per
    // assessment — removing it makes the retake's Start open a fresh attempt
    // with a full timer.
    try {
      await ExamSession.deleteOne({ assessmentId: String(exerciseId), studentId: String(targetUserId) });
    } catch (e) {
      console.error("reset exam session failed:", e.message);
    }

    // Mark the related request Approved (by id if given, else any pending one)
    let updatedRequest = null;
    const requestPatch = {
      status: "Approved",
      retestStart: start,
      retestEnd: end,
      resolvedAt: new Date(),
      resolvedBy: coordinatorId,
    };
    if (requestId) {
      updatedRequest = await RetestRequest.findByIdAndUpdate(requestId, requestPatch, {
        new: true,
      });
    } else {
      updatedRequest = await RetestRequest.findOneAndUpdate(
        { courseId, exerciseId, studentId: targetUserId, status: "Pending" },
        requestPatch,
        { new: true }
      );
    }

    // Notify the student (best-effort)
    try {
      const windowText =
        start && end
          ? ` Available from ${start.toLocaleString()} to ${end.toLocaleString()}.`
          : "";
      await user.addNotification({
        title: "Assessment Unlocked",
        message: `Your retest for "${exerciseName || "an assessment"}" has been unlocked.${windowText}`,
        type: "success",
        relatedEntity: "assignment",
        relatedEntityId: mongoose.Types.ObjectId.isValid(exerciseId)
          ? new mongoose.Types.ObjectId(exerciseId)
          : undefined,
        metadata: {
          exerciseName: exerciseName || "",
          courseId: String(courseId),
          exerciseId: String(exerciseId),
        },
      });
    } catch (e) {
      console.error("notify student failed:", e.message);
    }

    // Every trainer page open on this test (Manage Users) reloads the
    // student's row: back to Not Started, with their own window if one was set.
    try {
      socketIO.getIO().to(`assessment_${exerciseId}_teachers`).emit("dashboard:student_reset", {
        studentId: String(targetUserId),
      });
    } catch (e) {
      console.error("unlock broadcast failed:", e.message);
    }

    return res.status(200).json({
      success: true,
      message: "Assessment unlocked for the student",
      data: { request: updatedRequest, retestWindow },
    });
  } catch (error) {
    console.error("unlockAssessment error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
