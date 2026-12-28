// Every module / topic of an institution with only the exercises still going
// through approval in it. The approver's queue is read by the sidebar's count
// every minute, and whole pedagogies are megabytes of questions, so the
// database drops everything else first (as utils/pedagogyCountNodes.js does for
// the course list). If it refuses, the full read gives the same answer.

const isObj = (x) => ({ $eq: [{ $type: x }, "object"] });

const mapValues = (obj, as, value) => ({
  $cond: [
    isObj(obj),
    { $arrayToObject: { $map: { input: { $objectToArray: obj }, as, in: { k: `$$${as}.k`, v: value(`$$${as}.v`) } } } },
    {},
  ],
});

const waitingOnly = (list) => ({
  $cond: [
    { $isArray: list },
    { $filter: { input: list, as: "ex", cond: { $eq: ["$$ex.approvalWorkflow.overallStatus", "in_progress"] } } },
    [],
  ],
});

const sections = (p, as) => ({
  We_Do: mapValues(`${p}.We_Do`, as, waitingOnly),
  You_Do: mapValues(`${p}.You_Do`, as, waitingOnly),
});

const fetchWaitingExerciseNodes = async (Model, institution) => {
  try {
    return await Model.aggregate([
      { $match: { institution } },
      {
        $project: {
          courses: 1,
          pedagogy: sections("$pedagogy", "act"),
          batchPedagogy: mapValues("$batchPedagogy", "batch", (bucket) => sections(bucket, "act")),
        },
      },
    ]);
  } catch (err) {
    console.error("Pending approvals: trimmed read failed, reading full pedagogies:", err.message);
    return Model.find(
      { institution },
      { courses: 1, "pedagogy.We_Do": 1, "pedagogy.You_Do": 1, batchPedagogy: 1 },
    ).lean();
  }
};

module.exports = { fetchWaitingExerciseNodes };
