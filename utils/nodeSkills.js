// ─── A test's languages follow its node's skills ───────────────────────────
// Course Structure gives every module / sub-module / topic / sub-topic a skill
// set (testConfiguration: coreProgram, frontend, database). A node with no
// skills of its own takes its nearest parent's (topic → sub-module → module) —
// the rule the trainer's Resources page and the Create Assessment form use.
// The form copies the node's skills onto the test once, when the test is made
// (exerciseInformation.selectedLanguages, and programmingSettings for tests
// loaded straight into the DB), so a module later switched from Python to Java
// kept opening its tests in Python.
//
// The fix applies the node's CURRENT skills whenever tests are read, without
// touching what is stored. Per kind of skill: a test's Python/Java languages
// are replaced by the node's core-programming skills, its HTML/CSS ones by
// the node's frontend skills, its databases by the node's database skills — a
// kind the node lists nothing for is left as the test has it, and a test with
// no languages at all (MCQ only) gets none. Values the skill lists don't know
// are kept as they are.

const mongoose = require('mongoose');

const KINDS = ['coreProgram', 'frontend', 'database'];

// The Course Structure skill options (TestConfigurationSection.tsx), plus the
// spellings tests were saved with over time.
const KIND_OF = {
  c: 'coreProgram', cpp: 'coreProgram', 'c++': 'coreProgram', java: 'coreProgram', python: 'coreProgram', py: 'coreProgram',
  html: 'frontend', css: 'frontend', js: 'frontend', javascript: 'frontend', bootstrap: 'frontend', react: 'frontend', next: 'frontend', 'next.js': 'frontend', nextjs: 'frontend',
  mongodb: 'database', mysql: 'database', postgresql: 'database', postgres: 'database', sql: 'database',
};
const kindOf = (lang) => KIND_OF[String(lang || '').trim().toLowerCase()] || null;

const listOf = (tc, kind) => (tc && Array.isArray(tc[kind]) ? tc[kind].filter(Boolean).map(String) : []);
const hasSkills = (tc) => !!tc && KINDS.some((k) => listOf(tc, k).length > 0);

// The languages a stored list should have under the node's skills `tc`.
function followSkills(stored, tc) {
  if (!Array.isArray(stored) || stored.length === 0 || !hasSkills(tc)) return stored;
  const out = [];
  const done = new Set();
  for (const lang of stored) {
    const kind = kindOf(lang);
    const fresh = kind ? listOf(tc, kind) : [];
    if (!kind || fresh.length === 0) {
      if (!out.includes(lang)) out.push(lang);
      continue;
    }
    if (done.has(kind)) continue;
    done.add(kind);
    for (const f of fresh) if (!out.includes(f)) out.push(f);
  }
  return out;
}

// One exercise (a plain object — lean read or toObject copy), in place.
function applySkillsToExercise(ex, tc) {
  if (!ex || typeof ex !== 'object' || !hasSkills(tc)) return ex;
  const info = ex.exerciseInformation;
  if (info && Array.isArray(info.selectedLanguages) && info.selectedLanguages.length) {
    info.selectedLanguages = followSkills(info.selectedLanguages, tc);
  }
  const prog = ex.programmingSettings;
  if (prog && Array.isArray(prog.selectedLanguages) && prog.selectedLanguages.length) {
    prog.selectedLanguages = followSkills(prog.selectedLanguages, tc);
  }
  return ex;
}

const entriesOf = (section) => {
  if (!section || typeof section !== 'object') return [];
  return section instanceof Map ? Array.from(section.values()) : Object.values(section);
};

// Every exercise of a pedagogy container (We Do + You Do; I Do holds files).
function applySkillsToPedagogy(pedagogy, tc) {
  if (!pedagogy || !hasSkills(tc)) return;
  for (const tab of ['We_Do', 'You_Do']) {
    for (const list of entriesOf(pedagogy[tab])) {
      if (Array.isArray(list)) list.forEach((ex) => applySkillsToExercise(ex, tc));
      else if (list && typeof list === 'object' && list._id) applySkillsToExercise(list, tc);
    }
  }
}

// A node's pedagogy and every batch's copy of it.
function applySkillsToNodePedagogy(node, tc) {
  if (!node || !hasSkills(tc)) return;
  applySkillsToPedagogy(node.pedagogy, tc);
  const bp = node.batchPedagogy;
  if (bp && typeof bp === 'object') entriesOf(bp).forEach((p) => applySkillsToPedagogy(p, tc));
}

// A nested course tree (modules → subModules → topics → subTopics, as
// getAllCoursesData builds it), in place. Each node uses its own skills, else
// the nearest parent's.
function applySkillsToTree(modules) {
  const walk = (node, inherited) => {
    if (!node || typeof node !== 'object') return;
    const tc = hasSkills(node.testConfiguration) ? node.testConfiguration : inherited;
    applySkillsToNodePedagogy(node, tc);
    for (const key of ['subModules', 'topics', 'subTopics']) {
      if (Array.isArray(node[key])) node[key].forEach((child) => walk(child, tc));
    }
  };
  (Array.isArray(modules) ? modules : []).forEach((m) => walk(m, null));
}

// The skills that apply to one node, looked up from the database: its own,
// else its nearest parent's. `type` is module / submodule / topic / subtopic
// (plural forms accepted). null when no node in the chain has skills.
const MODEL_OF = { module: 'Module1', submodule: 'SubModule1', topic: 'Topic1', subtopic: 'SubTopic1' };
async function skillsForNode(type, id) {
  try {
    let kind = String(type || '').toLowerCase().replace(/s$/, '');
    let nodeId = id;
    for (let hop = 0; hop < 4 && kind && nodeId; hop++) {
      const name = MODEL_OF[kind];
      if (!name) return null;
      const node = await mongoose.model(name).findById(nodeId)
        .select('testConfiguration moduleId subModuleId topicId').lean();
      if (!node) return null;
      if (hasSkills(node.testConfiguration)) return node.testConfiguration;
      if (kind === 'subtopic') { kind = 'topic'; nodeId = node.topicId; }
      else if (kind === 'topic') {
        if (node.subModuleId) { kind = 'submodule'; nodeId = node.subModuleId; }
        else { kind = 'module'; nodeId = node.moduleId; }
      } else if (kind === 'submodule') { kind = 'module'; nodeId = node.moduleId; }
      else return null;
    }
    return null;
  } catch (e) {
    console.warn('[nodeSkills] lookup failed:', e && e.message);
    return null;
  }
}

module.exports = {
  followSkills,
  applySkillsToExercise,
  applySkillsToPedagogy,
  applySkillsToNodePedagogy,
  applySkillsToTree,
  skillsForNode,
  hasSkills,
};
