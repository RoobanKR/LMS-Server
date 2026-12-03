'use strict';
// A database exercise's "Database starts from" choice (Exercise Settings): the
// earlier exercise of the same course whose end state its questions start on
// (services/dbChain.js startOf). Stored on the exercise as
//   dbStartsFrom = { exerciseId, nodeId, nodeType, exerciseName }   or null.
// exerciseId is that exercise's _id; nodeId / nodeType where it sits (a hint
// that saves a course-wide search); exerciseName only for display.

const OID = /^[a-f0-9]{24}$/i;
const idOf = (v) => (v != null && OID.test(String(v)) ? String(v) : null);

/** The stored shape of a choice from a request (object or JSON string); null = "empty database". */
function cleanStartsFrom(v) {
    let x = v;
    if (typeof x === 'string') {
        try { x = JSON.parse(x); } catch { return null; }
    }
    if (!x || typeof x !== 'object') return null;
    const exerciseId = idOf(x.exerciseId);
    if (!exerciseId) return null;
    return {
        exerciseId,
        nodeId: idOf(x.nodeId),
        nodeType: typeof x.nodeType === 'string' ? x.nodeType.slice(0, 20) : null,
        exerciseName: typeof x.exerciseName === 'string' ? x.exerciseName.slice(0, 200) : '',
    };
}

module.exports = { cleanStartsFrom };
