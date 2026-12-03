'use strict';
// Database exercises whose questions build on each other — "Q1: create schema
// hr", "Q2: create table hr.regions", ... "Q11: insert the regions": each
// question runs on the database the student's OWN earlier answers leave behind.
//
// Every run still gets a fresh, private sandbox from lms-dbcompiler. The
// student's latest work on the earlier questions is replayed in front of the
// current script and its output hidden, so to the student it is one database
// that remembers. On Run that is the editor's last run of each earlier
// question (context.earlier), else its saved answer; grading uses the saved
// answers only. An earlier answer that fails does not stop the run; it is
// reported in `chain.failed` instead.
//
// Where a chain starts: a question with its own setup script starts fresh
// from that setup and does not continue. A later question's chain starts at
// the nearest earlier question that has a setup script (that setup is the
// base), else at the exercise's first database question on the exercise's
// starting database: empty, or — with "Database starts from" — the database an
// earlier exercise leaves (startOf below).

const mongoose = require('mongoose');
const dbCompiler = require('./dbCompiler');
const { resolveQuestionWithExercise } = require('./questionResolver');
const { cleanStartsFrom } = require('./dbStartsFrom');

// The models a course node is stored in (services/questionResolver.js).
const NODE_MODELS = ['Module1', 'SubModule1', 'Topic1', 'SubTopic1'];

/** Every exercise list in a (lean) node: each section's activities, shared and per batch. */
function exerciseLists(node) {
    const lists = [];
    const fromSections = (sections) => {
        for (const activities of Object.values(sections || {})) {
            if (!activities || typeof activities !== 'object') continue;
            for (const list of Object.values(activities)) if (Array.isArray(list)) lists.push(list);
        }
    };
    fromSections(node && node.pedagogy);
    for (const bucket of Object.values((node && node.batchPedagogy) || {})) fromSections(bucket);
    return lists;
}

/** The exercise (and its question) by id, wherever it sits in the node. */
function findInNode(node, exerciseId, questionId) {
    for (const list of exerciseLists(node)) {
        const exercise = list.find((e) => e && String(e._id) === String(exerciseId));
        if (!exercise) continue;
        const question = (exercise.questions || []).find((q) => q && String(q._id) === String(questionId));
        return question ? { question, exercise } : null;
    }
    return null;
}

/**
 * The question and its exercise. Where the page says it sits first; a page
 * that names the wrong node type or activity (an older page sends "topics"
 * for every node) must not quietly cut the chain, so then the node is looked
 * up under every type and the exercise under every section and activity.
 */
async function findQuestion(c) {
    const exact = await resolveQuestionWithExercise({
        nodeType: c.nodeType, nodeId: c.nodeId, category: c.category, subcategory: c.subcategory,
        exerciseId: c.exerciseId, questionId: c.questionId,
    }).catch(() => null);
    if (exact) return exact;
    for (const name of NODE_MODELS) {
        let node = null;
        try { node = await mongoose.model(name).findById(c.nodeId).lean(); } catch { node = null; }
        const found = node && findInNode(node, c.exerciseId, c.questionId);
        if (found) return found;
    }
    return null;
}

// Between replayed scripts: a stray statement without its ";" must not merge
// into the next one, and an empty statement is skipped by the runner.
const SEP = '\n;\n';

const hasOwnSetup = (q) => !!q && typeof q.setupScript === 'string' && q.setupScript.trim() !== '';

/** A saved answer's script: its files' text, as the grader joins them. */
const scriptOf = (answer) => (Array.isArray(answer && answer.files) ? answer.files : [])
    .map((f) => String((f && f.content) || ''))
    .filter((t) => t.trim())
    .join(SEP);

/** The student's latest saved answer script per question id, in one exercise. */
function answersByQuestion(user, { courseId, category, subcategory, exerciseId }) {
    const out = new Map();
    const course = ((user && user.courses) || [])
        .find((c) => c && c.courseId && String(c.courseId) === String(courseId));
    const byCategory = course && course.answers && course.answers[category];
    if (!byCategory) return out;
    // Same key the submit path files answers under.
    const key = category === 'We_Do' || category === 'You_Do' ? (subcategory || String(exerciseId)) : String(exerciseId);
    const list = typeof byCategory.get === 'function' ? byCategory.get(key) : byCategory[key];
    const entry = (Array.isArray(list) ? list : [])
        .find((e) => e && e.exerciseId && String(e.exerciseId) === String(exerciseId));
    for (const a of (entry && entry.questions) || []) {
        if (a && a.questionId) out.set(String(a.questionId), scriptOf(a));
    }
    return out;
}

/**
 * What to replay before `context.questionId` runs, for this student:
 * { base, steps, missing } — base is the question whose setup the chain
 * starts from; steps the earlier answers in order ({ label: 'Q1', script });
 * missing the earlier questions with no saved answer yet. null when the
 * question does not continue from earlier ones (or can't be found).
 */
async function chainFor(user, context, foundAlready) {
    const c = context || {};
    if (!user || !c.courseId || !c.exerciseId || !c.questionId || !c.nodeId || !c.category) return null;
    const found = foundAlready !== undefined ? foundAlready : await findQuestion(c);
    if (!found) return null;
    const engineOf = (q) => dbCompiler.dbEngineOf(q && q.databaseType);
    const current = engineOf(found.question);
    const all = (found.exercise.questions || []).filter((q) =>
        q && q.isActive !== false && dbCompiler.isDbQuestion(q)
        && (!current || !engineOf(q) || engineOf(q) === current));
    const idx = all.findIndex((q) => String(q._id) === String(c.questionId));
    if (idx <= 0 || hasOwnSetup(all[idx])) return null;

    let start = idx - 1;
    while (start > 0 && !hasOwnSetup(all[start])) start -= 1;
    const answers = answersByQuestion(user, c);
    // The editor's last run of an earlier question (sent on Run, never by the
    // grader) is the student's latest work on it: it wins over the saved answer.
    const ran = c.earlier && typeof c.earlier === 'object' ? c.earlier : {};
    const steps = [];
    const missing = [];
    for (let i = start; i < idx; i += 1) {
        const label = `Q${i + 1}`;
        const id = String(all[i]._id);
        const lastRun = typeof ran[id] === 'string' && ran[id].trim() ? ran[id] : '';
        const script = lastRun || answers.get(id) || '';
        if (script.trim()) steps.push({ label, script });
        else missing.push(label);
    }
    return { base: all[start], steps, missing };
}

// ── "Database starts from": an exercise that continues where another ends ──
// Exercise Settings can name an earlier database exercise of the course
// (exercise.dbStartsFrom, services/dbStartsFrom.js). This exercise's questions
// then start on the database that exercise leaves: ITS start (followed back
// the same way, so exercise 4 → 3 → 2 → 1 chains on its own), then the
// TRAINER's solution of each of its questions in order — a question there with
// its own setup script resets the database, exactly as inside one exercise.
// Every student gets the same starting data, so the auto-check stays fair, and
// a Run is still one setup plus the student's script. Built from the stored
// exercises on demand (cached for a few seconds), so editing exercise 1's
// solutions carries into every exercise after it.

const START_TTL_MS = 30 * 1000;
const startCache = new Map(); // `${exerciseId}|${engine}|${source}` → { at, value }

const solutionOf = (q) => {
    const s = q && q.solutionCode;
    return typeof s === 'string' ? s : (s && typeof s.code === 'string' ? s.code : '');
};
const exerciseName = (e) => (e && e.exerciseInformation && e.exerciseInformation.exerciseName) || 'an earlier exercise';
const engineOfQ = (q) => dbCompiler.dbEngineOf(q && q.databaseType);

/** An exercise's database questions that run on `engine` (any engine when it is null). */
const dbQuestionsOf = (exercise, engine) => ((exercise && exercise.questions) || []).filter((q) =>
    q && q.isActive !== false && dbCompiler.isDbQuestion(q) && (!engine || !engineOfQ(q) || engineOfQ(q) === engine));

/** Every exercise list in a (lean) node with where it sits: { category, subcategory, list }. */
function labelledLists(node) {
    const out = [];
    const fromSections = (sections) => {
        for (const [category, activities] of Object.entries(sections || {})) {
            if (!activities || typeof activities !== 'object') continue;
            for (const [subcategory, list] of Object.entries(activities)) {
                if (Array.isArray(list)) out.push({ category, subcategory, list });
            }
        }
    };
    fromSections(node && node.pedagogy);
    for (const bucket of Object.values((node && node.batchPedagogy) || {})) fromSections(bucket);
    return out;
}

/** A course node by id, under whichever model holds it: { node, model } or null. */
async function nodeById(id) {
    if (!id) return null;
    for (const name of NODE_MODELS) {
        let node = null;
        try { node = await mongoose.model(name).findById(id).lean(); } catch { node = null; }
        if (node) return { node, model: name };
    }
    return null;
}

/** An exercise of the course by its _id — its node (`ref.nodeId`) first, else every node of the course. */
async function findExercise(courseId, ref) {
    const want = String(ref.exerciseId);
    const look = (node) => {
        for (const { list } of labelledLists(node)) {
            const e = list.find((x) => x && String(x._id) === want);
            if (e) return e;
        }
        return null;
    };
    const hit = await nodeById(ref.nodeId);
    const direct = hit && look(hit.node);
    if (direct) return { exercise: direct, node: hit.node, model: hit.model };
    if (!courseId) return null;
    for (const name of NODE_MODELS) {
        let nodes = [];
        try { nodes = await mongoose.model(name).find({ courses: courseId }).lean(); } catch { nodes = []; }
        for (const node of nodes) {
            const e = look(node);
            if (e) return { exercise: e, node, model: name };
        }
    }
    return null;
}

/**
 * The database `exercise` leaves behind, built from its trainer solutions:
 * { script, from: [exercise names, oldest first], missing: ['<name> Q3', …], error }.
 */
async function endOf(courseId, exercise, engine, seen) {
    const qs = dbQuestionsOf(exercise, engine);
    let k = -1;
    qs.forEach((q, i) => { if (hasOwnSetup(q)) k = i; });
    const name = exerciseName(exercise);
    const parts = [];
    let from = [];
    let missing = [];
    let error = null;
    if (k >= 0) parts.push(qs[k].setupScript);
    else {
        const before = await startOf(courseId, exercise, engine, seen);
        if (before.script) parts.push(before.script);
        from = before.from;
        missing = before.missing;
        error = before.error || null;
    }
    for (let i = Math.max(k, 0); i < qs.length; i += 1) {
        const s = solutionOf(qs[i]);
        if (s.trim()) parts.push(s);
        else missing = [...missing, `${name} Q${i + 1}`];
    }
    return { script: parts.join(SEP), from: [...from, name], missing, error };
}

/**
 * The database `exercise`'s questions start on: { script ('' = an empty
 * database), from, missing, error }. `seen` stops choices that loop back.
 */
async function startOf(courseId, exercise, engine, seen = new Set()) {
    const ref = cleanStartsFrom(exercise && exercise.dbStartsFrom);
    if (!ref) return { script: '', from: [], missing: [], error: null };
    const self = String(exercise._id);
    if (seen.has(self)) {
        return { script: '', from: [], missing: [], error: 'The "Database starts from" choices loop back to this exercise.' };
    }
    seen.add(self);
    const found = await findExercise(courseId, ref);
    if (!found) {
        return { script: '', from: [], missing: [], error: `The exercise this one starts from (${ref.exerciseName || ref.exerciseId}) is no longer in the course.` };
    }
    return endOf(courseId, found.exercise, engine, seen);
}

/** startOf, cached for a few seconds (every Run asks); null when the exercise starts empty. */
async function startFor(courseId, exercise, engine) {
    const ref = cleanStartsFrom(exercise && exercise.dbStartsFrom);
    if (!ref) return null;
    const key = `${exercise._id}|${engine || ''}|${ref.exerciseId}`;
    const hit = startCache.get(key);
    if (hit && Date.now() - hit.at < START_TTL_MS) return hit.value;
    const value = await startOf(courseId, exercise, engine);
    startCache.set(key, { at: Date.now(), value });
    if (startCache.size > 500) startCache.delete(startCache.keys().next().value);
    return value;
}

/**
 * For a student's Run or auto-check (`context` as for chainFor): { setup } —
 * the database the question starts on when its exercise starts from another
 * one — else null (the question has its own setup, the exercise starts empty,
 * or it can't be found).
 */
async function startSetupFor(context, foundAlready) {
    const c = context || {};
    const found = foundAlready !== undefined ? foundAlready : await findQuestion(c).catch(() => null);
    if (!found || hasOwnSetup(found.question)) return null;
    const s = await startFor(c.courseId || null, found.exercise, engineOfQ(found.question));
    return s && s.script.trim() ? { setup: s.script } : null;
}

/** The trainer's view of an exercise's start (question form): { startsFrom, script, from, missing, error }. Not cached. */
async function startForExercise({ nodeId, exerciseId, engine }) {
    const hit = await nodeById(nodeId);
    if (!hit) throw Object.assign(new Error('That course node was not found.'), { status: 404 });
    let exercise = null;
    for (const { list } of labelledLists(hit.node)) {
        exercise = list.find((x) => x && String(x._id) === String(exerciseId)) || null;
        if (exercise) break;
    }
    if (!exercise) throw Object.assign(new Error('That exercise was not found.'), { status: 404 });
    const courseId = hit.node.courses ? String(hit.node.courses) : null;
    const s = await startOf(courseId, exercise, dbCompiler.dbEngineOf(engine) || null);
    return { startsFrom: cleanStartsFrom(exercise.dbStartsFrom), ...s };
}

/** The course's database exercises, for the "Database starts from" picker. `nodeId` = any node of the course. */
async function databaseExercises({ nodeId, courseId }) {
    let course = courseId && /^[a-f0-9]{24}$/i.test(String(courseId)) ? String(courseId) : null;
    if (!course) {
        const hit = await nodeById(nodeId);
        course = hit && hit.node.courses ? String(hit.node.courses) : null;
    }
    if (!course) throw Object.assign(new Error('That course was not found.'), { status: 404 });
    const out = [];
    for (const name of NODE_MODELS) {
        let nodes = [];
        try { nodes = await mongoose.model(name).find({ courses: course }).lean(); } catch { nodes = []; }
        for (const node of nodes) {
            for (const { category, subcategory, list } of labelledLists(node)) {
                for (const e of list) {
                    const qs = dbQuestionsOf(e, null);
                    if (!e || !e._id || !qs.length) continue;
                    const info = e.exerciseInformation || {};
                    out.push({
                        exerciseId: String(e._id),
                        code: info.exerciseId || '',
                        name: info.exerciseName || '',
                        nodeId: String(node._id),
                        nodeType: name,
                        nodeTitle: node.title || node.name || '',
                        category,
                        subcategory,
                        engines: [...new Set(qs.map(engineOfQ).filter(Boolean))],
                        questions: qs.length,
                        withSolution: qs.filter((q) => solutionOf(q).trim()).length,
                        startsFrom: cleanStartsFrom(e.dbStartsFrom),
                    });
                }
            }
        }
    }
    const num = (x) => parseInt(String(x.code || '').replace(/\D/g, ''), 10) || 0;
    out.sort((a, b) => num(a) - num(b) || a.name.localeCompare(b.name));
    return { courseId: course, exercises: out };
}

/** The steps' scripts in front of `script`; offset = lines before `script`; ranges = each step's lines. */
function joinSteps(steps, script) {
    let text = '';
    let line = 1;
    const ranges = [];
    for (const s of steps) {
        const part = s.script + SEP;
        const lines = (part.match(/\n/g) || []).length;
        ranges.push({ label: s.label, from: line, to: line + lines - 1 });
        text += part;
        line += lines;
    }
    return { script: text + (script || ''), offset: line - 1, ranges };
}

const lineOf = (r) => Number(r && r.line) || 0;
const rangeAt = (ranges, line) => ranges.find((x) => line >= x.from && line <= x.to);

/**
 * Run the steps (and `script` after them) on the chain's base. MongoDB reads
 * the whole script before running any of it, so a syntax error in an earlier
 * answer stops everything: that answer is left out and the run tried again.
 */
async function runSteps(engine, base, steps, script) {
    let left = steps;
    const dropped = [];
    for (;;) {
        const joined = joinSteps(left, script);
        const run = await dbCompiler.runScript({ engine, script: joined.script, ...base });
        const only = (run.results || []).length === 1 ? run.results[0] : null;
        const bad = only && only.kind === 'error' && !only.statement && rangeAt(joined.ranges, lineOf(only));
        if (!bad) return { run, joined, steps: left, dropped };
        dropped.push({ label: bad.label, error: only.error });
        left = left.filter((s) => s.label !== bad.label);
    }
}

/** A chained run's results: the student's own (renumbered), and the earlier answers' errors. */
function splitResults(results, offset, ranges) {
    const own = [];
    const failed = [];
    for (const r of results || []) {
        const line = lineOf(r);
        if (line > offset) { own.push({ ...r, line: line - offset }); continue; }
        // A run-level message ("Too many statements") belongs to the whole run.
        if (!r.statement) { own.push(r); continue; }
        const range = rangeAt(ranges, line);
        if (r.kind === 'error') failed.push({ label: range ? range.label : 'an earlier question', error: r.error });
    }
    return { own, failed };
}

/**
 * Run `script` for this student, continuing from their earlier answers when
 * the question builds on them; otherwise exactly as before (`plain` holds the
 * caller's setup / sample / database). The response is runScript's, plus
 * `chain` = { replayed, failed, missing } for a chained run.
 */
async function runChained({ user, context, engine, script, plain }) {
    const found = await findQuestion(context || {}).catch(() => null);
    const chain = await chainFor(user, context, found).catch(() => null);
    // The exercise's starting database, where the question has no setup of its own.
    const start = plain && plain.setup ? null : await startSetupFor(context, found).catch(() => null);
    if (!chain || (!chain.steps.length && !chain.missing.length)) {
        return dbCompiler.runScript({ engine, script, ...plain, ...(start || {}) });
    }
    const base = hasOwnSetup(chain.base) ? dbCompiler.setupFor(chain.base) : (start || {});
    const { run, joined, steps, dropped } = await runSteps(engine, base, chain.steps, script);
    const { own, failed } = splitResults(run.results, joined.offset, joined.ranges);
    return {
        ...run,
        results: own,
        chain: { replayed: steps.map((s) => s.label), failed: [...dropped, ...failed], missing: chain.missing },
    };
}

/**
 * Grade `script` against `solution` on this student's own database. The
 * earlier answers' statements that ran cleanly and change the database are
 * replayed in front of BOTH, so the check judges this question alone: an
 * earlier mistake is neither blamed on the solution nor counted again, and an
 * earlier SELECT can't stand in for this question's result. null when the
 * question does not continue (the caller grades as before).
 */
async function gradeChained({ user, context, engine, script, solution }) {
    const found = await findQuestion(context || {}).catch(() => null);
    const chain = await chainFor(user, context, found).catch(() => null);
    if (!chain || !chain.steps.length) return null;
    const base = hasOwnSetup(chain.base)
        ? dbCompiler.setupFor(chain.base)
        : ((await startSetupFor(context, found).catch(() => null)) || {});
    const first = await runSteps(engine, base, chain.steps, '');
    if (first.run.setupError) return null;

    // One entry per statement (a statement can return several results).
    const seen = new Set();
    const keep = [];
    for (const r of first.run.results || []) {
        if (!r.statement || r.kind === 'error') continue;
        if (engine !== 'mongodb' && r.kind === 'rows') continue; // reads change nothing
        const key = `${lineOf(r)}:${r.statement}`;
        if (seen.has(key)) continue;
        seen.add(key);
        keep.push(r.statement);
    }
    const pre = keep.length ? keep.join(SEP) + SEP : '';
    const offset = (pre.match(/\n/g) || []).length;
    const g = await dbCompiler.gradeScript({ engine, script: pre + script, solution: pre + solution, ...base });
    const strip = (run) => run && {
        ...run,
        results: (run.results || [])
            .filter((r) => lineOf(r) > offset || !r.statement)
            .map((r) => (lineOf(r) > offset ? { ...r, line: lineOf(r) - offset } : r)),
    };
    const earlier = splitResults(first.run.results, first.joined.offset, first.joined.ranges).failed;
    return {
        ...g,
        student: strip(g.student),
        expected: strip(g.expected),
        chain: { replayed: first.steps.map((s) => s.label), failed: [...first.dropped, ...earlier], missing: chain.missing },
    };
}

/** Review Submission lines describing a chain (what was replayed, what failed or was missing). */
function chainLines(chain) {
    if (!chain) return [];
    const lines = [];
    if (chain.replayed && chain.replayed.length) {
        lines.push({ kind: 'info', text: `Continued from the student's answers to ${chain.replayed.join(', ')}.` });
    }
    for (const f of chain.failed || []) lines.push({ kind: 'warning', text: `${f.label} (earlier answer) failed when replayed: ${f.error}` });
    if (chain.missing && chain.missing.length) {
        lines.push({ kind: 'warning', text: `No submitted answer yet for ${chain.missing.join(', ')} — this question builds on it.` });
    }
    return lines;
}

module.exports = {
    chainFor, runChained, gradeChained, chainLines, joinSteps, splitResults, findInNode,
    startOf, startSetupFor, startForExercise, databaseExercises,
};
