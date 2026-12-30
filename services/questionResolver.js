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
const { locateExerciseContainer, mergeSectionAcrossBatches } = require('../utils/pedagogyScope');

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
async function resolveQuestionWithExercise(args) {
  return (await resolveAtNode(args)) || (await resolveAnywhere(args));
}

// The page names where the exercise is; a name that is missing or wrong must
// not leave the judge without the question (the browser's own score was kept
// then). The MCQ pages send the question's kind as nodeType ("mcq"), so for
// them this is the normal way. The node by its id in any collection, then any
// node that holds the exercise. That last one reads every node, so where an
// exercise was found is remembered.
const NODE_MODELS = ['Module1', 'SubModule1', 'Topic1', 'SubTopic1'];
const CATEGORIES = ['We_Do', 'You_Do', 'I_Do'];
const foundAt = new Map(); // exerciseId -> { model, id, at }; model null = nowhere
const FOUND_MS = 10 * 60 * 1000, NOWHERE_MS = 60 * 1000;

function questionIn(doc, { category, exerciseId, questionId }) {
  let anywhere = null;
  for (const cat of [category, ...CATEGORIES.filter((c) => c !== category)]) {
    if (!cat) continue;
    for (const [, list] of mergeSectionAcrossBatches(doc, cat)) {
      for (const exercise of Array.isArray(list) ? list : []) {
        if (!exercise || String(exercise._id) !== String(exerciseId)) continue;
        anywhere = exercise;
        const question = (exercise.questions || []).find((q) => q && String(q._id) === String(questionId));
        if (question) return { question, exercise };
      }
    }
  }
  return anywhere ? { question: null, exercise: anywhere } : null;
}

async function resolveAnywhere(args) {
  const { nodeId, exerciseId, questionId } = args;
  if (!exerciseId || !questionId) return null;
  const answer = (hit) => (hit && hit.question ? hit : null);
  const read = (name, id) => mongoose.model(name).findById(id).select('pedagogy batchPedagogy').lean();
  const key = String(exerciseId);
  const known = foundAt.get(key);
  if (known && Date.now() - known.at < (known.model ? FOUND_MS : NOWHERE_MS)) {
    if (!known.model) return null;
    const hit = questionIn(await read(known.model, known.id), args);
    if (hit) return answer(hit);
  }
  if (foundAt.size > 5000) foundAt.clear();
  if (nodeId && mongoose.isValidObjectId(String(nodeId))) {
    const docs = await Promise.all(NODE_MODELS.map((name) => read(name, nodeId)));
    for (let i = 0; i < docs.length; i += 1) {
      const hit = docs[i] && questionIn(docs[i], args);
      if (hit) { foundAt.set(key, { model: NODE_MODELS[i], id: docs[i]._id, at: Date.now() }); return answer(hit); }
    }
  }
  for (const name of NODE_MODELS) {
    const cursor = mongoose.model(name)
      .find({ $or: [{ pedagogy: { $exists: true, $ne: null } }, { batchPedagogy: { $exists: true, $ne: null } }] })
      .select('pedagogy batchPedagogy').lean().cursor();
    for await (const doc of cursor) {
      const hit = questionIn(doc, args);
      if (hit) { foundAt.set(key, { model: name, id: doc._id, at: Date.now() }); return answer(hit); }
    }
  }
  foundAt.set(key, { model: null, at: Date.now() });
  return null;
}

async function resolveAtNode({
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
