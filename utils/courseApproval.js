// Course approvals — which things of a course need approval (Course Setup ›
// Approvals), sending them through the course's approval chain, and holding
// them back from students until the chain is through.
//
// The chain itself (role → person, in order) is the course's
// `approvalHierarchy`, the one Approvals › Approval Setup edits. Exercises
// keep their own workflow (exerciseAndQuestion.js); this file only decides
// whether an activity's exercises MUST have one. Everything else goes through
// Approval-Request documents.
const mongoose = require("mongoose");
const ApprovalRequest = require("../models/Courses/ApprovalRequestModel");
const CourseStructure = require("../models/Courses/courseStructureModal");
const { buildInitialApprovalWorkflow, notifyApproversForStep, isStudentRequester } = require("./approvalWorkflow");

const TABS = ["I_Do", "We_Do", "You_Do"];

// The same activity is written "Assessments", "assesment" or "assessment"
// depending on where it was saved from, and "letcure" is a stored legacy key.
const activityKey = (name) => {
  const key = String(name || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (/^assess?ments?$/.test(key)) return "assessment";
  return key === "letcure" ? "lecture" : key;
};

const asId = (v) => String((Array.isArray(v) ? v[0] : v)?._id || (Array.isArray(v) ? v[0] : v) || "");

/** Course Setup's answer, cleaned. A course saved before this has none: off. */
const cleanApprovalSettings = (raw) => {
  const s = raw || {};
  const list = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x || "").trim()).filter(Boolean))];
  return {
    enabled: s.enabled === true,
    courseStructure: s.courseStructure !== false,
    feedback: s.feedback !== false,
    programCalendar: s.programCalendar === true,
    resources: Object.fromEntries(TABS.map((t) => [t, list(s.resources?.[t])])),
  };
};

const settingsAskFor = (settings, kind, tabType, subcategory) => {
  if (!settings?.enabled) return false;
  if (kind === "structure") return settings.courseStructure;
  if (kind === "calendar") return settings.programCalendar;
  if (kind === "feedback") return settings.feedback;
  const wanted = activityKey(subcategory);
  return (settings.resources[tabType] || []).some((name) => activityKey(name) === wanted);
};

const approvalNeeded = async (courseId, kind, tabType, subcategory) => {
  if (!mongoose.Types.ObjectId.isValid(asId(courseId))) return false;
  const course = await CourseStructure.findById(asId(courseId)).select("approvalSettings").lean();
  return settingsAskFor(cleanApprovalSettings(course?.approvalSettings), kind, tabType, subcategory);
};

/** Must an exercise of this activity go through approval? */
const exerciseNeedsApproval = (courseId, tabType, subcategory) =>
  approvalNeeded(courseId, "resource", tabType, subcategory);

const submitterOf = (user) => ({
  userId: user?._id || user?.id || null,
  name: [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || "",
  email: user?.email || "",
});

const REVIEW_PATH = "/lms/pages/approvals/review";
const reviewUrl = (request) => `${REVIEW_PATH}?id=${request._id}`;

/** Tell the people of the current step. Best effort, after the save. */
const notifyCurrentStep = async (request) => {
  const course = await CourseStructure.findById(request.courseId).select("courseName").lean();
  await notifyApproversForStep({
    courseId: request.courseId,
    courseName: course?.courseName,
    step: request.steps[request.currentStep - 1],
    exerciseName: request.title,
    exerciseId: request._id,
    isResubmit: request.resubmissionCount > 0,
    redirectUrl: reviewUrl(request),
  });
};

const NOTHING = { request: null, sent: async () => {}, undo: async () => {} };

/**
 * Hold something back and send it for approval, when the course asks for it.
 *
 * Call it BEFORE saving the thing itself, so there is no moment in which a
 * student can see it; then `sent()` once the save is through (notifies the
 * approver) or `undo()` when it failed.
 *
 * The same thing sent again (a replaced file, a changed calendar) starts its
 * chain over. New structure joins the request still waiting at its first step
 * rather than making one per topic.
 */
const openApproval = async ({ courseId, kind, refs, title, user, location, snapshot = null, ready = true }) => {
  const course = asId(courseId);
  if (!(await approvalNeeded(course, kind, location?.tabType, location?.subcategory))) return NOTHING;

  const refIds = refs.map((r) => String(r.refId));
  const who = submitterOf(user);

  if (kind === "structure") {
    const waiting = await ApprovalRequest.findOneAndUpdate(
      {
        courseId: course, kind, overallStatus: "in_progress", currentStep: 1,
        "steps.0.status": "pending", submittedBy: who.userId,
      },
      { $push: { refIds: { $each: refIds }, nodes: { $each: refs } }, $inc: { revision: 1 } },
      { new: true, sort: { createdAt: -1 } }
    );
    if (waiting) return { request: waiting, sent: async () => {}, undo: () => forgetRefs(refIds) };
  }

  const workflow = await buildInitialApprovalWorkflow(course, who);
  if (!workflow) {
    const err = new Error("This course needs approval, but no approver is set. Pick one in Course Setup › Approvals.");
    err.statusCode = 400;
    throw err;
  }
  const chain = { steps: workflow.steps, currentStep: 1, overallStatus: "in_progress", completedAt: null };
  const sender = {
    submittedBy: who.userId, submittedByName: who.name, submittedByEmail: who.email, submittedAt: new Date(),
  };

  const existing = kind === "structure" ? null : await ApprovalRequest.findOne({ kind, refIds: { $in: refIds } });
  if (existing) {
    const before = existing.toObject();
    // Still waiting for its first decision: the approver was already told.
    const untouched = existing.overallStatus === "in_progress" && existing.steps[0]?.status === "pending";
    if (existing.overallStatus === "approved") existing.approvedSnapshot = snapshot;
    if (existing.overallStatus === "rejected") existing.resubmissionCount += 1;
    Object.assign(existing, chain, sender, { title: title || existing.title, ready });
    if (location) existing.location = location;
    existing.revision += 1;
    await existing.save();
    return {
      request: existing,
      sent: async () => { if (ready && !untouched) await notifyCurrentStep(existing); },
      undo: () => ApprovalRequest.replaceOne({ _id: existing._id }, before),
    };
  }

  const courseDoc = await CourseStructure.findById(course).select("institution").lean();
  const request = await ApprovalRequest.create({
    institution: courseDoc.institution, courseId: course, kind, title, refIds,
    nodes: kind === "structure" ? refs : [],
    ...(location ? { location } : {}),
    approvedSnapshot: snapshot, ready, ...chain, ...sender,
  });
  return {
    request,
    sent: async () => { if (ready) await notifyCurrentStep(request); },
    undo: () => ApprovalRequest.deleteOne({ _id: request._id }),
  };
};

/** openApproval for several things saved together: all are held, or none. */
const openApprovals = async (list) => {
  const opened = [];
  const undo = async () => { for (const a of opened) await a.undo(); };
  try {
    for (const details of list) opened.push(await openApproval(details));
  } catch (err) {
    await undo();
    throw err;
  }
  return { undo, sent: async () => { for (const a of opened) await a.sent(); } };
};

/** openApproval around a save: undone when the save fails, sent when it works. */
const saveWithApproval = async (details, save) => {
  const approval = await openApproval(details);
  let result;
  try {
    result = await save();
  } catch (err) {
    await approval.undo().catch((e) => console.error("approval undo failed:", e.message));
    throw err;
  }
  approval.sent().catch((e) => console.warn("approval notify failed:", e.message));
  return result;
};

/** A form that was held but not finished is now complete: send it. */
const markReady = async (kind, refId) => {
  const request = await ApprovalRequest.findOneAndUpdate(
    { kind, refIds: String(refId), ready: false },
    { $set: { ready: true, submittedAt: new Date() }, $inc: { revision: 1 } },
    { new: true }
  );
  if (request) await notifyCurrentStep(request);
  return request;
};

/** Things that were deleted: no longer anybody's to approve. */
const forgetRefs = async (refIds) => {
  const ids = refIds.map(String).filter(Boolean);
  if (!ids.length) return;
  await ApprovalRequest.updateMany(
    { refIds: { $in: ids } },
    { $pull: { refIds: { $in: ids }, nodes: { refId: { $in: ids } } }, $inc: { revision: 1 } }
  );
  // A deleted node takes the files that were waiting inside it along.
  await ApprovalRequest.deleteMany({ $or: [{ refIds: { $size: 0 } }, { "location.nodeId": { $in: ids } }] });
};

/** Every id of these courses that students must not see yet. */
const heldRefs = async (courseIds) => {
  const ids = (Array.isArray(courseIds) ? courseIds : [courseIds]).map(asId).filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!ids.length) return new Set();
  const rows = await ApprovalRequest.find({ courseId: { $in: ids }, overallStatus: { $ne: "approved" } })
    .select("refIds").lean();
  return new Set(rows.flatMap((r) => r.refIds));
};

/** The ids of the files and pages inside a folder, its subfolders included. */
const folderRefs = (folder) => [
  ...[...(folder?.files || []), ...(folder?.pages || [])].map((x) => String(x?._id || "")),
  ...(folder?.subfolders || []).flatMap(folderRefs),
].filter(Boolean);

/** heldRefs for a student (or nobody signed in); nothing is held from staff. */
const heldForCaller = async (user, courseIds) => {
  const { isStudentView } = require("./studentView");
  if (isStudentView()) return new Set();
  if (user && !(await isStudentRequester(user))) return new Set();
  return heldRefs(courseIds);
};

const anyHeld = async (ids) => {
  const wanted = ids.map(asId).filter(Boolean);
  return wanted.length > 0
    && !!(await ApprovalRequest.exists({ refIds: { $in: wanted }, overallStatus: { $ne: "approved" } }));
};

const isHeld = (held, item) => held.has(String(item?._id || item?.id || ""));

const dropHeldFiles = (element, held) => {
  if (!element || typeof element !== "object" || Array.isArray(element)) return;
  for (const key of ["files", "pages", "folders", "subfolders"]) {
    if (Array.isArray(element[key])) element[key] = element[key].filter((x) => !isHeld(held, x));
  }
  for (const folder of [...(element.folders || []), ...(element.subfolders || [])]) dropHeldFiles(folder, held);
};

const eachValue = (map, fn) => {
  if (!map || typeof map !== "object") return;
  (map instanceof Map ? [...map.values()] : Object.values(map)).forEach(fn);
};

/** Take the held files and pages out of one node's material (plain objects). */
const dropHeldFromNode = (node, held) => {
  if (!node || !held.size) return node;
  const scrub = (pedagogy) => {
    if (pedagogy) TABS.forEach((tab) => eachValue(pedagogy[tab], (element) => dropHeldFiles(element, held)));
  };
  scrub(node.pedagogy);
  eachValue(node.batchPedagogy, scrub);
  return node;
};

/** The same for a whole course tree, whose held modules / topics go entirely. */
const dropHeldFromTree = (nodes, held) => {
  if (!Array.isArray(nodes) || !held.size) return nodes;
  return nodes.filter((n) => !isHeld(held, n)).map((node) => {
    dropHeldFromNode(node, held);
    for (const key of ["subModules", "topics", "subTopics"]) {
      if (Array.isArray(node[key])) node[key] = dropHeldFromTree(node[key], held);
    }
    return node;
  });
};

/** The ids of a node and everything above it that it names. */
const nodeLine = (node) => [node?._id, node?.moduleId, node?.subModuleId, node?.topicId].filter(Boolean);

/** Calendars as a student sees them: a waiting one as last approved, or gone. */
const studentCalendars = async (calendars) => {
  if (!calendars.length) return calendars;
  const waiting = await ApprovalRequest.find({
    kind: "calendar", refIds: { $in: calendars.map((c) => String(c._id)) }, overallStatus: { $ne: "approved" },
  }).select("refIds approvedSnapshot").lean();
  const byId = new Map(waiting.map((r) => [r.refIds[0], r]));
  return calendars.flatMap((c) => {
    const request = byId.get(String(c._id));
    if (!request) return [c];
    return request.approvedSnapshot ? [request.approvedSnapshot] : [];
  });
};

module.exports = {
  TABS,
  activityKey,
  cleanApprovalSettings,
  approvalNeeded,
  exerciseNeedsApproval,
  openApproval,
  openApprovals,
  saveWithApproval,
  markReady,
  forgetRefs,
  folderRefs,
  heldRefs,
  heldForCaller,
  anyHeld,
  dropHeldFromNode,
  dropHeldFromTree,
  nodeLine,
  studentCalendars,
  notifyCurrentStep,
  reviewUrl,
};
