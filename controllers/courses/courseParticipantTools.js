// Participants page: message the selected people, and the course's access.
const mongoose = require("mongoose");
const CourseStructure = require("../../models/Courses/courseStructureModal");
const User = require("../../models/UserModel");
const emailUtil = require("../../utils/sendEmail");
const { closedReason } = require("../../utils/courseAccess");

// Same limit as bulkSendCredentials: mails go out ~0.55 s apart, and a request
// has to finish inside nginx's 60 s.
const MESSAGE_MAX_PER_REQUEST = 25;
const SUBJECT_MAX = 200;
const MESSAGE_MAX = 5000;

const fail = (res, status, message) => res.status(status).json({ success: false, message });

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The caller's own institution only, whatever id was posted.
const findOwnCourse = (req, fields) =>
  mongoose.Types.ObjectId.isValid(req.params.courseId)
    ? CourseStructure.findOne({ _id: req.params.courseId, institution: req.user.institution }).select(fields).lean()
    : null;

const messageMailBody = ({ name, courseName, message }) => `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
        <p>Hello ${escapeHtml(name)},</p>
        <p style="line-height: 1.6;">${escapeHtml(message).replace(/\r?\n/g, "<br>")}</p>
        <p style="color: #6c757d; font-size: 14px; margin-top: 28px;">
          You are receiving this because you are enrolled in ${escapeHtml(courseName)}.
        </p>
      </div>
    `;

// POST /courses/:courseId/participants/message  { userIds, subject, message }
// The rows have the shape bulkSendCredentials returns, so the page shows both
// in one list.
exports.messageParticipants = async (req, res) => {
  try {
    // One line: a subject is a mail header.
    const subject = String(req.body?.subject ?? "").replace(/[\r\n]+/g, " ").trim();
    const message = String(req.body?.message ?? "").trim();
    if (!subject) return fail(res, 400, "Enter a subject");
    if (!message) return fail(res, 400, "Enter a message");
    if (subject.length > SUBJECT_MAX) return fail(res, 400, `Subject can be at most ${SUBJECT_MAX} characters`);
    if (message.length > MESSAGE_MAX) return fail(res, 400, `Message can be at most ${MESSAGE_MAX} characters`);

    const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String))]
      .filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!ids.length) return fail(res, 400, "Select at least one participant");
    if (ids.length > MESSAGE_MAX_PER_REQUEST) {
      return fail(res, 400, `Send to at most ${MESSAGE_MAX_PER_REQUEST} people per request`);
    }

    const course = await findOwnCourse(req, "courseName batchAndParticipants.users.user");
    if (!course) return fail(res, 404, "Course not found");
    const enrolled = new Set(
      (course.batchAndParticipants || []).flatMap((b) => (b.users || []).map((u) => String(u.user || "")))
    );

    const users = await User.find({ _id: { $in: ids }, institution: req.user.institution })
      .select("email firstName lastName status").lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const results = [];
    for (const id of ids) {
      const u = byId.get(id);
      const row = {
        _id: id,
        email: u?.email || "",
        name: u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : "",
      };
      const skip = (reason) => results.push({ ...row, status: "skipped", reason });
      if (!u || !enrolled.has(id)) { skip("Not in this course"); continue; }
      if (u.status === "inactive") { skip("Inactive account"); continue; }
      if (!u.email || !emailUtil.isValidEmail(String(u.email))) { skip("No valid email"); continue; }
      const mail = await emailUtil.sendEmail({
        receiverEmails: u.email,
        subject,
        body: messageMailBody({ name: row.name || u.email, courseName: course.courseName, message }),
      });
      results.push(mail?.success
        ? { ...row, status: "sent" }
        : { ...row, status: "failed", reason: mail?.error || "Email could not be sent" });
    }

    const count = (s) => results.filter((r) => r.status === s).length;
    const sent = count("sent");
    const failed = count("failed");
    const skipped = count("skipped");
    console.log(`Course message by ${req.user.email}: ${sent} sent, ${failed} failed, ${skipped} skipped`);
    return res.status(200).json({ success: true, sent, failed, skipped, results });
  } catch (error) {
    console.error("Error messaging participants:", error);
    return fail(res, 500, "Failed to send the message");
  }
};

const ENROLMENT_STATUSES = ["active", "suspended", "completed", "dropped"];

// PUT /courses/:courseId/participants/status  { userIds, status, batchId? }
// The row's Status switch for many people at once, in the batch on screen
// (every batch without batchId). Students only: "Select all" also ticks the
// batch's trainers, and suspending those would take the course from them.
exports.setParticipantsStatus = async (req, res) => {
  try {
    const { status, batchId } = req.body || {};
    if (!ENROLMENT_STATUSES.includes(status)) return fail(res, 400, "Pick a valid status");
    if (batchId && !mongoose.Types.ObjectId.isValid(batchId)) return fail(res, 400, "Invalid batch");
    const wanted = new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(String));
    if (!wanted.size) return fail(res, 400, "Select at least one participant");

    const course = await findOwnCourse(req, "batchAndParticipants._id batchAndParticipants.users.user");
    if (!course) return fail(res, 404, "Course not found");
    const enrolled = [...new Set(
      (course.batchAndParticipants || [])
        .filter((b) => !batchId || String(b._id) === String(batchId))
        .flatMap((b) => (b.users || []).map((u) => String(u.user || "")))
        .filter((id) => wanted.has(id))
    )];

    const { isStudentRequester } = require("../../utils/approvalWorkflow");
    const users = await User.find({ _id: { $in: enrolled } }).select("role").populate("role").lean();
    const students = [];
    for (const u of users) if (await isStudentRequester(u)) students.push(u._id);
    if (!students.length) return fail(res, 400, "Select at least one student. For a trainer, use the Status switch in their row.");

    const now = new Date();
    // Straight to the entries, so two admins saving together cannot undo each other.
    await CourseStructure.updateOne(
      { _id: course._id },
      {
        $set: {
          "batchAndParticipants.$[b].users.$[u].status": status,
          "batchAndParticipants.$[b].users.$[u].updatedAt": now,
          updatedAt: now,
          updatedBy: String(req.user._id),
        },
      },
      {
        arrayFilters: [
          { "b.users.0": { $exists: true }, ...(batchId ? { "b._id": new mongoose.Types.ObjectId(batchId) } : {}) },
          { "u.user": { $in: students } },
        ],
      }
    );

    const n = students.length;
    const staff = users.length - n;
    return res.status(200).json({
      success: true,
      updated: n,
      message: `${n} student${n === 1 ? "" : "s"} set to ${status}`
        + (staff ? `. ${staff} staff not changed` : ""),
    });
  } catch (error) {
    console.error("Error changing participants' status:", error);
    return fail(res, 500, "Failed to change the status");
  }
};

const accessView = (access) => ({
  disabled: access?.disabled === true,
  startAt: access?.startAt || null,
  endAt: access?.endAt || null,
  closedReason: closedReason(access),
});

// GET /courses/:courseId/access
exports.getCourseAccess = async (req, res) => {
  try {
    const course = await findOwnCourse(req, "accessControl");
    if (!course) return fail(res, 404, "Course not found");
    return res.status(200).json({ success: true, data: accessView(course.accessControl) });
  } catch (error) {
    console.error("Error reading course access:", error);
    return fail(res, 500, "Failed to read course access");
  }
};

// PUT /courses/:courseId/access  { disabled, startAt, endAt }   dates: ISO or null
exports.setCourseAccess = async (req, res) => {
  try {
    const { disabled, startAt, endAt } = req.body || {};
    if (typeof disabled !== "boolean") return fail(res, 400, "disabled must be true or false");
    const start = startAt ? new Date(startAt) : null;
    const end = endAt ? new Date(endAt) : null;
    if ((start && isNaN(start)) || (end && isNaN(end))) return fail(res, 400, "Enter a valid date and time");
    if (start && end && end <= start) return fail(res, 400, "The end must be after the start");

    const course = await findOwnCourse(req, "_id");
    if (!course) return fail(res, 404, "Course not found");
    const accessControl = { disabled, startAt: start, endAt: end, updatedBy: req.user._id, updatedAt: new Date() };
    await CourseStructure.updateOne({ _id: course._id }, { $set: { accessControl } });
    return res.status(200).json({ success: true, message: "Course access saved", data: accessView(accessControl) });
  } catch (error) {
    console.error("Error saving course access:", error);
    return fail(res, 500, "Failed to save course access");
  }
};
