// Where a course's module-level "Assessment" items go.
//
// Course Structure's hours grid (the `pedagogy-view` collection) can give You Do
// "Assessment" hours to several rows at once: a merged cell, one `pedagogies[]`
// entry naming every sub-module, topic and sub-topic it spans. Each such cell is
// one assessment slot, and its "Assessment" item sits at the bottom of what was
// merged:
//   - every topic of a sub-module (or sub-topic of a topic): last inside it;
//   - some of them: right after the last one merged;
//   - several whole sub-modules (or topics): right after the last of them;
//   - the whole module: last in the module.
//
// Not slots: a cell on a single row (that row's own You Do › Assessment tab
// covers it), and an entry naming only modules (the grid draws no merged cell
// for it on a module that has rows, so the trainer never sees it as merged).
//
// An assessment module (Course Structure's "Assessment" box, `isAssessment`) is
// one slot of its own, whatever its hours: key "asmt-<module id>", no topics,
// `assessmentModule: true`. The sidebar shows the module itself as that item
// (no dropdown); merged cells inside such a module make no other slots.
//
// A sub-module, topic or sub-topic with that box ticked works the same way: key
// "asmt-own-<node id>" ("asmt-<topic id>" is a merged cell's), `nodeType` its
// level, and `moduleId` the node itself: always where the slot's assessments
// are stored. One that has children stays a normal folder.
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
 * @param {Array} modules     [{ _id, index, phase?, title?, isAssessment? }]
 * @param {Array} topics      [{ _id, moduleId, index, title? }]
 * @param {Array} nodes       [{ _id, nodeType: 'submodule'|'topic'|'subtopic' }] ticked
 *   "Assessment", without children, in course order
 * @param {Object} below  the other levels: { subModules: [{ _id, moduleId, index }],
 *   subTopics: [{ _id, topicId, index }] }; a topic under a sub-module has `subModuleId`
 * @returns {Array<{ key, moduleId, topicIds, anchorId, anchorTopicId, hours, wholeModule, assessmentModule?, nodeType? }>}
 *   `anchorId`: the node the item sits right after. `topicIds`: what it covers
 *   (topics; a sub-topic when only part of its topic is merged; a sub-module
 *   without topics). In course order (module order, then the last covered row's place; an
 *   assessment module's slot by its module's place), then the `nodes` slots.
 */
function buildAssessmentGroups(pedagogies, modules, topics, nodes = [], below = {}) {
  const byIndex = (a, b) => (a.index ?? 0) - (b.index ?? 0);
  const moduleOrder = new Map();
  [...(modules || [])].sort(byIndex).forEach((m, i) => moduleOrder.set(idOf(m), i));

  // The course as a tree, each node with its place (`rank`) in course order.
  const tree = new Map();
  const add = (raw, type, parentId) => {
    const parent = parentId ? tree.get(parentId) : null;
    if (parentId && !parent) return;
    const node = { id: idOf(raw), type, parent, children: [], index: raw.index ?? 0 };
    tree.set(node.id, node);
    if (parent) parent.children.push(node);
  };
  for (const id of moduleOrder.keys()) add({ _id: id }, 'module', null);
  const subModules = below.subModules || [];
  // Same scale as the topics' index (a topic under a sub-module: see loadCourseOutline).
  for (const s of subModules) add({ _id: s._id, index: (s.index ?? 0) * 10000 }, 'submodule', idOf(s.moduleId));
  for (const t of topics || []) {
    const sub = t.subModuleId ? idOf(t.subModuleId) : '';
    add(t, 'topic', sub && tree.has(sub) ? sub : idOf(t.moduleId));
  }
  for (const s of below.subTopics || []) add(s, 'subtopic', idOf(s.topicId));
  let rank = 0;
  const visit = (node, moduleId) => {
    node.moduleId = moduleId;
    node.rank = rank++;
    node.children.sort(byIndex).forEach((c) => visit(c, moduleId));
    // The rows the grid draws for this node.
    node.leaves = node.children.length ? node.children.flatMap((c) => c.leaves) : [node];
  };
  for (const id of moduleOrder.keys()) visit(tree.get(id), id);

  const isUnder = (node, ancestor) => {
    for (let n = node.parent; n; n = n.parent) if (n === ancestor) return true;
    return false;
  };
  const inOrder = (rows) => [...new Set(rows)].sort((a, b) => a.rank - b.rank);

  /** The rows a merged entry covers, in course order. */
  const rowsOf = (p) => {
    const ids = (list) => [...new Set((list || []).map(idOf))];
    const lists = [p.module, p.subModule, p.topic, p.subTopic].map(ids);
    if (!lists.some((l) => l.length > 1)) return []; // one row's hours, not a merge
    const named = lists.slice(1).flat().map((id) => tree.get(id)).filter(Boolean);
    // A named parent only leads to its named rows; with none of them named
    // (they were added after the merge) it stands for all of them.
    return inOrder(named
      .filter((n) => !n.children.length || !named.some((x) => isUnder(x, n)))
      .flatMap((n) => n.leaves));
  };
  /** The node the item sits after: the last row, or its whole parent when the merge goes beyond it. */
  const anchorOf = (rows) => {
    let node = rows[rows.length - 1];
    while (node.parent && node.parent.type !== 'module'
      && node.parent.leaves.every((l) => rows.includes(l))
      && rows.some((r) => !isUnder(r, node.parent))) node = node.parent;
    return node;
  };
  const topicOf = (row) => (row.type === 'subtopic' ? row.parent : row);

  const merged = [];
  for (const p of pedagogies || []) {
    const hours = (p.youDo || [])
      .filter((a) => isAssessmentActivity(a.type))
      .reduce((sum, a) => sum + (Number(a.duration) || 0), 0);
    if (!(hours > 0)) continue; // no assessment hours in this cell

    const rows = rowsOf(p);
    if (rows.length < 2) continue; // one row: its own You Do tab has it
    const anchor = anchorOf(rows);
    // One item per place: two assessment columns ("Assessment" and
    // "Assesments") merged down to the same place share it.
    const same = merged.find((g) => g.anchor === anchor);
    if (same) {
      same.rows = inOrder([...same.rows, ...rows]);
      same.hours += hours;
    } else merged.push({ anchor, rows, hours });
  }

  const groups = merged.map(({ anchor, rows, hours }) => {
    const last = rows[rows.length - 1];
    const covered = inOrder(rows.map((r) => {
      const t = topicOf(r);
      return t.leaves.every((l) => rows.includes(l)) ? t : r;
    }));
    return {
      group: {
        key: `asmt-${anchor.id}`,
        moduleId: anchor.moduleId,
        topicIds: covered.map((n) => n.id),
        anchorId: anchor.id,
        // For pages loaded before `anchorId` existed: the last topic covered.
        anchorTopicId: topicOf(last).type === 'topic' ? topicOf(last).id : '',
        hours,
        wholeModule: tree.get(anchor.moduleId).leaves.every((l) => rows.includes(l)),
      },
      rank: last.rank,
      size: rows.length,
    };
  })
    // Same last row: the item inside comes before the one after its parent.
    .sort((a, b) => (a.rank - b.rank) || (a.size - b.size))
    .map((g) => g.group);

  // Assessment modules: one slot each (their hours: the You Do assessment
  // hours of the grid rows naming the module), and no merged-cell slots.
  const assessmentModules = (modules || []).filter((m) => m && m.isAssessment === true && moduleOrder.has(idOf(m)));
  const asmtModuleIds = new Set(assessmentModules.map(idOf));
  const all = groups.filter((g) => !asmtModuleIds.has(g.moduleId));
  for (const m of assessmentModules) {
    const moduleId = idOf(m);
    const hours = (pedagogies || [])
      .filter((p) => (p.module || []).some((x) => idOf(x) === moduleId))
      .reduce((sum, p) => sum + (p.youDo || [])
        .filter((a) => isAssessmentActivity(a.type))
        .reduce((s, a) => s + (Number(a.duration) || 0), 0), 0);
    all.push({
      key: `asmt-${moduleId}`, moduleId, topicIds: [], anchorId: '', anchorTopicId: '',
      hours, wholeModule: true, assessmentModule: true,
    });
  }
  // Course order: by module, `groups` being in order already (an assessment
  // module's slot is that module's only one).
  all.sort((a, b) => moduleOrder.get(a.moduleId) - moduleOrder.get(b.moduleId));

  // Ticked sub-modules, topics and sub-topics: one slot each. Their hours: the
  // cells on that node alone (a cell merged with others is not only its own).
  const FIELD = { submodule: 'subModule', topic: 'topic', subtopic: 'subTopic' };
  const own = nodes.map((n) => {
    const id = idOf(n);
    const hours = (pedagogies || [])
      .filter((p) => {
        const ids = (p[FIELD[n.nodeType]] || []).map(idOf);
        return ids.length === 1 && ids[0] === id;
      })
      .reduce((sum, p) => sum + (p.youDo || [])
        .filter((a) => isAssessmentActivity(a.type))
        .reduce((s, a) => s + (Number(a.duration) || 0), 0), 0);
    return {
      key: `asmt-own-${id}`, moduleId: id, topicIds: [], anchorId: '', anchorTopicId: '',
      hours, wholeModule: true, nodeType: n.nodeType,
    };
  });
  return [...all, ...own];
}

module.exports = { buildAssessmentGroups, isAssessmentActivity };
