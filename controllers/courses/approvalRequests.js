// Approvals for everything that is not an exercise (course structure, program
// calendar, resources, feedback) plus the "My Requests" list, which covers
// exercises too. Rules: utils/courseApproval.js.
const mongoose = require("mongoose");
const ApprovalRequest = require("../../models/Courses/ApprovalRequestModel");
const CourseStructure = require("../../models/Courses/courseStructureModal");
const ClientManagement = require("../../models/ClientManagementModel");
const ProgramCalendar = require("../../models/Courses/ProgramCalendarModel");
const Feedback = require("../../models/FeedbackModal");
const Module1 = require("../../models/Courses/moduleStructure/moduleModal");
const SubModule1 = require("../../models/Courses/moduleStructure/subModuleModal");
const Topic1 = require("../../models/Courses/moduleStructure/topicModal");
const SubTopic1 = require("../../models/Courses/moduleStructure/subTopicModal");
const { buildInitialApprovalWorkflow, canUserActOnStep, notifySingleUser, withCurrentRound } = require("../../utils/approvalWorkflow");
const { TABS, notifyCurrentStep, reviewUrl, structureApprovals, finishStructure, canAct } = require("../../utils/courseApproval");
const { mergeSectionAcrossBatches } = require("../../utils/pedagogyScope");
const { isExerciseFullyConfigured } = require("../../utils/exerciseReadiness");

const NODE_MODELS = { module: Module1, submodule: SubModule1, topic: Topic1, subtopic: SubTopic1 };

const fail = (res, status, value) => res.status(status).json({ success: false, message: [{ key: "error", value }] });
const callerOf = (req) => ({
  id: String(req.user?._id || req.user?.id || ""),
  roleId: String(req.user?.role?._id || req.user?.role || ""),
  email: String(req.user?.email || ""),
  name: [req.user?.firstName, req.user?.lastName].filter(Boolean).join(" ") || req.user?.email || "",
});
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

/** Adds the course and client names each row is listed under. */
const withCourseInfo = async (rows) => {
  const courseIds = [...new Set(rows.map((r) => String(r.courseId || "")).filter(Boolean))];
  const courses = await CourseStructure.find({ _id: { $in: courseIds } }).select("courseName clientId clientName").lean();
  const clients = await ClientManagement.find({ _id: { $in: courses.map((c) => c.clientId).filter(Boolean) } })
    .select("clientCompany clientLogo").lean();
  const courseById = new Map(courses.map((c) => [String(c._id), c]));
  const clientById = new Map(clients.map((c) => [String(c._id), c]));
  return rows.map((row) => {
    const course = courseById.get(String(row.courseId || ""));
    const client = clientById.get(String(course?.clientId || ""));
    return {
      ...row,
      courseName: course?.courseName || "",
      clientId: String(course?.clientId || ""),
      clientName: client?.clientCompany || course?.clientName || "",
      clientLogo: client?.clientLogo || "",
    };
  });
};

const stepView = (s) => ({
  order: s.order, roleName: s.roleName, userName: s.userName || "", status: s.status,
  decidedByName: s.decidedByName || "", decidedAt: s.decidedAt || null, comment: s.comment || "",
});

/** The page where the thing itself is made and changed. */
const sourceUrl = (request) => {
  const courseId = encodeURIComponent(String(request.courseId));
  if (request.kind === "structure") return `/lms/pages/coursestructure/pedagogy2?courseId=${courseId}`;
  if (request.kind === "calendar") return `/lms/pages/coursestructure/programcalendar?courseId=${courseId}`;
  if (request.kind === "feedback") return `/lms/pages/coursestructure/feedback?courseId=${courseId}`;
  const at = request.location || {};
  const query = new URLSearchParams({ nodeId: at.nodeId || "", activeTab: at.tabType || "", activeSubcategory: at.subcategory || "" });
  return `/lms/pages/courses/uploadcourseresources?courseId=${courseId}&${query}`;
};

const requestRow = (r) => ({
  id: String(r._id),
  source: "request",
  kind: r.kind,
  title: r.title,
  tabType: r.location?.tabType || "",
  subcategory: r.location?.subcategory || "",
  courseId: r.courseId,
  status: r.ready === false ? "not_sent" : r.overallStatus,
  currentStep: r.currentStep,
  totalSteps: r.steps.length,
  steps: r.steps.map(stepView),
  submittedBy: { userId: r.submittedBy, name: r.submittedByName, email: r.submittedByEmail },
  submittedAt: r.submittedAt,
  resubmissionCount: r.resubmissionCount || 0,
  href: reviewUrl(r),
});

/**
 * One row per time the item was sent, newest first: sending again after a
 * rejection must not hide that it was rejected. `row` is the item as it stands
 * now. `reviewed` keeps the rounds the caller decided on, otherwise the ones
 * the caller sent.
 */
const roundRows = (row, pastRounds, { reviewed, me }) => {
  const past = (pastRounds || []).map((p) => ({
    ...row, past: true,
    status: p.overallStatus, currentStep: p.currentStep, totalSteps: p.steps.length, steps: p.steps.map(stepView),
    submittedBy: { userId: p.submittedBy, name: p.submittedByName, email: p.submittedByEmail },
    submittedAt: p.submittedAt, decisions: p.steps,
  }));
  const seen = new Set();
  return [...past, row].reverse().flatMap(({ decisions, ...r }, i, all) => {
    const round = all.length - i;
    if (!reviewed) {
      // Changed before everyone had decided: it has no outcome of its own.
      const show = r.past ? r.status !== "in_progress" && String(r.submittedBy.userId || "") === me.id : true;
      return show ? [{ ...r, round }] : [];
    }
    const mine = [...decisions].reverse().find((s) => String(s.decidedBy || "") === me.id);
    // An approver who takes back a rejection leaves the levels before it as
    // they were, so those decisions are in both rounds.
    const at = mine && new Date(mine.decidedAt).getTime();
    if (!mine || seen.has(at)) return [];
    seen.add(at);
    return [{ ...r, round, myDecision: mine.status, myDecidedAt: mine.decidedAt }];
  });
};

/** GET /approval-requests/pending — waiting for the caller's decision now. */
exports.listPendingRequests = async (req, res) => {
  try {
    const me = callerOf(req);
    const open = await ApprovalRequest.find({
      institution: req.user.institution, overallStatus: "in_progress", ready: true,
      steps: { $elemMatch: { status: "pending", $or: [{ userId: me.id }, { roleId: me.roleId || null }] } },
    }).select("-approvedSnapshot").sort({ submittedAt: -1 }).lean();
    const mine = [];
    for (const r of open) {
      if ((await canUserActOnStep(r.steps[r.currentStep - 1], me.id, me.roleId)).ok) mine.push(requestRow(r));
    }
    return res.json({ success: true, data: await withCourseInfo(mine) });
  } catch (err) {
    console.error("listPendingRequests:", err);
    return fail(res, 500, "Could not load the pending approvals");
  }
};

/**
 * GET /approval-requests/history?view=sent|reviewed
 * sent     — what the caller sent for approval, with where each one stands.
 * reviewed — what the caller approved or rejected.
 * Something sent more than once has a row for each time.
 */
exports.listRequestHistory = async (req, res) => {
  try {
    const me = callerOf(req);
    const reviewed = req.query.view === "reviewed";
    const requests = await ApprovalRequest.find({
      institution: req.user.institution,
      ...(reviewed ? { $or: [{ "steps.decidedBy": me.id }, { "pastRounds.steps.decidedBy": me.id }] } : { submittedBy: me.id }),
    }).select("-approvedSnapshot").lean();
    const rows = requests.flatMap((r) => roundRows({ ...requestRow(r), decisions: r.steps }, r.pastRounds, { reviewed, me }));

    const nodeLists = await Promise.all(Object.values(NODE_MODELS).map((Model) =>
      Model.find({ institution: req.user.institution })
        .select("courses pedagogy.We_Do pedagogy.You_Do batchPedagogy").lean()));
    for (const node of nodeLists.flat()) {
      const courseId = Array.isArray(node.courses) ? node.courses[0] : node.courses;
      for (const tabType of ["We_Do", "You_Do"]) {
        for (const [subcategory, exercises] of mergeSectionAcrossBatches(node, tabType)) {
          for (const ex of Array.isArray(exercises) ? exercises : []) {
            const wf = ex?.approvalWorkflow;
            if (!wf?.steps?.length) continue;
            const isMine = reviewed
              ? [wf, ...(wf.pastRounds || [])].some((round) => round.steps.some((s) => String(s.decidedBy || "") === me.id))
              : String(wf.initiatedByUserId || "") === me.id || (!wf.initiatedByUserId && ex.createdBy === me.email);
            if (!isMine) continue;
            const unfinished = wf.overallStatus === "in_progress"
              && ex.availabilityPeriod?.approvalScope === "settings_and_questions" && !isExerciseFullyConfigured(ex);
            const query = new URLSearchParams(reviewed
              ? { courseId: String(courseId), tabType, from: "/lms/pages/approvals" }
              : { courseId: String(courseId), nodeId: String(node._id), activeTab: tabType, activeSubcategory: subcategory, highlightExerciseId: String(ex._id) });
            rows.push(...roundRows({
              id: String(ex._id),
              source: "exercise",
              kind: "exercise",
              title: ex.exerciseInformation?.exerciseName || "Untitled",
              tabType, subcategory, courseId,
              status: unfinished ? "not_sent" : wf.overallStatus,
              currentStep: wf.currentStep,
              totalSteps: wf.steps.length,
              steps: wf.steps.map(stepView),
              submittedBy: { userId: wf.initiatedByUserId || null, name: wf.initiatedByName || "", email: wf.initiatedByEmail || ex.createdBy || "" },
              submittedAt: wf.initiatedAt || ex.createdAt || null,
              resubmissionCount: wf.resubmissionCount || 0,
              decisions: wf.steps,
              href: `${reviewed ? "/lms/pages/coursestructure/view-resources" : "/lms/pages/courses/uploadcourseresources"}?${query}`,
            }, wf.pastRounds, { reviewed, me }));
          }
        }
      }
    }
    const when = (row) => new Date((reviewed ? row.myDecidedAt : row.submittedAt) || 0);
    rows.sort((a, b) => when(b) - when(a));
    return res.json({ success: true, data: await withCourseInfo(rows) });
  } catch (err) {
    console.error("listRequestHistory:", err);
    return fail(res, 500, "Could not load your requests");
  }
};

// ── Course structure ────────────────────────────────────────────────────────

const courseForStructure = async (req, res) => {
  const { courseId } = req.params;
  const course = mongoose.Types.ObjectId.isValid(courseId)
    ? await CourseStructure.findOne({ _id: courseId, institution: req.user.institution })
      .select("institution approvalSettings batchAndParticipants.users.user").lean()
    : null;
  if (!course) fail(res, 404, "Course not found");
  return course;
};

/** GET /courses/:courseId/structure-approval — null when it needs none. */
exports.getStructureApproval = async (req, res) => {
  try {
    const course = await courseForStructure(req, res);
    if (!course) return undefined;
    const { neverSent, ...state } = (await structureApprovals([course])).get(String(course._id)) || {};
    if (!state.status) return res.json({ success: true, data: null });
    // `approver`: this caller's Finish approves the first level itself.
    const first = (await buildInitialApprovalWorkflow(course._id))?.steps[0];
    return res.json({ success: true, data: { ...state, approver: !!first && await canAct(first, req.user) } });
  } catch (err) {
    console.error("getStructureApproval:", err);
    return fail(res, 500, "Could not load the approval status");
  }
};

/** POST /courses/:courseId/structure-approval/finish */
exports.finishCourseStructure = async (req, res) => {
  try {
    const course = await courseForStructure(req, res);
    if (!course) return undefined;
    const request = await finishStructure(course, req.user);
    if (request.overallStatus === "approved") {
      afterApproval(request).catch((e) => console.warn("approval follow-up failed:", e.message));
      return res.json({ success: true, message: "Course structure approved." });
    }
    const step = request.steps[request.currentStep - 1];
    return res.json({ success: true, message: `Sent to ${step.userName || step.roleName} for approval.` });
  } catch (err) {
    if (err.statusCode) return fail(res, err.statusCode, err.message);
    console.error("finishCourseStructure:", err);
    return fail(res, 500, "Could not send the course structure for approval");
  }
};

// ── What the reviewer reads ─────────────────────────────────────────────────

const findItem = (element, id) => {
  if (!element || typeof element !== "object") return null;
  for (const key of ["files", "pages"]) {
    const hit = (Array.isArray(element[key]) ? element[key] : []).find((x) => String(x?._id || x?.id || "") === id);
    if (hit) return { item: hit, isPage: key === "pages" };
  }
  for (const folder of [...(element.folders || []), ...(element.subfolders || [])]) {
    const hit = findItem(folder, id);
    if (hit) return hit;
  }
  return null;
};

const contentOf = async (request) => {
  const refId = request.refIds[0];
  if (request.kind === "structure") {
    const nodes = [];
    for (const n of request.nodes) {
      const doc = await NODE_MODELS[n.nodeType].findById(n.refId)
        .select("title description duration moduleId subModuleId topicId").lean();
      if (!doc) continue;
      const [parentType, parentId] = doc.topicId ? ["topic", doc.topicId]
        : doc.subModuleId ? ["submodule", doc.subModuleId]
          : doc.moduleId ? ["module", doc.moduleId] : [null, null];
      const parent = parentType ? await NODE_MODELS[parentType].findById(parentId).select("title").lean() : null;
      nodes.push({
        id: n.refId, type: n.nodeType, title: doc.title || "", under: parent?.title || "",
        description: typeof doc.description === "string" ? doc.description : "",
      });
    }
    const changes = (request.changes || []).map(({ key, label, title, under, from, to, removed }) => ({ key, label, title, under, from, to, removed }));
    return nodes.length || changes.length ? { nodes, changes } : null;
  }
  if (request.kind === "calendar") {
    const c = await ProgramCalendar.findById(refId).lean();
    return c && {
      startDate: c.startDate, phase: c.phase || "", sessions: c.sessions || [], deviations: c.deviations || [],
      changedFromApproved: !!request.approvedSnapshot,
    };
  }
  if (request.kind === "feedback") {
    const f = await Feedback.findById(refId).select("-studentResponses -statistics").lean();
    return f && {
      description: f.feedbackDescription || "", startDate: f.startDate, endDate: f.endDate,
      batchName: [f.phase, f.batchName].filter(Boolean).join(" · "), trainerName: f.trainerName || "",
      questions: (f.questions || []).map((q) => {
        const { minRating = 1, maxRating = 5, ratingLabels = [] } = q.ratingConfig || {};
        return {
          text: q.questionText, type: q.questionType, category: q.category || "", required: q.isRequired,
          ...(q.questionType === "rating" ? { rating: { style: q.ratingStyle || "number", min: minRating, max: maxRating, labels: ratingLabels } } : {}),
        };
      }),
    };
  }
  const at = request.location;
  const node = NODE_MODELS[at.nodeType]
    && await NODE_MODELS[at.nodeType].findById(at.nodeId).select("pedagogy batchPedagogy").lean();
  if (!node) return null;
  for (const tab of TABS) {
    for (const [, element] of mergeSectionAcrossBatches(node, tab)) {
      const hit = findItem(element, refId);
      if (!hit) continue;
      const { item, isPage } = hit;
      const url = typeof item.fileUrl === "string" ? item.fileUrl : item.fileUrl?.base || Object.values(item.fileUrl || {})[0] || "";
      return isPage
        ? { isPage: true, name: item.title || "", html: item.combinedCode || (item.pagesData || []).map((p) => p.html || "").join("") }
        : { isPage: false, name: item.fileName || "", fileType: item.fileType || "", url, description: item.fileDescription || "" };
    }
  }
  return null;
};

/** The request, when the caller sent it or is somewhere in its chain. */
const loadForCaller = async (req, res) => {
  const { id } = req.params;
  const request = mongoose.Types.ObjectId.isValid(id)
    ? await ApprovalRequest.findOne({ _id: id, institution: req.user.institution }) : null;
  const me = callerOf(req);
  const allowed = request && (String(request.submittedBy || "") === me.id || [request, ...request.pastRounds].flatMap((round) => [...round.steps]).some((s) =>
    String(s.userId || "") === me.id || String(s.decidedBy || "") === me.id || (me.roleId && String(s.roleId) === me.roleId)));
  if (!allowed) {
    fail(res, 404, "This approval request was not found");
    return null;
  }
  return { request, me };
};

/** GET /approval-requests/:id */
exports.getRequest = async (req, res) => {
  try {
    const loaded = await loadForCaller(req, res);
    if (!loaded) return undefined;
    const { request, me } = loaded;
    const [row] = await withCourseInfo([requestRow(request)]);
    const open = request.overallStatus === "in_progress" && request.ready;
    return res.json({
      success: true,
      data: {
        ...row,
        // What was decided the earlier times it was sent, oldest first.
        earlier: request.pastRounds.flatMap((p) => p.steps.filter((s) => s.decidedAt).map(stepView)),
        nodeTitle: request.location?.nodeTitle || "",
        revision: request.revision,
        content: await contentOf(request),
        sourceUrl: sourceUrl(request),
        canDecide: open && (await canUserActOnStep(request.steps[request.currentStep - 1], me.id, me.roleId)).ok,
        canResubmit: request.overallStatus === "rejected" && String(request.submittedBy || "") === me.id,
      },
    });
  } catch (err) {
    console.error("getRequest:", err);
    return fail(res, 500, "Could not load this approval request");
  }
};

/** Save the change only if nobody changed the request in the meantime. */
const commit = async (request) => {
  const { _id, revision, __v, ...fields } = request.toObject();
  const saved = await ApprovalRequest.findOneAndUpdate(
    { _id, revision }, { $set: { ...fields, revision: revision + 1 } }, { new: true }
  );
  return saved;
};
const CHANGED = "This request changed since you opened it. Reload the page and check it again.";

/** Approved: new things open for students; changes were already in the course. */
const nowVisible = (request) => (request.refIds.length ? " Students can see it now." : "");

const tellSubmitter = async (request, { approved, by, comment }) => {
  const course = await CourseStructure.findById(request.courseId).select("courseName").lean();
  const courseName = course?.courseName || "the course";
  const title = approved ? "Approved" : "Approval rejected";
  const message = approved
    ? `${request.title} in ${courseName} is approved.${nowVisible(request)}`
    : `${request.title} in ${courseName} was rejected by ${by}: ${comment}`;
  await notifySingleUser({
    userId: request.submittedBy,
    email: request.submittedByEmail,
    title, message,
    type: approved ? "success" : "warning",
    subject: `${title}: ${request.title}`,
    body: `<p>${escapeHtml(message)}</p>`,
    metadata: { kind: approved ? "approval_approved" : "approval_rejected", courseId: String(request.courseId), redirectUrl: reviewUrl(request) },
  });
};

/** What was waiting for the approval to happen. */
const afterApproval = async (request) => {
  if (request.kind === "feedback") {
    const form = await Feedback.findById(request.refIds[0]);
    if (form) await require("../../utils/feedbackStudentNotify").notifyFeedbackOpen(form);
  }
  if (request.kind === "structure") {
    // Saving a node runs its "assignment available" check again: the
    // exercises already in it could not be announced while it was held.
    for (const n of request.nodes) {
      const doc = await NODE_MODELS[n.nodeType].findById(n.refId);
      if (doc) await doc.save();
    }
  }
};

const decide = (approved) => async (req, res) => {
  try {
    const loaded = await loadForCaller(req, res);
    if (!loaded) return undefined;
    const { request, me } = loaded;
    const comment = String(req.body?.comment || "").trim();
    if (!approved && !comment) return fail(res, 400, "Write what should be changed");
    if (request.overallStatus !== "in_progress" || !request.ready) return fail(res, 409, "This request is not waiting for a decision");
    if (Number(req.body?.revision) !== request.revision) return fail(res, 409, CHANGED);
    const step = request.steps[request.currentStep - 1];
    const gate = await canUserActOnStep(step, me.id, me.roleId);
    if (!gate.ok) return fail(res, 403, gate.reason);

    Object.assign(step, {
      status: approved ? "approved" : "rejected",
      decidedBy: me.id, decidedByName: me.name, decidedAt: new Date(), comment,
    });
    const next = approved ? request.steps[request.currentStep] : null;
    if (next) {
      next.status = "pending";
      request.currentStep += 1;
    } else {
      request.overallStatus = approved ? "approved" : "rejected";
      request.completedAt = new Date();
      if (approved) request.approvedSnapshot = null;
    }
    const saved = await commit(request);
    if (!saved) return fail(res, 409, CHANGED);

    const follow = next ? notifyCurrentStep(saved)
      : Promise.all([tellSubmitter(saved, { approved, by: me.name, comment }), approved ? afterApproval(saved) : null]);
    follow.catch((e) => console.warn("approval follow-up failed:", e.message));

    return res.json({
      success: true,
      message: !approved ? "Rejected. The person who sent it has been told."
        : next ? `Approved. ${next.userName || next.roleName} is next.` : `Approved.${nowVisible(saved)}`,
    });
  } catch (err) {
    console.error("decide approval request:", err);
    return fail(res, 500, "Could not save your decision");
  }
};
exports.approveRequest = decide(true);
exports.rejectRequest = decide(false);

/** POST /approval-requests/:id/resubmit — the sender, after a rejection. */
exports.resubmitRequest = async (req, res) => {
  try {
    const loaded = await loadForCaller(req, res);
    if (!loaded) return undefined;
    const { request, me } = loaded;
    if (String(request.submittedBy || "") !== me.id) return fail(res, 403, "Only the person who sent it can send it again");
    if (request.overallStatus !== "rejected") return fail(res, 409, "Only a rejected request can be sent again");
    request.pastRounds = withCurrentRound(request);
    request.steps.forEach((s, i) => Object.assign(s, {
      status: i === 0 ? "pending" : "waiting", decidedBy: null, decidedByName: "", decidedAt: null, comment: "",
    }));
    Object.assign(request, {
      currentStep: 1, overallStatus: "in_progress", completedAt: null, submittedAt: new Date(),
      resubmissionCount: request.resubmissionCount + 1,
    });
    const saved = await commit(request);
    if (!saved) return fail(res, 409, CHANGED);
    notifyCurrentStep(saved).catch((e) => console.warn("approval notify failed:", e.message));
    return res.json({ success: true, message: "Sent for approval again." });
  } catch (err) {
    console.error("resubmitRequest:", err);
    return fail(res, 500, "Could not send it again");
  }
};
