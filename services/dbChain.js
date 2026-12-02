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
// base), else at the exercise's first database question on an empty database.

const mongoose = require('mongoose');
const dbCompiler = require('./dbCompiler');
const { resolveQuestionWithExercise } = require('./questionResolver');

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
async function chainFor(user, context) {
    const c = context || {};
    if (!user || !c.courseId || !c.exerciseId || !c.questionId || !c.nodeId || !c.category) return null;
    const found = await findQuestion(c);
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
    const chain = await chainFor(user, context).catch(() => null);
    if (!chain || (!chain.steps.length && !chain.missing.length)) {
        return dbCompiler.runScript({ engine, script, ...plain });
    }
    const base = dbCompiler.setupFor(chain.base);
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
    const chain = await chainFor(user, context).catch(() => null);
    if (!chain || !chain.steps.length) return null;
    const base = dbCompiler.setupFor(chain.base);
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

module.exports = { chainFor, runChained, gradeChained, chainLines, joinSteps, splitResults, findInNode };
