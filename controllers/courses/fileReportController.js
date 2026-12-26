const mongoose = require("mongoose");
const CourseStructure = require("../../models/Courses/courseStructureModal");
const User = require("../../models/UserModel");
const { SlideExercise, SlideExerciseAttempt } = require("../../models/Courses/SlideExerciseModel");
const { isStudentParticipant } = require("./moduleStructure/liveDashboard");
const { isStaffUser } = require("../../utils/staffAccess");
const { roleNamesOf, normalizeRoleName } = require("../../utils/pocScope");
const { trialIdsOf } = require("../../utils/trialUsers");

// The report inside a PPT / PDF / Word / video viewer: how the class did on the
// MCQs and coding exercises of this one file.
//
//   GET /file-report/:nodeId?fileId=&tabType=&withTrial=
//
// It answers with the file's questions, the students they were for, and each
// student's latest answer / runs; the page (file-report/reportModel.ts) does
// the counting. Read only. The Live MCQ window asks for the trial participants
// too (`withTrial=1`, as the Live Dashboard does): marked, and never counted.
//
// Where things are kept:
//   MCQ questions   on the file itself (mcqQuestions)
//   MCQ answers     lms-users courses[].answers.<tab>.<fileId>.answers, one more
//                   entry each time a question is answered: the latest counts,
//                   as in the Daily Report
//   coding          SlideExercise + SlideExerciseAttempt (who pressed Run)
//   how far read    the file's studentFileProgress
// Live poll questions are not part of it: they are voted on without a name.

const msg = (value, key = "error") => ({ message: [{ key, value }] });
const str = (v) => (v == null ? "" : String(v));
const isId = (v) => /^[a-f\d]{24}$/i.test(str(v));
const TABS = ["I_Do", "We_Do", "You_Do"];

const nodeModels = () => [
  require("../../models/Courses/moduleStructure/moduleModal"),
  require("../../models/Courses/moduleStructure/subModuleModal"),
  require("../../models/Courses/moduleStructure/topicModal"),
  require("../../models/Courses/moduleStructure/subTopicModal"),
];

// ── Finding the file ────────────────────────────────────────────────────────

const inContainer = (c, fileId) => {
  if (!c || typeof c !== "object") return null;
  const hit = (Array.isArray(c.files) ? c.files : []).find((f) => str(f?._id) === fileId);
  if (hit) return hit;
  for (const list of [c.folders, c.subfolders]) {
    for (const folder of Array.isArray(list) ? list : []) {
      const found = inContainer(folder, fileId);
      if (found) return found;
    }
  }
  return null;
};
const inSection = (section, fileId) => {
  for (const c of Object.values(section || {})) {
    const f = inContainer(c, fileId);
    if (f) return f;
  }
  return null;
};

/** The module, sub module, topic or sub topic a file is in, with that tab's content. */
const loadNode = async (nodeId, tab) =>
  isId(nodeId) && TABS.includes(tab)
    ? (await Promise.all(nodeModels().map((M) => M.findById(nodeId).select(`title courses pedagogy.${tab} batchPedagogy`).lean()))).find(Boolean) || null
    : null;

/** The file, and the batch whose own copy it is ("" = shared by all batches). */
function findFile(node, tab, fileId) {
  const shared = inSection(node?.pedagogy?.[tab], fileId);
  if (shared) return { file: shared, batchKey: "" };
  for (const [key, container] of Object.entries(node?.batchPedagogy || {})) {
    const f = inSection(container?.[tab], fileId);
    if (f) return { file: f, batchKey: key };
  }
  return null;
}

// ── Questions and answers ───────────────────────────────────────────────────

// An option's text: saved as text, or (old saves) as one character per key
const optionText = (o) => {
  if (typeof o === "string") return o;
  if (typeof o?.text === "string") return o.text;
  return Object.entries(o || {})
    .filter(([k]) => /^\d+$/.test(k))
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, v]) => str(v))
    .join("");
};

const placeOfMcq = (q) => Math.round(Number(q.pageNumber || q.videoTimestamp || q.timestamp || 0)) || 0;

const mcqsOf = (file) =>
  (file.mcqQuestions || [])
    .filter((q) => q && q.isActive !== false)
    .map((q) => ({
      id: str(q._id),
      kind: "mcq",
      position: placeOfMcq(q),
      title: str(q.mcqQuestion?.questionTitle),
      topic: str(q.mcqQuestion?.topic),
      options: (q.mcqQuestion?.options || []).map((o) => ({ text: optionText(o), correct: !!o?.isCorrect, ...(o?.imageUrl ? { image: o.imageUrl } : {}) })),
    }));

const textOf = (v) => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join(" ");
  if (typeof v === "object") return textOf(v.value ?? v.text ?? "");
  return str(v);
};
const codingOf = (exercises) =>
  exercises.flatMap((e) =>
    (e.questions || [])
      .filter((q) => q && typeof q === "object")
      .map((q, i) => ({
        id: str(q._id || q.id),
        kind: "code",
        position: Number(e.position) || 0,
        title: textOf(q.title ?? q.questionTitle ?? q.name) || `Question ${i + 1}`,
        exercise: e.title || "",
        module: e.module || "",
        exerciseId: str(e._id),
      })));

/** A student's records on the file → their latest answer per question.
 *  An answer is kept as the option's text. While that option is still on the
 *  question, the question as it is now says whether it is right, so an answer
 *  key put right after the class counts. */
function latestAnswers(records, questions) {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const latest = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    const id = str(r?.questionId);
    if (!byId.has(id)) continue; // the question was deleted
    const at = new Date(r.submittedAt || 0).getTime() || 0;
    const known = latest.get(id);
    const tries = (known?.tries || 0) + 1;
    latest.set(id, known && known.at > at ? { ...known, tries } : { at, r, tries });
  }
  return [...latest].map(([questionId, { at, r, tries }]) => {
    const { options } = byId.get(questionId);
    const said = str(r.selectedChoice).trim();
    const same = options.map((o, i) => (o.text.trim() === said ? i : -1)).filter((i) => i >= 0);
    const pick = same.find((i) => options[i].correct === !!r.isCorrect) ?? same[0] ?? -1;
    return {
      questionId,
      pick,
      text: str(r.selectedChoice),
      correct: pick >= 0 ? options[pick].correct : !!r.isCorrect,
      tries,
      at: at ? new Date(at).toISOString() : null,
    };
  });
}

/** These people's latest answers to the MCQs of a file. */
async function answersOf(userIds, courseId, tab, fileId, mcqs) {
  if (!mcqs.length || !userIds.length || !TABS.includes(tab) || !isId(fileId)) return [];
  const rows = await User.aggregate([
    { $match: { _id: { $in: userIds } } },
    { $project: { c: { $filter: { input: { $ifNull: ["$courses", []] }, as: "c", cond: { $eq: [{ $toString: "$$c.courseId" }, courseId] } } } } },
    { $project: { records: { $map: { input: "$c", as: "c", in: `$$c.answers.${tab}.${fileId}.answers` } } } },
  ]);
  return rows.flatMap((row) =>
    latestAnswers((row.records || []).filter(Array.isArray).flat(), mcqs).map((a) => ({ studentId: str(row._id), ...a })));
}

// ── The students ────────────────────────────────────────────────────────────
// As in the Live Dashboard: a trainer sees the batches they teach, everyone
// else the whole course; trial participants are left out, or marked. A batch's
// own copy of a file is only for that batch.
async function classOf(user, courseId, batchKey, withTrial) {
  const course = await CourseStructure.findById(courseId)
    .select("courseName institution batchAndParticipants")
    .populate({
      path: "batchAndParticipants.users.user",
      model: "LMS-User",
      select: "_id email firstName lastName rollNumber userId role",
      populate: { path: "role", model: "Role", select: "originalRole renameRole roleValue" },
    })
    .lean();
  if (!course) return { status: 404, error: "Course not found" };
  if (course.institution && str(course.institution) !== str(user.institution)) {
    return { status: 403, error: "This course belongs to another institution" };
  }
  let batches = course.batchAndParticipants || [];
  const one = batchKey && batches.filter((b) => str(b._id) === batchKey);
  if (one && one.length) batches = one;
  const trainer = (await roleNamesOf(user)).map(normalizeRoleName).some((n) => n.includes("trainer"));
  if (trainer) {
    const own = batches.filter((b) => (b.users || []).some((e) => str(e?.user?._id || e?.user) === str(user._id)));
    if (own.length) batches = own;
  }
  const trial = trialIdsOf(course);
  const students = new Map();
  const names = [];
  for (const b of batches) {
    let any = false;
    const id = str(b._id);
    for (const { user: u } of b.users || []) {
      const uid = str(u?._id);
      const isTrial = trial.has(uid);
      if (!uid || (isTrial && !withTrial) || !isStudentParticipant(u)) continue;
      if (!isTrial) any = true;
      if (!students.has(uid)) {
        students.set(uid, {
          id: uid,
          name: [u.firstName, u.lastName].map((s) => str(s).trim()).filter(Boolean).join(" ") || str(u.email),
          regNo: str(u.rollNumber).trim() || str(u.userId).trim(),
          email: str(u.email),
          batchIds: [],
          ...(isTrial ? { isTrial } : {}),
        });
      }
      const s = students.get(uid);
      if (!s.batchIds.includes(id)) s.batchIds.push(id);
    }
    if (any) names.push({ id, name: [b.phase, b.batchName || b.name].map((s) => str(s).trim()).filter(Boolean).join(" · ") || "Batch" });
  }
  return { course, batches: names, students: [...students.values()] };
}

exports.fileReport = async (req, res) => {
  try {
    if (!(await isStaffUser(req.user))) return res.status(403).json(msg("Only trainers and admins can see this report"));
    const nodeId = str(req.params.nodeId);
    const fileId = str(req.query.fileId);
    const tab = TABS.includes(req.query.tabType) ? req.query.tabType : "I_Do";
    if (!isId(nodeId) || !isId(fileId)) return res.status(400).json(msg("The file is not known"));

    const node = await loadNode(nodeId, tab);
    const found = node && findFile(node, tab, fileId);
    if (!found) return res.status(404).json(msg("This file is no longer in the course"));
    const { file, batchKey } = found;
    const courseId = str(Array.isArray(node.courses) ? node.courses[0] : node.courses);

    const who = await classOf(req.user, courseId, batchKey, req.query.withTrial === "1");
    if (who.error) return res.status(who.status).json(msg(who.error));
    const userIds = who.students.map((s) => new mongoose.Types.ObjectId(s.id));

    const mcqs = mcqsOf(file);
    const exercises = await SlideExercise.find({ entityId: nodeId, fileId, isActive: { $ne: false } }).sort({ position: 1 }).lean();
    const coding = codingOf(exercises);

    const [answers, runRows] = await Promise.all([
      answersOf(userIds, courseId, tab, fileId, mcqs),
      coding.length && userIds.length
        ? SlideExerciseAttempt.aggregate([
            { $match: { exerciseId: { $in: exercises.map((e) => e._id) }, userId: { $in: userIds } } },
            { $sort: { submittedAt: 1 } },
            {
              $group: {
                _id: { q: "$questionId", u: "$userId", e: "$exerciseId" },
                runs: { $sum: { $max: [1, { $ifNull: ["$runs", 1] }] } },
                first: { $first: "$submittedAt" },
                last: { $last: "$updatedAt" },
                language: { $last: "$language" },
              },
            },
          ])
        : [],
    ]);

    const codeKeys = new Set(coding.map((q) => `${q.exerciseId}:${q.id}`));
    const runs = runRows
      .filter((r) => codeKeys.has(`${str(r._id.e)}:${str(r._id.q)}`))
      .map((r) => ({ studentId: str(r._id.u), questionId: str(r._id.q), runs: r.runs, language: r.language || "", at: r.last || r.first || null }));
    const inClass = new Set(who.students.map((s) => s.id));
    const reached = {};
    for (const p of file.studentFileProgress || []) {
      if (inClass.has(str(p?.studentId)) && p.highestPageReached > 0) reached[str(p.studentId)] = p.highestPageReached;
    }

    return res.json({
      data: {
        courseName: who.course.courseName || "",
        nodeTitle: node.title || "",
        fileName: file.fileName || "",
        questions: [...mcqs, ...coding.map(({ exerciseId, ...q }) => q)],
        batches: who.batches,
        students: who.students,
        answers,
        runs,
        reached,
      },
    });
  } catch (err) {
    console.error("fileReport:", err);
    return res.status(500).json(msg("Could not load the report"));
  }
};

exports.helpers = { findFile, loadNode, mcqsOf, codingOf, latestAnswers, answersOf };
