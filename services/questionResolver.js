// Authoritative question fetch — used by the server judge so the trainer's
// hidden test cases and function name are read from the pedagogy tree, not
// from whatever the browser happens to send.
//
// Mirrors the same lookup the existing `getRerunContext` /
// `rerunSubmissions` controllers use (nodeType + nodeId → live Mongoose
// entity → locateExerciseContainer → exercise.questions[i]). That path is
// already the source of truth for "which test cases belong to this
// question" on the trainer re-run flow; reusing it here keeps student
// submissions judged against the exact same data.
//
// Returns null when the question can't be found so the caller can decide
// how to degrade (fall back to client-sent testCases, log a warning,
// or refuse to score). Never throws for a bad lookup — those are
// legitimate "question was deleted" cases.

const mongoose = require('mongoose');
const { locateExerciseContainer } = require('../utils/pedagogyScope');

const MODEL_MAP_LAZY = () => ({
  module:    mongoose.model('Module1'),
  submodule: mongoose.model('SubModule1'),
  topic:     mongoose.model('Topic1'),
  subtopic:  mongoose.model('SubTopic1'),
});

// The You Do "Assessment" activity has several spellings for one activity:
// - the course's activity list ("Assessment") gives student pages `assessment`;
// - exercises are stored under the app's long-standing key `assesment`;
// - older content uses the plurals.
// An exact-key miss left the judge with no question, so Run tests showed no
// per-case results and every submit kept a score of 0. When the exact key
// misses, the other spellings are tried. This is read-only (the judge), so
// writers that build save paths from the key are not affected.
const ASSESSMENT_KEYS = ['assessment', 'assesment', 'assessments', 'assesments'];
const subcategoryKeysFor = (subcategory) => {
  const key = String(subcategory || '');
  if (!ASSESSMENT_KEYS.includes(key.toLowerCase())) return [key];
  return [key, ...ASSESSMENT_KEYS.filter((k) => k !== key)];
};

/**
 * resolveQuestionWithExercise({ nodeType, nodeId, category, subcategory, exerciseId, questionId })
 *
 * @returns {{question: object, exercise: object}|null} the raw question sub-document (with testCases[],
 *                         solutions.functionName, score/points, questionType),
 *                         or null if any lookup step fails.
 */
async function resolveQuestionWithExercise({
  nodeType,
  nodeId,
  category,
  subcategory,
  exerciseId,
  questionId,
}) {
  if (!nodeType || !nodeId || !category || !exerciseId || !questionId) return null;

  const models = MODEL_MAP_LAZY();
  // Some exercise pages send the plural ("topics" — their fallback when the
  // exercise carries no node type); it names the same model.
  const key = String(nodeType).toLowerCase();
  const Model = models[key] || models[key.replace(/s$/, '')];
  if (!Model) return null;

  let entity;
  try {
    entity = await Model.findById(nodeId);
  } catch (_) {
    return null;
  }
  if (!entity) return null;

  let located = null;
  for (const key of subcategoryKeysFor(subcategory)) {
    located = locateExerciseContainer(entity, category, key, exerciseId);
    if (located && located.exercise) break;
  }
  if (!located || !located.exercise) return null;

  const question = (located.exercise.questions || [])
    .find((q) => q && String(q._id) === String(questionId));
  if (!question) return null;
  // Returned as a pair (rather than mutating the Mongoose subdocument) so
  // callers can read exercise-level settings — notably `evaluationMethod` —
  // without a second lookup.
  return { question, exercise: located.exercise };
}

/**
 * Back-compat wrapper: the question sub-document alone, or null.
 */
async function resolveQuestion(args) {
  const found = await resolveQuestionWithExercise(args);
  return found ? found.question : null;
}

/**
 * Convenience: return only the fields the judge needs, with sensible defaults.
 * Returns null when resolveQuestion returns null.
 */
async function loadForJudge(args) {
  const found = await resolveQuestionWithExercise(args);
  if (!found) return null;
  const { question: q, exercise } = found;
  return {
    testCases: Array.isArray(q.testCases) ? q.testCases : [],
    functionName: (q.solutions && q.solutions.functionName) || null,
    // Execution Setup → Function (LeetCode style: class Solution + hidden driver).
    executionType: q.executionType || null,
    functionContract: (q.functionContract && typeof q.functionContract === 'object') ? q.functionContract : null,
    maxMarks: Number(q.score ?? q.points ?? 10) || 10,
    questionType: q.questionType || null,
    // Exercise-level "how is this evaluated?" setting. The judge only runs
    // for Test Case exercises — Manual must never auto-score, and AI scores
    // are computed client-side and must not be overwritten. See
    // `shouldServerJudge` in controllers/courses/moduleStructure/answer.js.
    evaluationMethod: (exercise && exercise.evaluationMethod) || null,
    // Non-graded exercises (isGraded === false) record no marks.
    isGraded: !(exercise && exercise.isGraded === false),
    // Per-language Piston version picked in Exercise Settings ({ java: '21.0.12' }).
    languageVersions: (exercise && exercise.programmingSettings && exercise.programmingSettings.languageVersions) || null,
    // Languages picked for the exercise (Database exercises: SQL / PostgreSQL / MongoDB).
    languages: [
      ...((exercise && exercise.programmingSettings && exercise.programmingSettings.selectedLanguages) || []),
      ...((exercise && exercise.exerciseInformation && exercise.exerciseInformation.selectedLanguages) || []),
    ],
    raw: q,
  };
}

module.exports = { resolveQuestion, resolveQuestionWithExercise, loadForJudge };
