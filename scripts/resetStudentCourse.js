// Clear EVERYTHING one student has stored in ONE course, so every test,
// assignment and lesson of that course starts fresh for them, as if they had
// just been enrolled. Other courses, other students and the course itself are
// never touched, and the student stays enrolled.
//
// What it clears, for this student in this course only:
//   • answers: I_Do, We_Do and You_Do (every test and assignment record:
//     answers, marks, submitted / terminated / locked state, retest unlocks)
//   • course progress: visited nodes, opened resources, completed exercises
//   • test attempts (ExamSession): timer, tab-switch and security counts,
//     submitted / ended state
//   • per-question activity, screen violations, proctor messages, the
//     accepted security agreement, the one-system lock
//   • saved code (QuestionDraft): otherwise the editor fills the old code in
//   • retest requests and live-question responses
//   • the course's activity log (Daily Report and course report rows);
//     --keepActivity keeps it
//   • compiler runs and the code workspace of this course
// Kept: the account, the enrolment, attendance, notifications, feedback.
//
// DRY-RUN by default: prints what it would clear and changes nothing.
//   node scripts/resetStudentCourse.js --email=a@b.in --course="Sample Python Training"
//   node scripts/resetStudentCourse.js --email=a@b.in --course="Sample Python Training" --commit
// --course takes the course name (looked up among the student's own courses)
// or the course id.
//
// Uses MONGOURI from the .env of the server folder it runs in: run it in
// /var/www/STAGING-Server for the staging database and in /var/www/LMS-Server
// for the live one. The database name is printed before anything else.

const path = require("path");

function parseArgs(argv) {
  const out = { commit: false, keepActivity: false, email: "", course: "" };
  for (const a of argv) {
    if (a === "--commit") out.commit = true;
    else if (a === "--keepActivity") out.keepActivity = true;
    else if (a.startsWith("--email=")) out.email = a.slice("--email=".length).trim();
    else if (a.startsWith("--course=")) out.course = a.slice("--course=".length).trim();
  }
  return out;
}

const CATEGORIES = ["I_Do", "We_Do", "You_Do"];
const NODE_MODELS = ["Module1", "SubModule1", "Topic1", "SubTopic1"];
const isObjectIdString = (s) => /^[a-f0-9]{24}$/i.test(String(s || ""));
const norm = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

// Entries of one answer category (a Mongoose Map, or a plain object after
// .lean()): [[subcategory, entries[]], ...].
function categoryPairs(categoryMap) {
  if (!categoryMap) return [];
  const pairs = typeof categoryMap.entries === "function" && !Array.isArray(categoryMap)
    ? Array.from(categoryMap.entries())
    : Object.entries(categoryMap);
  return pairs.map(([k, v]) => [k, v && v.toObject ? v.toObject() : v]).filter(([, v]) => Array.isArray(v));
}

/**
 * The student's course: `{ course, index }`, or `{ error }`. `wanted` is a
 * course id or a course name; names are matched among the student's own
 * courses only, so two clients' courses of the same name can't be confused.
 */
async function findStudentCourse({ M, user, wanted }) {
  const mine = (user.courses || []).map((c, index) => ({ id: c.courseId ? String(c.courseId) : "", index })).filter((c) => c.id);
  if (!wanted) return { error: "Give the course: --course=\"<name>\" or --course=<id>." };
  if (isObjectIdString(wanted)) {
    const hit = mine.find((c) => c.id === String(wanted));
    if (!hit) return { error: `The student has no course ${wanted}.` };
    const doc = await M("Course-Structure").findById(hit.id, { courseName: 1 }).lean();
    return { course: { id: hit.id, name: (doc && doc.courseName) || "(name not found)" }, index: hit.index };
  }
  const docs = await M("Course-Structure").find({ _id: { $in: mine.map((c) => c.id) } }, { courseName: 1 }).lean();
  const named = docs.filter((d) => norm(d.courseName) === norm(wanted));
  if (named.length === 1) {
    const id = String(named[0]._id);
    return { course: { id, name: named[0].courseName }, index: mine.find((c) => c.id === id).index };
  }
  const list = docs.map((d) => `    ${d._id}  ${d.courseName}`).join("\n") || "    (none)";
  if (!named.length) return { error: `The student has no course named "${wanted}". Their courses:\n${list}` };
  return { error: `More than one of the student's courses is named "${wanted}": give its id with --course=<id>.\n${list}` };
}

/**
 * Count, and with `commit` clear, what `user` has stored in course
 * `course` ({ id, name }, the user's courses[index]). `M(name)` = a model.
 * Returns `{ rows: [[label, count]], total }`.
 */
async function resetStudentCourse({ M, user, course, index, commit = false, keepActivity = false, collectExerciseIdStrings }) {
  const studentId = String(user._id);
  const courseId = String(course.id);
  const userCourse = user.courses[index];
  const rows = [];

  // ── The course's exercises: its nodes, the student's own records, and the
  //    attempts filed under the course (an exercise moved or deleted since). ──
  const nodeDocs = (await Promise.all(
    NODE_MODELS.map((name) => M(name).find({ courses: courseId }, { pedagogy: 1 }).lean()),
  )).flat();
  const exerciseIds = new Set(collectExerciseIdStrings(nodeDocs));
  const answers = userCourse.answers || {};
  const answerCounts = {};
  for (const cat of CATEGORIES) {
    let n = 0;
    for (const [, list] of categoryPairs(answers[cat])) {
      for (const e of list) {
        n++;
        if (e && e.exerciseId) exerciseIds.add(String(e.exerciseId));
      }
    }
    answerCounts[cat] = n;
  }
  const sessionIds = await M("ExamSession").distinct("assessmentId", { studentId, courseId });
  sessionIds.forEach((id) => exerciseIds.add(String(id)));
  const ids = [...exerciseIds];
  const liveQuestionIds = await M("LiveQuestion").find({ courses: courseId }).distinct("_id");

  // ── What is stored ──
  for (const cat of CATEGORIES) rows.push([`Answers ${cat}`, answerCounts[cat]]);
  const progress = userCourse.progress || {};
  const progressCount = (progress.visitedNodes || []).length + (progress.openedResources || []).length
    + (progress.completedExercises || []).length + (progress.lastVisitedNode ? 1 : 0);
  rows.push(["Course progress items", progressCount]);

  const deletes = [
    ["Test attempts (ExamSession)", "ExamSession", { studentId, $or: [{ assessmentId: { $in: ids } }, { courseId }] }],
    ["Per-question activity", "StudentQuestionActivity", { studentId, assessmentId: { $in: ids } }],
    ["Screen violations", "ScreenViolation", { studentId, assessmentId: { $in: ids } }],
    ["Test activity log (Live Dashboard)", "AssessmentActivityLog", { studentId, assessmentId: { $in: ids } }],
    ["Proctor messages", "ProctorMessage", { studentId, assessmentId: { $in: ids } }],
    ["Security agreements", "AssessmentAcknowledgement", { studentId, assessmentId: { $in: ids } }],
    ["One-system locks", "ExamDeviceLock", { studentId, exerciseId: { $in: ids } }],
    ["Saved code (QuestionDraft)", "QuestionDraft", { userId: studentId, exerciseId: { $in: ids } }],
    ["Retest requests", "RetestRequest", { courseId, studentId }],
    ["Live-question responses", "StudentResponse", { student: studentId, liveQuestion: { $in: liveQuestionIds } }],
    ["Code workspace", "StudentWorkspace", { userId: studentId, courseId }],
  ];
  if (!keepActivity) {
    deletes.push(["Activity log (Daily Report)", "ActivityLog", {
      userId: studentId, $or: [{ courseId }, { "details.exerciseId": { $in: ids } }],
    }]);
  }
  for (const [label, name, filter] of deletes) rows.push([label, await M(name).countDocuments(filter)]);

  const compiler = await M("Compiler12").findOne({ userId: studentId }, { courses: 1 }).lean();
  const compilerRuns = ((compiler && compiler.courses) || [])
    .filter((c) => c && String(c.courseId) === courseId)
    .reduce((n, c) => n + ((c.submissions || []).length || 0), 0);
  rows.push(["Compiler runs", compilerRuns]);

  const total = rows.reduce((n, [, c]) => n + c, 0);
  if (!commit) return { rows, total, exerciseCount: ids.length };

  // ── Clear ──
  // The user record first: once its answers are gone the course shows Start.
  if (!userCourse.answers) userCourse.answers = {};
  for (const cat of CATEGORIES) {
    const m = userCourse.answers[cat];
    if (m && typeof m.clear === "function") m.clear();
    else userCourse.answers[cat] = new Map();
    user.markModified(`courses.${index}.answers.${cat}`);
  }
  userCourse.progress = { visitedNodes: [], openedResources: [], completedExercises: [], lastVisitedNode: "", lastVisitedAt: null };
  user.markModified(`courses.${index}.progress`);
  await user.save();

  for (const [, name, filter] of deletes) await M(name).deleteMany(filter);
  if (compilerRuns > 0) {
    await M("Compiler12").updateOne({ userId: studentId }, { $pull: { courses: { courseId } } });
  }
  return { rows, total, exerciseCount: ids.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.email || !args.course) {
    console.error('Usage: node scripts/resetStudentCourse.js --email=<student email> --course="<course name or id>" [--commit] [--keepActivity]');
    process.exit(1);
  }
  require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
  const mongoose = require("mongoose");
  // Registers every model the course cascade knows (users, nodes, attempts,
  // drafts, logs, …); the two below are not among them.
  const { collectExerciseIdStrings } = require("../utils/cascadeDeleteCourses");
  require("../models/Courses/moduleStructure/AssessmentAcknowledgementModel");
  require("../models/Courses/moduleStructure/ExamDeviceLockModel");
  require("../models/Courses/moduleStructure/AssessmentActivityLogModel");
  const M = (name) => mongoose.model(name);

  if (!process.env.MONGOURI) {
    console.error("MONGOURI not set in this server folder's .env: cannot connect.");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGOURI);
  console.log("── Reset one student's course ─────────────────────────────────");
  console.log(`Database : ${mongoose.connection.name}`);
  console.log(`Mode     : ${args.commit ? "COMMIT (clears it)" : "DRY-RUN (changes nothing)"}`);

  try {
    const email = args.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const user = await M("LMS-User").findOne({ email: new RegExp(`^${email}$`, "i") });
    if (!user) throw new Error(`No user with email ${args.email}.`);
    console.log(`Student  : ${[user.firstName, user.lastName].filter(Boolean).join(" ") || "(no name)"} (${user._id})`);

    const found = await findStudentCourse({ M, user, wanted: args.course });
    if (found.error) throw new Error(found.error);
    console.log(`Course   : ${found.course.name} (${found.course.id})`);
    console.log("───────────────────────────────────────────────────────────────");

    const { rows, total, exerciseCount } = await resetStudentCourse({
      M, user, course: found.course, index: found.index,
      commit: args.commit, keepActivity: args.keepActivity, collectExerciseIdStrings,
    });
    console.log(`Exercises in the course: ${exerciseCount}\n`);
    for (const [label, n] of rows) console.log(`  ${label.padEnd(30)} ${n}`);
    if (args.keepActivity) console.log(`  ${"Activity log (Daily Report)".padEnd(30)} kept`);
    console.log("");
    if (!args.commit) {
      console.log(`DRY-RUN: nothing was changed. ${total} item(s) would be cleared.`);
      console.log("Run again with --commit to clear them.");
    } else {
      console.log(`✅ Cleared ${total} item(s). Every test and assignment of this course starts fresh for this student.`);
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`resetStudentCourse: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, findStudentCourse, resetStudentCourse };
