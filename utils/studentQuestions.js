// What a student's browser is given of a question.
//
//   • Never the answer to an MCQ. The server marks it (utils/mcqMarking.js).
//   • Before a You Do test opens, nothing of what is asked: only what the
//     instructions page counts with (type, marks, level, section). The page
//     reads the test again when it opens.
//
// Used by every read that sends exercises: services/testCaseVisibility.js (the
// course reads) and shieldStudentReads below (the exercise routes).

const { isStudentView } = require("./studentView");
const { startsAtIfNotOpen } = require("./youDoStartGate");
const { isStaffUser } = require("./staffAccess");
const { isMcqQuestion } = require("./mcqMarking");

const text = (v) => String(v ?? "");
const byText = (key) => (a, b) => text(a?.[key]).localeCompare(text(b?.[key]));

/** Takes the answer out of a plain MCQ question, in place. */
function hideMcqAnswer(q) {
  if (!isMcqQuestion(q)) return;
  if (Array.isArray(q.mcqQuestionOptions)) {
    q.mcqQuestionOptions = q.mcqQuestionOptions.map((o) => {
      if (!o || typeof o !== "object") return o;
      const { isCorrect, ...rest } = o;
      return rest;
    });
  }
  if ("mcqQuestionCorrectAnswers" in q) q.mcqQuestionCorrectAnswers = [];
  for (const key of ["trueFalseAnswer", "numericAnswer"]) if (key in q) q[key] = null;
  for (const key of ["shortAnswer", "essayAnswer", "explanation", "mcqQuestionExplanation"]) if (key in q) q[key] = "";
  // Matching: both columns are shown, so both go, the right one in ABC order.
  if (Array.isArray(q.matchingPairs)) {
    const rights = q.matchingPairs.map((p) => ({ right: p?.right })).sort(byText("right"));
    q.matchingPairs = q.matchingPairs.map((p, i) => ({ ...p, right: rights[i].right }));
  }
  // Ordering: the items in ABC order, numbered as they stand.
  if (Array.isArray(q.orderingItems)) {
    q.orderingItems = [...q.orderingItems].sort(byText("text")).map((it, i) => ({ ...it, order: i + 1 }));
  }
}

const SHOWN_BEFORE_START = [
  "_id", "questionType", "mcqQuestionType", "isActive", "sequence", "sectionId", "sectionName",
  "score", "points", "marks", "mcqQuestionScore", "difficulty", "mcqQuestionDifficulty", "mcqQuestionRequired",
];
const notOpenYet = (exercise, now) => !isStudentView() && !!startsAtIfNotOpen(exercise, now);

/** A plain exercise as a student may see it now, in place. */
function shieldExercise(exercise, { youDo = true, now = new Date() } = {}) {
  if (!exercise || !Array.isArray(exercise.questions)) return;
  if (youDo && notOpenYet(exercise, now)) {
    exercise.questions = exercise.questions.map((q) => {
      const out = {};
      for (const key of SHOWN_BEFORE_START) if (q && q[key] !== undefined) out[key] = q[key];
      return out;
    });
    exercise.questionsLocked = true;
    return;
  }
  exercise.questions.forEach(hideMcqAnswer);
}

/** True when the reader gets the student's copy. `role` as userAuthOptional
 *  fills it in; a reader without one is never taken for staff. */
function readsAsStudent(user) {
  if (isStudentView()) return true;
  const role = user?.role;
  if (!role || typeof role !== "object") return true;
  const names = [role.originalRole, role.renameRole, role.roleName, role.roleValue].filter(Boolean).map(String);
  return !names.length || names.some((n) => n.toLowerCase().includes("student"));
}

const SECTION = /^(I|We|You)_Do$/;
const isExercise = (v) => Array.isArray(v.questions) && (!!v.exerciseInformation || !!v.availabilityPeriod || !!v.exerciseType);

/** Walks a plain reply: exercises, and questions sent without theirs. */
function shieldReply(node, stripQuestion, section = "") {
  if (!node || typeof node !== "object") return;
  const named = [node.section, node.tabType].find((v) => SECTION.test(v));
  if (named) section = named;
  if (Array.isArray(node)) { for (const v of node) shieldReply(v, stripQuestion, section); return; }
  // { questions, exercise: {…settings} } (questions-get) is one exercise in two parts
  if (Array.isArray(node.questions) && node.exercise?.availabilityPeriod) {
    const whole = { questions: node.questions, availabilityPeriod: node.exercise.availabilityPeriod };
    shieldExercise(whole, { youDo: node.entity?.tabType === undefined || node.entity.tabType === "You_Do" });
    node.questions = whole.questions;
  }
  if (isExercise(node)) {
    const where = node.location?.section || section;
    shieldExercise(node, { youDo: !where || where === "You_Do" });
  }
  if (isMcqQuestion(node)) { hideMcqAnswer(node); return; }
  if (node.testCases || node.solutionCode !== undefined) stripQuestion(node);
  for (const [key, value] of Object.entries(node)) {
    if (value && typeof value === "object") shieldReply(value, stripQuestion, SECTION.test(key) ? key : section);
  }
}

/** After userAuth, on routes that send exercises or questions. */
async function shieldStudentReads(req, res, next) {
  if (!isStudentView() && (await isStaffUser(req.user))) return next();
  const { stripHiddenOnQuestion } = require("../services/testCaseVisibility");
  const json = res.json;
  res.json = function (body) {
    res.json = json;
    let plain = body;
    try {
      plain = JSON.parse(JSON.stringify(body));
      shieldReply(plain, stripHiddenOnQuestion);
    } catch (err) {
      console.error("[shieldStudentReads]", err?.message || err);
      return json.call(this.status(500), { message: [{ key: "error", value: "Could not read the exercise" }] });
    }
    return json.call(this, plain);
  };
  return next();
}

module.exports = { hideMcqAnswer, shieldExercise, shieldStudentReads, readsAsStudent };
