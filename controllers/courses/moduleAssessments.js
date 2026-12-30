// Module-level Assessments: where the course sidebar shows an "Assessment"
// item (from Course Structure's merged You Do assessment hours — see
// utils/moduleAssessmentGroups.js).

const mongoose = require('mongoose');
const Module1 = require('../../models/Courses/moduleStructure/moduleModal');
const SubModule1 = require('../../models/Courses/moduleStructure/subModuleModal');
const Topic1 = require('../../models/Courses/moduleStructure/topicModal');
const SubTopic1 = require('../../models/Courses/moduleStructure/subTopicModal');
const PedagogyView = require('../../models/Courses/moduleStructure/pedagogyViewModal');
const { buildAssessmentGroups } = require('../../utils/moduleAssessmentGroups');

/** A course's modules and topics (a topic under a sub-module counts for that
 *  sub-module's module), and its other nodes ticked "Assessment". */
async function loadCourseOutline(courseId) {
  const [modules, subModules, topics, subTopics] = await Promise.all([
    Module1.find({ courses: courseId }).select('_id title index phase isAssessment').lean(),
    SubModule1.find({ courses: courseId }).select('_id title moduleId index isAssessment').lean(),
    Topic1.find({ courses: courseId }).select('_id title index moduleId subModuleId isAssessment').lean(),
    SubTopic1.find({ courses: courseId }).select('_id title index topicId isAssessment').lean(),
  ]);
  const subModuleOf = new Map(subModules.map((s) => [String(s._id), s]));
  const outlineTopics = topics
    .map((t) => {
      const sub = t.subModuleId ? subModuleOf.get(String(t.subModuleId)) : null;
      const moduleId = t.moduleId || (sub && sub.moduleId);
      if (!moduleId) return null;
      // Under a sub-module: ordered by the sub-module, then the topic.
      const index = sub ? (sub.index ?? 0) * 10000 + (t.index ?? 0) : (t.index ?? 0);
      return { _id: t._id, title: t.title, moduleId, subModuleId: sub ? sub._id : null, index };
    })
    .filter(Boolean);
  // One with children stays a normal folder.
  const parents = new Set([
    ...topics.map((t) => String(t.subModuleId || '')), ...subTopics.map((s) => String(s.topicId || '')),
  ]);
  const ticked = (list, nodeType) => list
    .filter((n) => n.isAssessment === true && !parents.has(String(n._id)))
    .map((n) => ({ _id: n._id, nodeType }));
  const assessmentNodes = [
    ...ticked(subModules, 'submodule'), ...ticked(topics, 'topic'), ...ticked(subTopics, 'subtopic'),
  ];
  return { modules, subModules, topics: outlineTopics, subTopics, assessmentNodes };
}

/** The course's assessment slots, in course order, with their topics' titles. */
async function getCourseAssessmentGroups(courseId) {
  const [{ modules, subModules, topics, subTopics, assessmentNodes }, views] = await Promise.all([
    loadCourseOutline(courseId),
    PedagogyView.find({ courses: courseId }).select('pedagogies').lean(),
  ]);
  const groups = buildAssessmentGroups(
    views.flatMap((v) => v.pedagogies || []), modules, topics, assessmentNodes, { subModules, subTopics },
  );
  const titleOf = new Map([...subModules, ...topics, ...subTopics].map((t) => [String(t._id), t.title]));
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
