// Course approvals — which things of a course need approval (Course Setup ›
// Approvals), sending them through the course's approval chain, and holding
// them back from students until the chain is through.
//
// The chain itself (role → person, in order) is the course's
// `approvalHierarchy`. Exercises keep their own workflow
// (exerciseAndQuestion.js). Everything else goes through Approval-Request
// documents.
const mongoose = require("mongoose");
const ApprovalRequest = require("../models/Courses/ApprovalRequestModel");
const CourseStructure = require("../models/Courses/courseStructureModal");
const ProgramCalendar = require("../models/Courses/ProgramCalendarModel");
const User = require("../models/UserModel");
const Role = require("../models/RoleModel");
const { buildInitialApprovalWorkflow, canUserActOnStep, getEffectiveHierarchySteps, withCurrentRound, notifyApproversForStep, isStudentRequester } = require("./approvalWorkflow");

const TABS = ["I_Do", "We_Do", "You_Do"];

const asId = (v) => String((Array.isArray(v) ? v[0] : v)?._id || (Array.isArray(v) ? v[0] : v) || "");

/** Course Setup's answer, cleaned. A course saved before this has none: off. */
const cleanApprovalSettings = (raw) => {
  return { enabled: raw?.enabled === true };
};

/**
 * Switched on, a course asks for its structure (31 Dec 2026; there were ticks
 * for the calendar, feedback and each resource activity before). Feedback forms
 * and exercises carry their own "needs approval" tick. Calendars and resources
 * ask for none; what was sent before still goes through its chain.
 */
const settingsAskFor = (settings, kind) => settings?.enabled === true && kind === "structure";

const approvalNeeded = async (courseId, kind) => {
  if (!mongoose.Types.ObjectId.isValid(asId(courseId))) return false;
  const course = await CourseStructure.findById(asId(courseId)).select("approvalSettings").lean();
  return settingsAskFor(cleanApprovalSettings(course?.approvalSettings), kind);
};

const submitterOf = (user) => ({
  userId: user?._id || user?.id || null,
  name: [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || "",
  email: user?.email || "",
});

/** Changes of the same thing as one: from what it was first to what it is now. */
const mergeChanges = (list) => {
  const byKey = new Map();
  for (const c of list) byKey.set(c.key, byKey.has(c.key) ? { ...c, from: byKey.get(c.key).from } : c);
  return [...byKey.values()].filter((c) => c.removed || c.from !== c.to);
};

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

const canAct = async (step, user) =>
  (await canUserActOnStep(step, asId(user), asId(user?.role) || null)).ok;

/** Is this one of the people who approve this course? */
const isCourseApprover = async (courseId, user) => {
  if (!asId(user)) return false;
  const course = await CourseStructure.findById(asId(courseId)).select("approvalHierarchy institution").lean();
  for (const step of (await getEffectiveHierarchySteps(course)).steps) if (await canAct(step, user)) return true;
  return false;
};

/** structureApprovals of one course, by its id. */
const structureStateOf = async (courseId) => {
  const course = await CourseStructure.findById(courseId).select("institution approvalSettings batchAndParticipants.users.user").lean();
  return (await structureApprovals([course])).get(courseId);
};

/** An approver adds structure: there is nobody to ask, so it counts as approved. */
const approveOwnStructure = async (courseId, refs) => {
  const refIds = refs.map((r) => String(r.refId));
  const state = await structureStateOf(courseId);
  const { institution } = await CourseStructure.findById(courseId).select("institution").lean();
  await ApprovalRequest.updateOne(
    { courseId, kind: "structure", direct: true },
    {
      $push: { refIds: { $each: refIds }, nodes: { $each: refs } },
      $inc: { revision: 1 },
      $set: { partial: !state.unlocked && !["empty", "approved"].includes(state.status) },
      $setOnInsert: { institution, title: "Course structure", overallStatus: "approved", steps: [], completedAt: new Date() },
    },
    { upsert: true }
  );
  return { request: null, sent: async () => {}, undo: () => forgetRefs(refIds) };
};

/** Before new structure is held: a course that is open now stays open. */
const keepOpen = async (courseId) => {
  if (!(await ApprovalRequest.exists({ courseId, kind: "structure", direct: true, partial: true }))) return;
  if ((await structureStateOf(courseId))?.unlocked) {
    await ApprovalRequest.updateMany({ courseId, kind: "structure", partial: true }, { $set: { partial: false } });
  }
};

const NOTHING = { request: null, sent: async () => {}, undo: async () => {} };

/**
 * Hold something back and send it for approval, when the course asks for it
 * (or `needed` says so: a feedback form decides for itself).
 *
 * Call it BEFORE saving the thing itself, so there is no moment in which a
 * student can see it; then `sent()` once the save is through (notifies the
 * approver) or `undo()` when it failed.
 *
 * The same thing sent again (a replaced file, a changed calendar) starts its
 * chain over. New structure is only collected, in the course's one unsent
 * request: it can take days to build, and goes to the approver when somebody
 * clicks Finish (finishStructure). What an approver of the course adds to the
 * structure is not sent at all.
 */
const openApproval = async ({ courseId, kind, refs, title, user, location, snapshot = null, ready = true, needed }) => {
  const course = asId(courseId);
  if (!(needed ?? await approvalNeeded(course, kind))) return NOTHING;

  const refIds = refs.map((r) => String(r.refId));
  const who = submitterOf(user);

  if (kind === "structure") {
    if (await isCourseApprover(course, user)) return approveOwnStructure(course, refs);
    const draft = await ApprovalRequest.findOneAndUpdate(
      // One noted while no approver was set has no steps: the check below still applies.
      { courseId: course, kind, overallStatus: "in_progress", ready: false, "steps.0": { $exists: true } },
      { $push: { refIds: { $each: refIds }, nodes: { $each: refs } }, $inc: { revision: 1 } },
      { new: true, sort: { createdAt: -1 } }
    );
    if (draft) return { request: draft, sent: async () => {}, undo: () => forgetRefs(refIds) };
    await keepOpen(course);
    ready = false;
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
    existing.pastRounds = withCurrentRound(existing);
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
    undo: () => forgetRefs(refIds),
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

// ── Course structure: Finish, and what waits for it ─────────────────────────

const NODE_MODELS = [
  ["module", "../models/Courses/moduleStructure/moduleModal"],
  ["submodule", "../models/Courses/moduleStructure/subModuleModal"],
  ["topic", "../models/Courses/moduleStructure/topicModal"],
  ["subtopic", "../models/Courses/moduleStructure/subTopicModal"],
];

const isDraft = (r) => r.overallStatus === "in_progress" && r.ready === false;
const isWaiting = (r) => r.overallStatus === "in_progress" && r.ready !== false;
// Sent, but nobody has decided on it: more can still be added to it.
const isUntouched = (r) => isWaiting(r) && r.steps[0]?.status === "pending";

/** Of these courses, the ones that already have students in a batch. */
const coursesWithStudents = async (courses) => {
  const roster = (c) => (c.batchAndParticipants || []).flatMap((b) => (b.users || []).map((u) => asId(u?.user))).filter(Boolean);
  const ids = [...new Set(courses.flatMap(roster))];
  if (!ids.length) return new Set();
  const studentRoles = await Role.find({
    $or: ["roleValue", "renameRole", "originalRole"].map((field) => ({ [field]: /student/i })),
  }).select("_id").lean();
  const students = await User.find({ _id: { $in: ids }, role: { $in: studentRoles.map((r) => r._id) } }).select("_id").lean();
  const studentIds = new Set(students.map((u) => String(u._id)));
  return new Set(courses.filter((c) => roster(c).some((id) => studentIds.has(id))).map((c) => asId(c._id)));
};

/**
 * Where the structure approval of each course stands, for the courses that ask
 * for it: Map(courseId → { status, unlocked, unsent, ... }).
 *
 * `unlocked` is whether the course may go on (calendar, resources, enrollment…):
 * only once a structure has been approved (or an approver built it), also when the course already has a
 * calendar or students (30 Dec 2026). Adding a module later does not lock it
 * again; only the addition waits.
 *
 * `neverSent`: structure from before approvals were switched on. With a
 * calendar or students it is `inUse`: it has to be approved like the rest, but
 * students keep seeing it meanwhile.
 *
 * `courses` need approvalSettings and batchAndParticipants.
 */
const structureApprovals = async (courses) => {
  const asking = courses.filter((c) => settingsAskFor(cleanApprovalSettings(c.approvalSettings), "structure"));
  const result = new Map();
  if (!asking.length) return result;
  const ids = asking.map((c) => c._id);

  const requests = await ApprovalRequest.find({ courseId: { $in: ids }, kind: "structure" }).sort({ createdAt: 1 }).lean();
  const requestsOf = (id) => requests.filter((r) => String(r.courseId) === id);
  const open = asking.filter((c) => !requestsOf(asId(c._id)).some((r) => r.overallStatus === "approved" && !r.partial));

  // Structure from before approvals were switched on.
  const known = new Set(requests.flatMap((r) => [...r.refIds, ...r.nodes.map((n) => n.refId)]));
  const neverSent = new Map();
  if (open.length) {
    const lists = await Promise.all(NODE_MODELS.map(([, path]) =>
      require(path).find({ courses: { $in: open.map((c) => c._id) } }).select("title courses index").sort({ index: 1 }).lean()));
    lists.forEach((nodes, i) => nodes.forEach((n) => {
      if (known.has(String(n._id))) return;
      const course = asId(n.courses);
      if (!neverSent.has(course)) neverSent.set(course, []);
      neverSent.get(course).push({ refId: String(n._id), nodeType: NODE_MODELS[i][0], title: n.title || "" });
    }));
  }
  const older = open.filter((c) => neverSent.has(asId(c._id)));
  const [calendars, withStudents] = older.length
    ? await Promise.all([
      ProgramCalendar.find({ courseId: { $in: older.map((c) => c._id) } }).select("courseId").lean(),
      coursesWithStudents(older),
    ])
    : [[], new Set()];
  const running = new Set([...withStudents, ...calendars.map((c) => String(c.courseId))]);

  for (const c of asking) {
    const id = asId(c._id);
    const mine = requestsOf(id);
    const approved = mine.some((r) => r.overallStatus === "approved");
    const rejected = mine.filter((r) => r.overallStatus === "rejected");
    const waiting = mine.filter(isWaiting);
    const whole = mine.some((r) => r.overallStatus === "approved" && !r.partial);
    const old = (neverSent.get(id) || []).map((n) => ({ ...n, inUse: running.has(id) }));
    const unsent = mine.filter(isDraft).reduce((n, r) => n + r.refIds.length + (r.changes?.length || 0), 0) + old.length;
    const step = waiting[0]?.steps[waiting[0].currentStep - 1];
    result.set(id, {
      status: rejected.length ? "rejected" : unsent ? "not_sent" : waiting.length ? "waiting" : approved ? "approved" : "empty",
      unlocked: whole || (approved && !rejected.length && !unsent && !waiting.length),
      unsent,
      waitingFor: step ? step.userName || step.roleName : "",
      comment: rejected.length ? rejected[rejected.length - 1].steps.find((s) => s.status === "rejected")?.comment || "" : "",
      neverSent: old,
    });
  }
  return result;
};

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/**
 * Finish: everything of the course's structure that was not sent, or was
 * rejected, goes to the approver as one request. An approver who clicks it has
 * decided for their own level, so it goes on to the next one, or is approved.
 */
const finishStructure = async (course, user) => {
  const courseId = asId(course._id);
  const state = (await structureApprovals([course])).get(courseId);
  if (!state) throw refuse(400, "This course's structure does not need approval");

  const requests = await ApprovalRequest.find({ courseId, kind: "structure", overallStatus: { $ne: "approved" } })
    .sort({ createdAt: 1 }).lean();
  const rejected = requests.filter((r) => r.overallStatus === "rejected");
  const drafts = requests.filter(isDraft);
  if (!rejected.length && !drafts.length && !state.neverSent.length) {
    throw refuse(400, state.status === "waiting" ? "The course structure is already waiting for approval" : "Add something to the course structure first");
  }
  const who = submitterOf(user);
  const workflow = await buildInitialApprovalWorkflow(courseId, who);
  if (!workflow) throw refuse(400, "This course needs approval, but no approver is set. Pick one in Course Setup › Approvals.");

  const parts = [...rejected, ...requests.filter(isUntouched), ...drafts];
  const nodes = [...new Map([...parts.flatMap((r) => r.nodes), ...state.neverSent.map(({ inUse, ...n }) => n)].map((n) => [n.refId, n])).values()];
  // Listed for the approver, but not held back from students: what is in use.
  const heldIds = new Set([...parts.flatMap((r) => r.refIds), ...state.neverSent.filter((n) => !n.inUse).map((n) => n.refId)]);
  const allChanges = mergeChanges([...parts].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).flatMap((r) => r.changes || []));
  // Everything was put back to how it was before: then the last step says so.
  const changes = nodes.length || allChanges.length ? allChanges : parts[parts.length - 1]?.changes || [];
  const fields = {
    title: "Course structure", changes, nodes, refIds: nodes.map((n) => n.refId).filter((id) => heldIds.has(id)), ready: true,
    steps: workflow.steps, currentStep: 1, overallStatus: "in_progress", completedAt: null,
    submittedBy: who.userId, submittedByName: who.name, submittedByEmail: who.email, submittedAt: new Date(),
    pastRounds: parts.flatMap(withCurrentRound).sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt)),
  };
  for (const step of fields.steps) {
    if (!(await canAct(step, user))) break;
    Object.assign(step, { status: "approved", decidedBy: who.userId, decidedByName: who.name, decidedAt: new Date() });
    const next = fields.steps[step.order];
    if (next) {
      next.status = "pending";
      fields.currentStep += 1;
    } else Object.assign(fields, { overallStatus: "approved", completedAt: new Date() });
  }
  const [target, ...merged] = parts;
  // The revision guard: a node added, or a decision made, since it was read.
  const request = target
    ? await ApprovalRequest.findOneAndUpdate(
      { _id: target._id, revision: target.revision },
      { $set: fields, $inc: { revision: 1, resubmissionCount: rejected.length ? 1 : 0 } },
      { new: true }
    )
    : await ApprovalRequest.create({ institution: course.institution, courseId, kind: "structure", ...fields });
  if (!request) throw refuse(409, "The course structure changed just now. Click Finish again.");
  // One that changed meanwhile stays, so nothing in it slips past approval.
  for (const r of merged) await ApprovalRequest.deleteOne({ _id: r._id, revision: r.revision });

  if (request.overallStatus !== "approved") notifyCurrentStep(request).catch((e) => console.warn("approval notify failed:", e.message));
  return request;
};

/** Structure approval was switched off: what was only collected is let go. */
const releaseUnsentStructure = async (course) => {
  if (settingsAskFor(cleanApprovalSettings(course.approvalSettings), "structure")) return;
  await ApprovalRequest.deleteMany({ courseId: course._id, kind: "structure", overallStatus: "in_progress", ready: false });
};

/** Things that were deleted: no longer anybody's to approve. */
const forgetRefs = async (refIds) => {
  const ids = refIds.map(String).filter(Boolean);
  if (!ids.length) return;
  await ApprovalRequest.updateMany(
    { $or: [{ refIds: { $in: ids } }, { "nodes.refId": { $in: ids } }] },
    { $pull: { refIds: { $in: ids }, nodes: { refId: { $in: ids } } }, $inc: { revision: 1 } }
  );
  // A deleted node takes the files that were waiting inside it along.
  await ApprovalRequest.deleteMany({ $or: [{ refIds: { $size: 0 }, "nodes.0": { $exists: false }, "changes.0": { $exists: false } }, { "location.nodeId": { $in: ids } }] });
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
  cleanApprovalSettings,
  openApproval,
  openApprovals,
  saveWithApproval,
  markReady,
  structureApprovals,
  finishStructure,
  isCourseApprover,
  keepOpen,
  canAct,
  releaseUnsentStructure,
  mergeChanges,
  submitterOf,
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
