// The course list (GET /courses-structure/getAll, Course Setup's "is this
// course set up?" lookup included) counts each course's exercises from every
// node's pedagogy: `countExercisesInPedagogy` (exerciseCount) and
// `addReportExercises` (reportExerciseCount), both in
// controllers/courses/courseStructure.js.
//
// Those counts read very little of an exercise: its `_id`, its
// `exerciseInformation.exerciseName`, and whether `questions` is a non-empty
// array. Batch scoping (utils/batchResources.scopeNodePedagogy) only looks at
// which subcategory keys a batch bucket has. Fetching whole pedagogies moved
// every question, test case and solution instead — 3 MB for two courses,
// about 33 s from the shared Atlas cluster at its current throughput — and the
// Course Setup page asks for this list on every visit.
//
// So the database trims each exercise first and sends back only those fields
// (plus at most one `true` per questions array), keeping every key, list and
// value type the counters walk. Any failure of the trimming pipeline (an
// operator the cluster refuses, an odd key) falls back to the full read, so
// the counts never depend on it working.

const isObj = (x) => ({ $eq: [{ $type: x }, "object"] });

// exerciseInformation → { exerciseName } (non-objects kept as they were)
const slimInfo = (i) => ({ $cond: [isObj(i), { exerciseName: `${i}.exerciseName` }, i] });

// questions → [true] when it has any, [] when empty, anything else unchanged
const slimQuestions = (q) => ({
  $cond: [{ $isArray: q }, { $map: { input: { $slice: [q, 1] }, as: "qq", in: true } }, q],
});

const slimExercise = (e) => ({
  $cond: [
    isObj(e),
    { _id: `${e}._id`, exerciseInformation: slimInfo(`${e}.exerciseInformation`), questions: slimQuestions(`${e}.questions`) },
    e,
  ],
});

// A subcategory's value: a list of exercises, an object holding `exercises`,
// or a single exercise object.
const slimValue = (v) => ({
  $switch: {
    branches: [
      { case: { $isArray: v }, then: { $map: { input: v, as: "ex", in: slimExercise("$$ex") } } },
      {
        case: isObj(v),
        then: {
          _id: `${v}._id`,
          exerciseInformation: slimInfo(`${v}.exerciseInformation`),
          questions: slimQuestions(`${v}.questions`),
          exercises: {
            $cond: [
              { $isArray: `${v}.exercises` },
              { $map: { input: `${v}.exercises`, as: "inner", in: slimExercise("$$inner") } },
              `${v}.exercises`,
            ],
          },
        },
      },
    ],
    default: v,
  },
});

// A section tab (I_Do / We_Do / You_Do): { subcategory: value }
const slimTab = (t) => ({
  $cond: [
    isObj(t),
    { $arrayToObject: { $map: { input: { $objectToArray: t }, as: "kv", in: { k: "$$kv.k", v: slimValue("$$kv.v") } } } },
    t,
  ],
});

const slimSections = (p) => ({
  $cond: [
    isObj(p),
    { I_Do: slimTab(`${p}.I_Do`), We_Do: slimTab(`${p}.We_Do`), You_Do: slimTab(`${p}.You_Do`) },
    p,
  ],
});

// batchPedagogy: { <batch / section key>: { I_Do, We_Do, You_Do } }
const slimBatchPedagogy = (bp) => ({
  $cond: [
    isObj(bp),
    { $arrayToObject: { $map: { input: { $objectToArray: bp }, as: "bk", in: { k: "$$bk.k", v: slimSections("$$bk.v") } } } },
    bp,
  ],
});

const countPipeline = (courseIds) => [
  { $match: { courses: { $in: courseIds } } },
  { $project: { courses: 1, pedagogy: slimSections("$pedagogy"), batchPedagogy: slimBatchPedagogy("$batchPedagogy") } },
];

/**
 * Every module / sub-module / topic / sub-topic of the given courses, with
 * `courses`, `pedagogy` and `batchPedagogy` trimmed to what the exercise
 * counts read. Same documents, same keys, far fewer bytes.
 */
const fetchCountNodes = async ({ Module1, SubModule1, Topic1, SubTopic1 }, courseIds) => {
  const models = [Module1, SubModule1, Topic1, SubTopic1];
  try {
    const sets = await Promise.all(models.map((M) => M.aggregate(countPipeline(courseIds))));
    return sets.flat();
  } catch (err) {
    console.error("Course list: trimmed exercise count read failed, reading full pedagogies:", err.message);
    const sets = await Promise.all(
      models.map((M) => M.find({ courses: { $in: courseIds } }).select("courses pedagogy batchPedagogy").lean())
    );
    return sets.flat();
  }
};

module.exports = { fetchCountNodes, countPipeline };
