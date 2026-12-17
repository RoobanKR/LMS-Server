// ─── "Feedback form open" — the student notification ─────────────────────────
//
// WHEN. Once per feedback form, the first moment it is open to students:
//
//   active and published (the date rules in FeedbackModal.computeAutoStatus
//     publish a form from its start date/time until its end)
//   start date/time reached, end not yet passed
//   at least one question — a form is created first and its questions added
//     afterwards on Manage Questions, so a form that went live empty is
//     announced when its first questions are saved
//
// Two doors lead there, and both call notifyFeedbackOpen():
//   - a save — the form created, edited, its questions saved, or switched
//     back on (the post-save hook in FeedbackModal);
//   - the clock — the every-minute status cron (cron/feedbackStatusSync.js),
//     for a form whose start date/time arrives with nobody saving it.
// The form is stamped `studentNotification.sentAt` by an atomic claim before
// anything is sent, so the two doors, two servers or two racing saves send it
// once. Unpublishing and publishing again does not send it a second time.
//
// WHO. The students enrolled in the form's own (phase, batch) of the course —
// the same cohort rule that decides who SEES the form (scopeFeedbackToStudent
// in controllers/feedback.js). Never another batch or phase, never staff, and
// suspended / dropped enrolments are skipped. A student who has already
// answered it is not told about it.
//
// Forms that were already open before this shipped are not announced: only a
// form created, or starting, at or after FEEDBACK_NOTIFY_SINCE is.

const FEEDBACK_NOTIFY_SINCE = Date.parse(process.env.FEEDBACK_NOTIFY_SINCE || "2026-12-17T00:00:00+05:30");

// Where the notification opens: the student's Feedback list, which shows every
// open form with its Attend / Done action.
const STUDENT_FEEDBACK_PATH = "/lms/pages/feedback";

const time = (v) => (v ? new Date(v).getTime() : NaN);

// Same key as controllers/feedback.js: a phased course repeats its batch
// names, so the (phase, batch) pair is the cohort.
const cohortKey = (phase, batchName) =>
  `${String(phase || "").trim().toLowerCase()}::${String(batchName || "").trim().toLowerCase()}`;

const coveredByNotify = (fb) =>
  time(fb?.createdAt) >= FEEDBACK_NOTIFY_SINCE || time(fb?.startDate) >= FEEDBACK_NOTIFY_SINCE;

/**
 * Why this form must NOT be announced now — or null when it is due.
 * The reason string is for logs; nothing user-facing reads it.
 */
const feedbackNotifyBlocker = (fb, now = Date.now()) => {
  if (!fb) return "no feedback";
  if (fb.studentNotification?.sentAt) return "already sent";
  if (!coveredByNotify(fb)) return "open before notifications shipped";
  if (fb.isActive !== true || fb.isPublished !== true) return "not published";
  const start = time(fb.startDate);
  if (Number.isFinite(start) && start > now) return "not started";
  const end = time(fb.endDate);
  if (Number.isFinite(end) && end <= now) return "already ended";
  if (!Array.isArray(fb.questions) || fb.questions.length === 0) return "no questions yet";
  return null;
};

// ─── Recipients ─────────────────────────────────────────────────────────────
/**
 * The course's students in the form's cohort, minus those who answered.
 * A form with no batch (older, course-wide forms) reaches every batch, as it
 * is shown to every batch.
 */
async function resolveFeedbackRecipients(fb) {
  const CourseStructure = require("../models/Courses/courseStructureModal");
  const { isStudentUser } = require("./batchResources");

  const course = await CourseStructure.findById(fb.courseId)
    .select("courseName batchAndParticipants")
    .populate({
      path: "batchAndParticipants.users.user",
      select: "_id role",
      populate: { path: "role", select: "originalRole renameRole roleName roleValue" },
    })
    .lean();
  if (!course) return { courseName: "", recipients: [] };

  const wanted = String(fb.batchName || "").trim() ? cohortKey(fb.phase, fb.batchName) : null;
  const answered = new Set(
    (Array.isArray(fb.studentResponses) ? fb.studentResponses : [])
      .map((r) => String(r?.studentId || ""))
      .filter(Boolean)
  );
  const seen = new Set();
  const recipients = [];
  for (const batch of course.batchAndParticipants || []) {
    if (!batch || batch.archivedBySync) continue;
    if (wanted && cohortKey(batch.phase, batch.batchName) !== wanted) continue;
    for (const enrolment of batch.users || []) {
      if (enrolment?.status && enrolment.status !== "active") continue;
      const user = enrolment?.user;
      if (!user?._id || !isStudentUser(user)) continue;
      const id = String(user._id);
      if (seen.has(id) || answered.has(id)) continue;
      seen.add(id);
      recipients.push(user._id);
    }
  }
  return { courseName: course.courseName || "", recipients };
}

// ─── Message ────────────────────────────────────────────────────────────────
const batchLabelOf = (fb) =>
  [String(fb.phase || "").trim(), String(fb.batchName || "").trim()].filter(Boolean).join(" · ");

/** The bell row: which form, which course and batch, until when. */
const buildFeedbackNotification = (fb, courseName, now = new Date()) => {
  const { formatWhen } = require("./assignmentStudentNotify");
  const end = time(fb.endDate);
  return {
    title: `New feedback form: ${fb.feedbackTitle || "Feedback"}`,
    message: [
      courseName || "",
      batchLabelOf(fb),
      Number.isFinite(end) ? `Open until ${formatWhen(fb.endDate)}` : "Please share your feedback",
    ].filter(Boolean).join(" · "),
    type: "info",
    relatedEntity: "feedback",
    relatedEntityId: fb._id,
    isRead: false,
    metadata: {
      kind: "feedback_available",
      courseId: String(fb.courseId),
      feedbackId: String(fb._id),
      phase: String(fb.phase || ""),
      batchName: String(fb.batchName || ""),
      redirectUrl: STUDENT_FEEDBACK_PATH,
    },
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
  };
};

// ─── Send ───────────────────────────────────────────────────────────────────
/**
 * Announce `fb` to its batch if it is due. Safe to call on every save and
 * every cron tick: a form that is not due costs no query, and the atomic
 * claim makes the send happen once. Never throws.
 */
async function notifyFeedbackOpen(fb) {
  try {
    if (feedbackNotifyBlocker(fb)) return null;

    const Feedback = require("../models/FeedbackModal");
    const User = require("../models/UserModel");
    const now = new Date();

    // Claim the one-time send. The filter repeats the live checks, so a form
    // switched off between the read and here is not claimed.
    const claimed = await Feedback.findOneAndUpdate(
      {
        _id: fb._id,
        "studentNotification.sentAt": null,
        isActive: true,
        isPublished: true,
        "questions.0": { $exists: true },
      },
      { $set: { "studentNotification.sentAt": now } },
      { new: true, projection: { courseId: 1, feedbackTitle: 1, phase: 1, batchName: 1, endDate: 1, "studentResponses.studentId": 1 } }
    ).lean();
    if (!claimed) return null; // sent by another save / tick, or no longer live

    const { courseName, recipients } = await resolveFeedbackRecipients(claimed);
    let delivered = 0;
    if (recipients.length) {
      const notification = buildFeedbackNotification(claimed, courseName, now);
      // One write for the whole batch, newest first — as addNotification does.
      const res = await User.updateMany(
        { _id: { $in: recipients } },
        { $push: { notifications: { $each: [notification], $position: 0 } }, $inc: { unreadNotificationCount: 1 } }
      );
      delivered = res.modifiedCount || 0;
    }

    await Feedback.updateOne(
      { _id: claimed._id },
      { $set: { "studentNotification.recipients": recipients.length, "studentNotification.delivered": delivered } }
    );
    console.log(
      `[feedback-notify] "${claimed.feedbackTitle}" course=${claimed.courseId} ` +
      `batch="${batchLabelOf(claimed) || "all"}" students=${recipients.length} delivered=${delivered}`
    );
    return { recipients: recipients.length, delivered };
  } catch (err) {
    console.warn("[feedback-notify] send failed:", err.message);
    return null;
  }
}

/**
 * The cron's sweep: every form that is open now, has questions and was never
 * announced. One small query a minute when there is nothing to do.
 */
async function notifyDueFeedbacks() {
  const Feedback = require("../models/FeedbackModal");
  const now = new Date();
  const since = new Date(FEEDBACK_NOTIFY_SINCE);
  const due = await Feedback.find({
    "studentNotification.sentAt": null,
    isActive: true,
    isPublished: true,
    startDate: { $lte: now },
    "questions.0": { $exists: true },
    $and: [
      { $or: [{ endDate: null }, { endDate: { $gt: now } }] },
      { $or: [{ createdAt: { $gte: since } }, { startDate: { $gte: since } }] },
    ],
  })
    .select("courseId feedbackTitle phase batchName isActive isPublished startDate endDate createdAt questions._id studentNotification")
    .limit(50)
    .lean();
  let sent = 0;
  for (const fb of due) {
    if (await notifyFeedbackOpen(fb)) sent += 1;
  }
  return sent;
}

module.exports = {
  FEEDBACK_NOTIFY_SINCE,
  feedbackNotifyBlocker,
  resolveFeedbackRecipients,
  buildFeedbackNotification,
  notifyFeedbackOpen,
  notifyDueFeedbacks,
};
