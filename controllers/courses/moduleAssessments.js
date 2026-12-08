// Module-level Assessments: where the course sidebar shows an "Assessment"
// item (from Course Structure's merged You Do assessment hours — see
// utils/moduleAssessmentGroups.js).

const mongoose = require('mongoose');
const Module1 = require('../../models/Courses/moduleStructure/moduleModal');
const SubModule1 = require('../../models/Courses/moduleStructure/subModuleModal');
const Topic1 = require('../../models/Courses/moduleStructure/topicModal');
const PedagogyView = require('../../models/Courses/moduleStructure/pedagogyViewModal');
const { buildAssessmentGroups } = require('../../utils/moduleAssessmentGroups');

/** A course's modules and topics (a topic under a sub-module counts for that sub-module's module). */
async function loadCourseOutline(courseId) {
  const [modules, subModules, topics] = await Promise.all([
    Module1.find({ courses: courseId }).select('_id title index phase isAssessment').lean(),
    SubModule1.find({ courses: courseId }).select('_id moduleId index').lean(),
    Topic1.find({ courses: courseId }).select('_id title index moduleId subModuleId').lean(),
  ]);
  const subModuleOf = new Map(subModules.map((s) => [String(s._id), s]));
  const outlineTopics = topics
    .map((t) => {
      const sub = t.subModuleId ? subModuleOf.get(String(t.subModuleId)) : null;
      const moduleId = t.moduleId || (sub && sub.moduleId);
      if (!moduleId) return null;
      // Under a sub-module: ordered by the sub-module, then the topic.
      const index = sub ? (sub.index ?? 0) * 10000 + (t.index ?? 0) : (t.index ?? 0);
      return { _id: t._id, title: t.title, moduleId, index };
    })
    .filter(Boolean);
  return { modules, topics: outlineTopics };
}

/** The course's assessment slots, in course order, with their topics' titles. */
async function getCourseAssessmentGroups(courseId) {
  const [{ modules, topics }, views] = await Promise.all([
    loadCourseOutline(courseId),
    PedagogyView.find({ courses: courseId }).select('pedagogies').lean(),
  ]);
  const groups = buildAssessmentGroups(views.flatMap((v) => v.pedagogies || []), modules, topics);
  const titleOf = new Map(topics.map((t) => [String(t._id), t.title]));
  return groups.map((g) => ({
    ...g,
    topics: g.topicIds.map((id) => ({ id, title: titleOf.get(id) || '' })),
  }));
}

// GET /module-assessments/groups/:courseId
async function getAssessmentGroups(req, res) {
  try {
    const { courseId } = req.params;
    if (!mongoose.isValidObjectId(courseId)) {
      return res.status(400).json({ success: false, message: 'Invalid course id' });
    }
    const groups = await getCourseAssessmentGroups(courseId);
    // serverNow: the student page opens Start by the server's clock, not the PC's.
    return res.json({ success: true, groups, serverNow: new Date().toISOString() });
  } catch (error) {
    console.error('getAssessmentGroups failed:', error);
    return res.status(500).json({ success: false, message: 'Could not load the course assessments' });
  }
}

module.exports = { getAssessmentGroups, getCourseAssessmentGroups, loadCourseOutline };
