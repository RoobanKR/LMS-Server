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
//   - the clock — a timer set for the form's start date/time (see "Right on
//     time" below), with the every-minute status cron
//     (cron/feedbackStatusSync.js) as the safety net, for a form whose start
//     arrives with nobody saving it.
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
// LIVE. Besides the bell row saved on each student, the send is pushed over
// the socket to each student's own room (user-<id>, joined on connect in
// server.js): "new-notification" (the bell row — the app shows it at the top
// of whatever page is open) and "feedback:available" (so the Feedback list
// and the course's Feedback button appear without a refresh).
//
// Forms that were already open before this shipped are not announced: only a
// form created, or starting, at or after FEEDBACK_NOTIFY_SINCE is.

const mongoose = require("mongoose");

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
  if (fb.isDraft === true) return "not finished yet";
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

// ─── Live push ──────────────────────────────────────────────────────────────
/**
 * The send, pushed to the students who are online now: the bell row, and the
 * form's ids so their Feedback list / button refresh. Students who are
 * offline see the bell row next time. Never throws.
 */
function pushLive(recipients, notification, fb) {
  try {
    let io = null;
    try { io = require("./socket").getIO(); } catch { io = global.io || null; }
    if (!io || !recipients.length) return 0;
    const rooms = recipients.map((id) => `user-${id}`);
    io.to(rooms).emit("new-notification", {
      ...notification,
      _id: String(notification._id),
      relatedEntityId: String(notification.relatedEntityId || ""),
      createdAt: new Date(notification.createdAt).toISOString(),
      updatedAt: new Date(notification.updatedAt).toISOString(),
      expiresAt: new Date(notification.expiresAt).toISOString(),
    });
    io.to(rooms).emit("feedback:available", {
      feedbackId: String(fb._id),
      courseId: String(fb.courseId),
      phase: String(fb.phase || ""),
      batchName: String(fb.batchName || ""),
      title: fb.feedbackTitle || "Feedback",
    });
    return rooms.length;
  } catch (err) {
    console.warn("[feedback-notify] live push failed:", err.message);
    return 0;
  }
}

// ─── Send ───────────────────────────────────────────────────────────────────
/**
 * Announce `fb` to its batch if it is due. Safe to call on every save and
 * every cron tick: a form that is not due costs no query, and the atomic
 * claim makes the send happen once. Never throws.
 */
async function notifyFeedbackOpen(fb) {
  try {
    if (feedbackNotifyBlocker(fb)) return null;
    // Waiting for approval: the final approval calls this again.
    if (await require("./courseApproval").anyHeld([fb._id])) return null;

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
      // Its id made here, so the live copy names the same row the bell lists.
      const notification = { _id: new mongoose.Types.ObjectId(), ...buildFeedbackNotification(claimed, courseName, now) };
      // One write for the whole batch, newest first — as addNotification does.
      const res = await User.updateMany(
        { _id: { $in: recipients } },
        { $push: { notifications: { $each: [notification], $position: 0 } }, $inc: { unreadNotificationCount: 1 } }
      );
      delivered = res.modifiedCount || 0;
      pushLive(recipients, notification, claimed);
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

// ─── Reminder ("feedback pending") ──────────────────────────────────────────
//
// Sent by staff from Student Responses to the students they tick (or the one
// row's Remind) who have not answered yet. The same reach rule as the "open"
// notification decides who can get it — the form's own (phase, batch), an
// active student enrolment, not answered — so a pick outside it is skipped,
// never notified. Unlike "open", a reminder can go any number of times, but
// a student reminded in the last REMIND_COOLDOWN_MS is skipped, so a double
// click or two staff clicking together send one.
const REMIND_COOLDOWN_MS = 2 * 60 * 1000;

/** Why reminders can't go out for this form now — or null when they can. */
const feedbackRemindBlocker = (fb, now = Date.now()) => {
  if (!fb) return "Feedback not found";
  if (fb.isDraft === true) return "This form isn't finished yet";
  if (fb.isActive !== true || fb.isPublished !== true) return "This form isn't published";
  const start = time(fb.startDate);
  if (Number.isFinite(start) && start > now) return "This form hasn't started yet";
  const end = time(fb.endDate);
  if (Number.isFinite(end) && end <= now) return "This form has already ended";
  if (!Array.isArray(fb.questions) || fb.questions.length === 0) return "This form has no questions yet";
  return null;
};

/** The bell row: as "open", titled as a reminder. */
const buildFeedbackReminder = (fb, courseName, now = new Date(), content = {}) => {
  const base = buildFeedbackNotification(fb, courseName, now);
  return {
    ...base,
    title: content.title || `Reminder: please fill in "${fb.feedbackTitle || "Feedback"}"`,
    message: content.message || base.message,
    type: "warning",
    metadata: { ...base.metadata, kind: "feedback_reminder" },
  };
};

const REMIND_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;

// Claim the individual pending student before delivering either channel.
// This also avoids replacing the entire reminder array when staff send to
// different students at the same time.
async function claimReminder(Feedback, feedbackId, studentId, claimToken) {
  const now = new Date();
  const base = {
    _id: feedbackId,
    isActive: true,
    isPublished: true,
    isDraft: { $ne: true },
    "studentResponses.studentId": { $ne: studentId },
  };
  const existing = await Feedback.updateOne(
    {
      ...base,
      studentReminders: { $elemMatch: {
        studentId,
        lastAt: { $not: { $gt: new Date(now.getTime() - REMIND_COOLDOWN_MS) } },
        claimedAt: { $not: { $gt: new Date(now.getTime() - REMIND_CLAIM_TIMEOUT_MS) } },
      } },
    },
    { $set: { "studentReminders.$[reminder].claimToken": claimToken, "studentReminders.$[reminder].claimedAt": now } },
    { arrayFilters: [{ "reminder.studentId": studentId }] }
  );
  if (existing.matchedCount) return true;
  const created = await Feedback.updateOne(
    { ...base, "studentReminders.studentId": { $ne: studentId } },
    { $push: { studentReminders: { studentId, claimToken, claimedAt: now, count: 0 } } }
  );
  return !!created.matchedCount;
}

async function finishReminder(Feedback, feedbackId, studentId, claimToken, success) {
  const update = {
    $unset: { "studentReminders.$[reminder].claimToken": "", "studentReminders.$[reminder].claimedAt": "" },
  };
  if (success) {
    update.$set = { "studentReminders.$[reminder].lastAt": new Date() };
    update.$inc = { "studentReminders.$[reminder].count": 1 };
  }
  await Feedback.updateOne(
    { _id: feedbackId, studentReminders: { $elemMatch: { studentId, claimToken } } },
    update,
    { arrayFilters: [{ "reminder.studentId": studentId, "reminder.claimToken": claimToken }] }
  );
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
));

function feedbackReminderEmail(notification) {
  let link;
  try {
    link = new URL(STUDENT_FEEDBACK_PATH, process.env.BASE_URL || "https://smartclifflms.tech").toString();
  } catch {
    link = `https://smartclifflms.tech${STUDENT_FEEDBACK_PATH}`;
  }
  return {
    subject: notification.title,
    body: `<div style="font-family:Arial,sans-serif;color:#1f2937;line-height:1.6">
      <h2 style="font-size:18px;margin:0 0 12px">${escapeHtml(notification.title)}</h2>
      <p style="white-space:pre-wrap;margin:0 0 18px">${escapeHtml(notification.message)}</p>
      <a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;border-radius:6px;background:#c2540f;color:#fff;text-decoration:none;font-weight:600">Open feedback</a>
    </div>`,
  };
}

/** Deliver selected channels, counting actual successful recipients. */
async function remindFeedbackStudents(feedbackId, studentIds, options = {}) {
  const Feedback = require("../models/FeedbackModal");
  const User = require("../models/UserModel");
  const channels = options.channels || { dashboard: true, email: false };

  const fb = await Feedback.findById(feedbackId)
    .select("courseId feedbackTitle phase batchName isActive isPublished isDraft startDate endDate questions._id studentResponses.studentId studentReminders")
    .lean();
  if (!fb) return { error: "Feedback not found", status: 404 };
  const blocked = feedbackRemindBlocker(fb);
  if (blocked) return { error: blocked, status: 400 };
  if (await require("./courseApproval").anyHeld([fb._id])) return { error: "This feedback is waiting for approval", status: 400 };

  const wanted = [...new Set((Array.isArray(studentIds) ? studentIds : []).map((v) => String(v || "")).filter(Boolean))];
  const answered = new Set(
    (Array.isArray(fb.studentResponses) ? fb.studentResponses : []).map((r) => String(r?.studentId || "")).filter(Boolean)
  );
  const { courseName, recipients } = await resolveFeedbackRecipients(fb);
  const reachable = new Map(recipients.map((id) => [String(id), id]));
  const last = new Map(
    (Array.isArray(fb.studentReminders) ? fb.studentReminders : []).map((r) => [String(r?.studentId || ""), r])
  );

  const now = new Date();
  const skipped = { answered: 0, notInBatch: 0, justReminded: 0 };
  const to = [];
  for (const id of wanted) {
    if (answered.has(id)) { skipped.answered += 1; continue; }
    if (!reachable.has(id)) { skipped.notInBatch += 1; continue; }
    const prev = last.get(id);
    if (prev && now.getTime() - time(prev.lastAt) < REMIND_COOLDOWN_MS) {
      skipped.justReminded += 1;
      continue;
    }
    to.push(reachable.get(id));
  }

  const emails = new Map();
  if (channels.email && to.length) {
    const users = await User.find({ _id: { $in: to } }).select("_id email").lean();
    users.forEach((user) => emails.set(String(user._id), user.email));
  }
  const mailer = channels.email ? require("./sendEmail") : null;
  const notification = buildFeedbackReminder(fb, courseName, now, options);
  const email = channels.email ? feedbackReminderEmail(notification) : null;
  let sent = 0;
  const delivery = { dashboard: 0, email: 0, dashboardFailed: 0, emailFailed: 0, missingEmail: 0 };

  for (const studentId of to) {
    const claimToken = String(new mongoose.Types.ObjectId());
    if (!await claimReminder(Feedback, fb._id, studentId, claimToken)) {
      if (await Feedback.exists({ _id: fb._id, "studentResponses.studentId": studentId })) skipped.answered += 1;
      else skipped.justReminded += 1;
      continue;
    }

    let success = false;
    try {
      if (channels.dashboard) {
        try {
          const row = { _id: new mongoose.Types.ObjectId(), ...notification };
          const result = await User.updateOne(
            { _id: studentId },
            { $push: { notifications: { $each: [row], $position: 0 } }, $inc: { unreadNotificationCount: 1 } }
          );
          if (result.modifiedCount) {
            delivery.dashboard += 1;
            success = true;
            pushLive([studentId], row, fb);
          } else delivery.dashboardFailed += 1;
        } catch (err) {
          delivery.dashboardFailed += 1;
          console.warn("[feedback-remind] dashboard failed:", err.message);
        }
      }

      if (channels.email) {
        const address = emails.get(String(studentId));
        if (typeof address !== "string" || !mailer.isValidEmail(address)) {
          delivery.missingEmail += 1;
        } else {
          try {
            const result = await mailer.sendEmail({ receiverEmails: address, ...email });
            if (result?.success) {
              delivery.email += 1;
              success = true;
            } else delivery.emailFailed += 1;
          } catch (err) {
            delivery.emailFailed += 1;
            console.warn("[feedback-remind] email failed:", err.message);
          }
        }
      }
    } finally {
      if (success) sent += 1;
      try {
        await finishReminder(Feedback, fb._id, studentId, claimToken, success);
      } catch (err) {
        // Do not report a delivery as failed merely because tracking could
        // not be finalized. The pending claim still prevents an immediate resend.
        console.warn("[feedback-remind] could not finalize reminder:", err.message);
      }
    }
  }

  console.log(
    `[feedback-notify] reminder "${fb.feedbackTitle}" course=${fb.courseId} asked=${wanted.length} sent=${sent} ` +
    `dashboard=${delivery.dashboard} email=${delivery.email} skipped=${JSON.stringify(skipped)}`
  );
  return { asked: wanted.length, sent, delivered: delivery.dashboard, channels, delivery, skipped };
}

/**
 * The cron's sweep: every form that is open now, has questions and was never
 * announced. One small query a minute when there is nothing to do.
 */
async function notifyDueFeedbacks() {
  const Feedback = require("../models/FeedbackModal");
  const now = new Date();
  const since = new Date(FEEDBACK_NOTIFY_SINCE);
  // Left out here, or forms waiting for approval would fill the page of 50.
  const waiting = await require("../models/Courses/ApprovalRequestModel")
    .distinct("refIds", { kind: "feedback", overallStatus: { $ne: "approved" } });
  const due = await Feedback.find({
    _id: { $nin: waiting },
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

// ─── Right on time ──────────────────────────────────────────────────────────
// The cron ticks once a minute, so on its own a form opens up to a minute
// late. A form starting within the next LOOKAHEAD_MS gets a timer for its
// exact start date/time instead: set when it is saved, and by each cron tick
// for the forms about to start. At that moment the form is switched on (the
// same rule syncAllStatuses applies) and announced. The cron still covers
// whatever a timer missed — a restart, another server — and the one-time
// claim keeps the two from sending twice.
const LOOKAHEAD_MS = 70 * 1000;
const startTimers = new Map(); // feedbackId -> { at, handle }

/** Set (or move, or drop) the start timer for `fb`. Never throws. */
function scheduleFeedbackStart(fb) {
  try {
    const id = String(fb?._id || "");
    if (!id) return false;
    const at = time(fb.startDate);
    const existing = startTimers.get(id);
    if (existing && existing.at === at) return true;
    if (existing) {
      clearTimeout(existing.handle);
      startTimers.delete(id);
    }
    if (fb.studentNotification?.sentAt) return false;
    const delay = at - Date.now();
    if (!Number.isFinite(at) || delay <= 0 || delay > LOOKAHEAD_MS) return false;
    // A hair after the start: a timer can fire a millisecond early, and the
    // form must already count as started when it is switched on.
    const handle = setTimeout(() => {
      startTimers.delete(id);
      openFeedbackNow(id);
    }, delay + 50);
    if (typeof handle.unref === "function") handle.unref();
    startTimers.set(id, { at, handle });
    return true;
  } catch (err) {
    console.warn("[feedback-notify] could not set start timer:", err.message);
    return false;
  }
}

/** The start time has come: switch the form on, then announce it. */
async function openFeedbackNow(id) {
  try {
    const Feedback = require("../models/FeedbackModal");
    const now = new Date();
    await Feedback.updateOne(
      {
        _id: id,
        startDate: { $lte: now },
        isDraft: { $ne: true },
        $and: [
          { $or: [{ endDate: null }, { endDate: { $exists: false } }, { endDate: { $gt: now } }] },
          { $or: [{ isActive: false }, { isPublished: false }] },
        ],
      },
      { $set: { isActive: true, isPublished: true, updatedAt: now, updatedBy: "auto-scheduler" } }
    );
    const fb = await Feedback.findById(id)
      .select("courseId feedbackTitle phase batchName isActive isPublished startDate endDate createdAt questions._id studentNotification")
      .lean();
    return fb ? await notifyFeedbackOpen(fb) : null;
  } catch (err) {
    console.warn("[feedback-notify] opening on time failed:", err.message);
    return null;
  }
}

/** The cron's look ahead: timers for the forms starting before its next tick. */
async function scheduleUpcomingFeedbackStarts() {
  const Feedback = require("../models/FeedbackModal");
  const now = Date.now();
  const soon = await Feedback.find({
    "studentNotification.sentAt": null,
    startDate: { $gt: new Date(now), $lte: new Date(now + LOOKAHEAD_MS) },
    isDraft: { $ne: true },
    $or: [{ endDate: null }, { endDate: { $gt: new Date(now) } }],
  })
    .select("_id startDate studentNotification")
    .limit(200)
    .lean();
  let set = 0;
  for (const fb of soon) if (scheduleFeedbackStart(fb)) set += 1;
  return set;
}

module.exports = {
  FEEDBACK_NOTIFY_SINCE,
  feedbackNotifyBlocker,
  resolveFeedbackRecipients,
  buildFeedbackNotification,
  notifyFeedbackOpen,
  notifyDueFeedbacks,
  pushLive,
  scheduleFeedbackStart,
  openFeedbackNow,
  scheduleUpcomingFeedbackStarts,
  REMIND_COOLDOWN_MS,
  feedbackRemindBlocker,
  buildFeedbackReminder,
  remindFeedbackStudents,
};
