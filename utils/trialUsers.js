// Trial (test) enrolments.
//
// An admin can mark a participant of a course as a trial on the enrol page
// (`isTrial` on the batch user entry, see courseStructureModal). A trial
// learner takes every activity like anyone else — I Do, We Do, You Do,
// assessments — but is left out of every report, export, print and
// attendance list, and out of the counts and averages built from them.
//
// The flag belongs to the person's enrolment in ONE course: the same person can
// be a trial in one course and a real learner in another. It is set on every
// batch entry the person has in that course, and read as "trial in this
// course" when ANY of their entries there carries it, so moving a trial
// learner between batches cannot quietly turn them into a real one.

const idOf = (u) => String((u && (u._id || u.id)) || u || '');

/** Ids (strings) of the trial participants in a course document (lean or
 *  hydrated, roster populated or not). */
function trialIdsOf(course) {
  const ids = new Set();
  for (const batch of (course && course.batchAndParticipants) || []) {
    for (const entry of (batch && batch.users) || []) {
      if (entry && entry.isTrial === true) {
        const id = idOf(entry.user);
        if (id) ids.add(id);
      }
    }
  }
  return ids;
}

/** Same, read from the database: one small projected query. Accepts a single
 *  course id or several. Never throws — on a failure nobody is treated as a
 *  trial, which only means a report shows what it showed before. */
async function trialIdsForCourse(courseIds) {
  const list = (Array.isArray(courseIds) ? courseIds : [courseIds]).map(String).filter(Boolean);
  if (!list.length) return new Set();
  try {
    // Required lazily so this file can be loaded where the models are not.
    const CourseStructure = require('../models/Courses/courseStructureModal');
    const docs = await CourseStructure.find(
      { _id: { $in: list }, 'batchAndParticipants.users.isTrial': true },
      { 'batchAndParticipants.users.user': 1, 'batchAndParticipants.users.isTrial': 1 }
    ).lean();
    const ids = new Set();
    for (const doc of docs) for (const id of trialIdsOf(doc)) ids.add(id);
    return ids;
  } catch (e) {
    console.error('[trialUsers] lookup failed:', e && e.message ? e.message : e);
    return new Set();
  }
}

/** courseId → Set of that course's trial participant ids, for code that
 *  reports on several courses at once (a person can be a trial in one course
 *  and a real learner in another). Courses with none are absent. */
async function trialIdsByCourse(courseIds) {
  const list = [...new Set((Array.isArray(courseIds) ? courseIds : [courseIds]).map(String).filter(Boolean))];
  const out = new Map();
  if (!list.length) return out;
  try {
    const CourseStructure = require('../models/Courses/courseStructureModal');
    const docs = await CourseStructure.find(
      { _id: { $in: list }, 'batchAndParticipants.users.isTrial': true },
      { 'batchAndParticipants.users.user': 1, 'batchAndParticipants.users.isTrial': 1 }
    ).lean();
    for (const doc of docs) {
      const ids = trialIdsOf(doc);
      if (ids.size) out.set(String(doc._id), ids);
    }
  } catch (e) {
    console.error('[trialUsers] lookup failed:', e && e.message ? e.message : e);
  }
  return out;
}

/** A copy of a (lean) `course` whose batches no longer list its trial
 *  participants — every entry of theirs, in every batch — for report code that
 *  walks `batchAndParticipants[].users` itself. The same object when there are
 *  none. */
function withoutTrialParticipants(course) {
  if (!course || !Array.isArray(course.batchAndParticipants)) return course;
  const ids = trialIdsOf(course);
  if (!ids.size) return course;
  return {
    ...course,
    batchAndParticipants: course.batchAndParticipants.map((b) => (b ? {
      ...b,
      users: (b.users || []).filter((u) => !ids.has(idOf(u && u.user))),
    } : b)),
  };
}

/** Drops the items whose person is in `trialIds`. `getId` reads that person's
 *  id off an item; by default the item itself, `.user`, `.userId`,
 *  `.studentId` or `._id` is tried. */
function dropTrial(items, trialIds, getId) {
  if (!Array.isArray(items) || !trialIds || trialIds.size === 0) return items;
  const read = getId || ((x) => idOf(x && (x.user || x.userId || x.studentId || x._id || x.id)) || idOf(x));
  return items.filter((x) => !trialIds.has(read(x)));
}

module.exports = { trialIdsOf, trialIdsForCourse, trialIdsByCourse, withoutTrialParticipants, dropTrial, idOf };
