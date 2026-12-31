// What was changed in a course's structure since it was last sent for approval:
// hours, merges, levels, names, skills, order, moves and removals. (New modules
// and topics are held back by utils/courseApproval.js openApproval instead.)
//
// A change works at once, for staff and students: it is noted in the course's
// unsent structure request, so Finish has something to send and the approver
// sees what was changed, from what to what.
//
// Every route that can change the structure runs behind trackStructureChange,
// which compares the course before and after. So a new kind of edit needs a
// field in `snapshot`, not a line in each controller.
const mongoose = require("mongoose");
const ApprovalRequest = require("../models/Courses/ApprovalRequestModel");
const CourseStructure = require("../models/Courses/courseStructureModal");
const Module1 = require("../models/Courses/moduleStructure/moduleModal");
const SubModule1 = require("../models/Courses/moduleStructure/subModuleModal");
const Topic1 = require("../models/Courses/moduleStructure/topicModal");
const SubTopic1 = require("../models/Courses/moduleStructure/subTopicModal");
const PedagogyView = require("../models/Courses/moduleStructure/pedagogyViewModal");
const LevelView = require("../models/Courses/moduleStructure/levelModel");
const { buildInitialApprovalWorkflow } = require("./approvalWorkflow");
const { structureApprovals, mergeChanges, submitterOf, isCourseApprover, keepOpen } = require("./courseApproval");

const idOf = (v) => String((Array.isArray(v) ? v[0] : v)?._id || (Array.isArray(v) ? v[0] : v) || "");
const plain = (v) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, 2000);
const skillsText = (t) => ["coreProgram", "frontend", "database"].flatMap((k) => t?.[k] || []).map(plain).filter(Boolean).join(", ");

const NODE_FIELDS = {
  title: ["Name", (n) => plain(n.title)],
  description: ["Description", (n) => plain(n.description)],
  duration: ["Duration", (n) => plain(n.duration)],
  phase: ["Phase", (n) => plain(n.phase)],
  skills: ["Skills", (n) => skillsText(n.testConfiguration)],
  isAssessment: ["Assessment box", (n) => (n.isAssessment ? "Ticked" : "Not ticked")],
};
const ACTIVITY_TABS = { iDo: "I Do", weDo: "We Do", youDo: "You Do" };

/** The nodes an hours or level entry is about: those of its deepest level. */
const rowIds = (p) => {
  const list = [p.subTopic, p.topic, p.subModule, p.module].find((l) => l?.length) || [];
  return [...new Set(list.map(idOf))].sort();
};

const snapshot = async (courseId) => {
  const fields = "title description duration phase testConfiguration isAssessment index moduleId subModuleId topicId";
  const [lists, pedagogies, levels] = await Promise.all([
    Promise.all([Module1, SubModule1, Topic1, SubTopic1].map((M) => M.find({ courses: courseId }).select(fields).lean())),
    PedagogyView.find({ courses: courseId }).select("pedagogies").lean(),
    LevelView.find({ courses: courseId }).select("levels").lean(),
  ]);
  const nodes = new Map();
  for (const n of lists.flat()) nodes.set(String(n._id), { ...n, parent: idOf(n.topicId || n.subModuleId || n.moduleId) });

  // key → { ids, label, value }
  const values = new Map();
  for (const p of pedagogies.flatMap((v) => v.pedagogies || [])) {
    const ids = rowIds(p);
    for (const [tab, name] of Object.entries(ACTIVITY_TABS)) {
      for (const a of p[tab] || []) {
        const key = `hours:${tab}:${a.type}:${ids}`;
        const hours = (values.get(key)?.hours || 0) + (Number(a.duration) || 0);
        values.set(key, { ids, label: `${name} › ${a.type} hours`, hours, value: hours ? String(hours) : "" });
      }
    }
  }
  for (const l of levels.flatMap((v) => v.levels || [])) {
    const ids = rowIds(l);
    values.set(`level:${ids}`, { ids, label: "Level", value: plain(l.level) });
  }
  return { nodes, values };
};

/** Names of the children of each node, in order, counting only `ids`. */
const orderOf = (nodes, ids) => {
  const byParent = new Map();
  [...nodes.entries()].filter(([id]) => ids.has(id))
    .sort(([a, x], [b, y]) => (x.index ?? 0) - (y.index ?? 0) || (a < b ? -1 : 1))
    .forEach(([id, n]) => byParent.set(n.parent, [...(byParent.get(n.parent) || []), id]));
  return byParent;
};

/**
 * @param unsent ids nobody has been asked to approve yet: they are sent as they
 *   are, so an edit of one is no change
 * @param held   ids that were never approved: removing one is no change either
 */
const compare = (before, after, { unsent, held }) => {
  const changes = [];
  const nameOf = (id) => plain((after.nodes.get(id) || before.nodes.get(id))?.title);
  const parentOf = (id) => (after.nodes.get(id) || before.nodes.get(id))?.parent || "";
  const about = (ids) => {
    const parents = [...new Set(ids.map(parentOf))];
    return { title: ids.map(nameOf).filter(Boolean).join(", "), under: parents.length === 1 ? nameOf(parents[0]) : "", refs: ids };
  };

  const removed = [...before.nodes.keys()].filter((id) => !after.nodes.has(id));
  for (const id of removed) {
    // Its parent went too: that one says it all.
    if (held.has(id) || removed.includes(before.nodes.get(id).parent)) continue;
    changes.push({ key: `removed:${id}`, removed: true, label: "Removed", from: "", to: "", ...about([id]) });
  }

  const kept = new Set([...before.nodes.keys()].filter((id) => after.nodes.has(id)));
  for (const id of kept) {
    if (unsent.has(id)) continue;
    const was = before.nodes.get(id), is = after.nodes.get(id);
    for (const [field, [label, read]] of Object.entries(NODE_FIELDS)) {
      if (read(was) !== read(is)) changes.push({ key: `${field}:${id}`, label, from: read(was), to: read(is), ...about([id]) });
    }
    if (was.parent !== is.parent) {
      changes.push({ key: `moved:${id}`, label: "Moved", from: nameOf(was.parent), to: nameOf(is.parent), ...about([id]) });
    }
  }

  const stayed = new Set([...kept].filter((id) => before.nodes.get(id).parent === after.nodes.get(id).parent && !unsent.has(id)));
  const oldOrder = orderOf(before.nodes, stayed);
  for (const [parent, ids] of orderOf(after.nodes, stayed)) {
    const old = oldOrder.get(parent) || [];
    if (old.join() === ids.join()) continue;
    changes.push({
      key: `order:${parent}`, label: "Order", title: nameOf(parent) || "Modules", under: "", refs: [],
      from: old.map(nameOf).join(", "), to: ids.map(nameOf).join(", "),
    });
  }

  for (const key of new Set([...before.values.keys(), ...after.values.keys()])) {
    const was = before.values.get(key), is = after.values.get(key);
    const from = was?.value || "", to = is?.value || "";
    const ids = (is || was).ids;
    // Gone together with the nodes it was for.
    if (from === to || (ids.length && ids.every((id) => removed.includes(id)))) continue;
    changes.push({ key, label: (is || was).label, from, to, ...about(ids) });
  }
  return { changes, removed };
};

/**
 * Add them to the course's unsent structure request, or start one. What an
 * approver of the course changes needs no approval: it only replaces what was
 * noted about the same thing.
 */
const record = async (course, user, { changes, removed }) => {
  if (!changes.length && !removed.length) return;
  const courseId = String(course._id);
  const gone = new Set(removed);
  const own = await isCourseApprover(courseId, user);
  const keys = new Set(changes.map((c) => c.key));
  // Again when somebody else changed the request in between.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const draft = await ApprovalRequest.findOne({ courseId, kind: "structure", overallStatus: "in_progress", ready: false })
      .sort({ createdAt: -1 }).lean();
    if (own && !draft) return;
    const all = (own ? draft.changes.filter((c) => !keys.has(c.key)) : mergeChanges([...(draft?.changes || []), ...changes]))
      .filter((c) => c.removed || !c.refs.length || !c.refs.every((id) => gone.has(id)));
    if (!draft) {
      if (!all.length) return;
      await keepOpen(courseId);
      const who = submitterOf(user);
      // Without an approver it is still noted; Finish says that one is missing.
      const workflow = await buildInitialApprovalWorkflow(courseId, who);
      await ApprovalRequest.create({
        institution: course.institution, courseId, kind: "structure", title: "Course structure", changes: all, ready: false,
        steps: workflow?.steps || [],
        submittedBy: who.userId, submittedByName: who.name, submittedByEmail: who.email,
      });
      return;
    }
    const at = { _id: draft._id, revision: draft.revision };
    if (!all.length && !draft.refIds.length && !draft.nodes.length) {
      if ((await ApprovalRequest.deleteOne(at)).deletedCount) return; // everything was put back
    } else if ((await ApprovalRequest.updateOne(at, { $set: { changes: all }, $inc: { revision: 1 } })).modifiedCount) return;
  }
  throw new Error("the structure request kept changing");
};

/**
 * Route middleware: note what this request changes in the structure.
 * `findCourse(req)` gives the course id. It never fails the request itself.
 */
const trackStructureChange = (findCourse) => async (req, res, next) => {
  let done = null;
  try {
    const courseId = idOf(await findCourse(req));
    const course = mongoose.Types.ObjectId.isValid(courseId)
      ? await CourseStructure.findById(courseId).select("institution approvalSettings batchAndParticipants.users.user").lean()
      : null;
    const state = course && (await structureApprovals([course])).get(courseId);
    if (state) {
      const [open, before] = await Promise.all([
        ApprovalRequest.find({ courseId, kind: "structure", overallStatus: { $ne: "approved" } }).select("refIds ready overallStatus").lean(),
        snapshot(courseId),
      ]);
      const old = state.neverSent.map((n) => n.refId);
      const unsent = open.filter((r) => r.ready === false || r.overallStatus === "rejected");
      const known = {
        held: new Set([...old, ...open.flatMap((r) => r.refIds)]),
        unsent: new Set([...old, ...unsent.flatMap((r) => r.refIds)]),
      };
      done = async () => record(course, req.user, compare(before, await snapshot(courseId), known));
    }
  } catch (err) {
    console.error("trackStructureChange:", err);
  }
  if (done) {
    // Noted before the answer goes out: the page asks for the status right after.
    const send = res.json.bind(res);
    res.json = (body) => {
      res.json = send;
      done().catch((err) => console.error("trackStructureChange:", err)).finally(() => send(body));
      return res;
    };
  }
  next();
};

const NODE_MODELS = { Module1, SubModule1, Topic1, SubTopic1, "pedagogy-view": PedagogyView, "level-view": LevelView };
const courseOf = async (Model, filter) => (await Model.findOne(filter).select("courses").lean())?.courses;

/** How each kind of route names its course. */
const fromBody = (req) => req.body?.courses;
const fromNode = (Model) => (req) => courseOf(Model, { _id: req.params.id });
const fromDelete = (req) => NODE_MODELS[req.params.model]
  && courseOf(NODE_MODELS[req.params.model], { _id: { $in: String(req.params.id).split(",").map((x) => x.trim()).filter(mongoose.isValidObjectId) } });
const fromHoursItem = (req) => ["iDo", "weDo", "youDo"].includes(req.params.activityType)
  && courseOf(PedagogyView, { [`pedagogies.${req.params.activityType}._id`]: req.params.itemId });
const fromLevelView = (req) => courseOf(LevelView, { _id: req.params.documentId });
const fromLevel = (req) => courseOf(LevelView, { "levels._id": req.params.id });

module.exports = { trackStructureChange, fromBody, fromNode, fromDelete, fromHoursItem, fromLevelView, fromLevel };
