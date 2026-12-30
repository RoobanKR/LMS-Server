// While a student is still in a test, their saved MCQ answers are given back
// without the mark: saving each option in turn and reading the mark would show
// the right one. Once the test is handed in they are given as before.

const ExamSession = require("../models/Courses/moduleStructure/ExamSessionModel");
const { isStaffUser } = require("./staffAccess");

/** An MCQ pick as saved: plain text or JSON (matching, ordering), no files, no judge result. */
const isMcqAnswer = (q) =>
  !!q && !!q.codeAnswer && ["text", "json"].includes(String(q.language || "").toLowerCase()) &&
  !q.evaluationBreakdown && !(q.files || []).length && !(q.othersFiles || []).length && !q.notionPages;

function handedIn(user, exerciseId) {
  const id = String(exerciseId);
  for (const course of user?.courses || []) {
    for (const cat of ["We_Do", "You_Do", "I_Do"]) {
      const map = course?.answers?.get?.(cat) || course?.answers?.[cat];
      if (!map) continue;
      for (const list of typeof map.values === "function" ? map.values() : Object.values(map)) {
        const entry = Array.isArray(list) && list.find((e) => String(e?.exerciseId) === id);
        if (entry && entry.status === "completed") return true;
      }
    }
  }
  return false;
}

async function mcqMarksHidden({ user, exerciseId }) {
  if (await isStaffUser(user)) return false;
  if (!handedIn(user, exerciseId)) return true;
  return !!(await ExamSession.exists({ assessmentId: String(exerciseId), studentId: String(user._id), status: "active" }));
}

module.exports = { mcqMarksHidden, isMcqAnswer };
