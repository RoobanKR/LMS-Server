// Where a course's module-level "Assessment" items go.
//
// Course Structure's hours grid (the `pedagogy-view` collection) can give You Do
// "Assessment" hours to several topics at once — a merged cell: one
// `pedagogies[]` entry listing more than one topic (every topic of the module
// when the whole module is merged). Each such cell is one assessment slot. Its
// "Assessment" item sits in the course sidebar right after the last topic it
// covers: after the module's last topic when it spans the whole module, or
// after the second of two merged topics, and so on.
//
// Not slots: a cell on a single topic (that topic's own You Do › Assessment tab
// covers it), and an entry naming only modules — the grid draws no merged cell
// for it on a module that has topics, so the trainer never sees it as merged.
//
// Pure: no database access, so it is shared by the trainer and student
// endpoints and testable on its own.

/** "Assessment", "Assesment", "assessments", "Assesments" — courses spell it every way. */
function isAssessmentActivity(type) {
  const t = String(type || '').toLowerCase().replace(/[^a-z]/g, '');
  return t === 'assessment' || t === 'assesment' || t === 'assessments' || t === 'assesments';
}

const idOf = (v) => String(v && v._id ? v._id : v);

/**
 * @param {Array} pedagogies  pedagogy-view `pedagogies` entries
 * @param {Array} modules     [{ _id, index, phase?, title? }]
 * @param {Array} topics      [{ _id, moduleId, index, title? }]
 * @returns {Array<{ key, moduleId, topicIds, anchorTopicId, hours, wholeModule }>}
 *   in course order (module order, then the anchor topic's place).
 */
function buildAssessmentGroups(pedagogies, modules, topics) {
  const moduleOrder = new Map();
  [...(modules || [])]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .forEach((m, i) => moduleOrder.set(idOf(m), i));

  // Topics in course order: by their module's place, then their own index.
  const topicInfo = new Map();
  const byModule = new Map();
  [...(topics || [])]
    .filter((t) => moduleOrder.has(idOf(t.moduleId)))
    .sort((a, b) =>
      (moduleOrder.get(idOf(a.moduleId)) - moduleOrder.get(idOf(b.moduleId))) ||
      ((a.index ?? 0) - (b.index ?? 0)))
    .forEach((t, rank) => {
      const moduleId = idOf(t.moduleId);
      topicInfo.set(idOf(t), { moduleId, rank });
      if (!byModule.has(moduleId)) byModule.set(moduleId, []);
      byModule.get(moduleId).push(idOf(t));
    });

  const groups = [];
  for (const p of pedagogies || []) {
    const hours = (p.youDo || [])
      .filter((a) => isAssessmentActivity(a.type))
      .reduce((sum, a) => sum + (Number(a.duration) || 0), 0);
    if (!(hours > 0)) continue; // no assessment hours in this cell

    const covered = [...new Set((p.topic || []).map(idOf).filter((id) => topicInfo.has(id)))]
      .sort((a, b) => topicInfo.get(a).rank - topicInfo.get(b).rank);
    if (covered.length < 2) continue; // one topic: its own You Do tab has it
    const anchorTopicId = covered[covered.length - 1];
    // One item per place: two assessment columns ("Assessment" and
    // "Assesments") merged down to the same topic share it.
    const same = groups.find((g) => g.anchorTopicId === anchorTopicId);
    if (same) {
      same.topicIds = [...new Set([...same.topicIds, ...covered])]
        .sort((a, b) => topicInfo.get(a).rank - topicInfo.get(b).rank);
      same.hours += hours;
      continue;
    }
    groups.push({
      key: `asmt-${anchorTopicId}`,
      moduleId: topicInfo.get(anchorTopicId).moduleId,
      topicIds: covered,
      anchorTopicId,
      hours,
      wholeModule: false,
    });
  }

  for (const g of groups) {
    const moduleTopics = byModule.get(g.moduleId) || [];
    g.wholeModule = moduleTopics.length > 0 && moduleTopics.every((id) => g.topicIds.includes(id));
  }
  return groups.sort((a, b) => topicInfo.get(a.anchorTopicId).rank - topicInfo.get(b.anchorTopicId).rank);
}

module.exports = { buildAssessmentGroups, isAssessmentActivity };
