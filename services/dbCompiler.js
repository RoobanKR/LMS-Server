'use strict';
// Client for lms-dbcompiler, the service that runs students' SQL / MongoDB on
// real MySQL, PostgreSQL and MongoDB servers (/var/www/lms-dbcompiler on the
// VPS, see its README). Every run gets a fresh database: the question's setup
// script (none: an empty database) and then the student's script. The sample
// company database is only a starting point trainers can load into a setup.
//
// .env: DB_COMPILER_URL (default http://127.0.0.1:5700) and
//       DB_COMPILER_TOKEN (the runner's AUTH_TOKEN).

const BASE = (process.env.DB_COMPILER_URL || 'http://127.0.0.1:5700').replace(/\/+$/, '');
const TOKEN = process.env.DB_COMPILER_TOKEN || '';

const ENGINE_NAMES = {
    sql: 'mysql', mysql: 'mysql', mariadb: 'mysql',
    postgresql: 'postgresql', postgres: 'postgresql', pg: 'postgresql', psql: 'postgresql',
    mongodb: 'mongodb', mongo: 'mongodb', mongosh: 'mongodb',
};

/** The first recognisable engine among the candidates (strings or arrays). */
function dbEngineOf(...candidates) {
    for (const c of candidates.flat(2)) {
        const e = ENGINE_NAMES[String(c || '').trim().toLowerCase()];
        if (e) return e;
    }
    return null;
}

const isDbQuestion = (q) => !!q && (q.questionType === 'database' || q.isDatabase === true || q.moduleType === 'Database');

/** What runs before the student's script: the question's own setup, else nothing (an empty database). */
function setupFor(q) {
    const own = q && typeof q.setupScript === 'string' && q.setupScript.trim() ? q.setupScript : '';
    return own ? { setup: own } : {};
}

async function call(path, body, timeoutMs = 90000) {
    if (!TOKEN) {
        throw Object.assign(new Error('The database runner is not configured on this server (DB_COMPILER_TOKEN).'), { status: 503 });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const r = await fetch(BASE + path, {
            method: body ? 'POST' : 'GET',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
            body: body ? JSON.stringify(body) : undefined,
            signal: ctrl.signal,
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || data.ok === false) {
            throw Object.assign(new Error(data.error || `Database runner error (HTTP ${r.status}).`), { status: r.status >= 500 ? r.status : 502 });
        }
        return data;
    } catch (e) {
        if (e.name === 'AbortError') throw Object.assign(new Error('The database runner did not answer in time.'), { status: 504 });
        if (!e.status) {
            e.status = 502;
            e.message = `The database runner is not reachable (${e.message}).`;
        }
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

const runScript = ({ engine, script, setup, sample, database }) =>
    call('/run', { engine, script, setup, sample, database });
const gradeScript = ({ engine, script, solution, setup, sample, database }) =>
    call('/grade', { engine, script, solution, setup, sample, database }, 120000);
const sampleSetup = (engine) => call(`/sample?engine=${encodeURIComponent(engine)}`);

// ── Review Submission console lines ─────────────────────────────────────────
function asciiTable(columns, rows) {
    const cut = (v) => {
        const s = v === null || v === undefined ? 'NULL' : String(v);
        return s.length > 40 ? `${s.slice(0, 39)}…` : s;
    };
    const body = rows.map((r) => r.map(cut));
    const widths = columns.map((c, k) => Math.max(String(c).length, ...body.map((r) => (r[k] || '').length)));
    const sep = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
    const line = (cells) => `| ${cells.map((c, k) => String(c).padEnd(widths[k])).join(' | ')} |`;
    return [sep, line(columns), sep, ...body.map(line), sep].join('\n');
}

/** The last result of a run as short text (for test-case style breakdowns). */
function lastResultText(run) {
    if (!run) return '';
    if (run.setupError) return run.setupError;
    const list = run.results || [];
    const last = [...list].reverse().find((r) => r.kind === 'rows' || r.kind === 'value') || list[list.length - 1];
    if (!last) return '(no result)';
    if (last.kind === 'rows') return `${asciiTable(last.columns || [], (last.rows || []).slice(0, 10))}\n${last.message}`;
    if (last.kind === 'value') return String(last.display || '').slice(0, 2000);
    if (last.kind === 'error') return last.error;
    return last.message || (last.output || []).join('\n') || '';
}

/** A run's results as runOutput ({ lines }), the shape submissions already store. */
function toRunOutput(run, extraLines = []) {
    const lines = [];
    if (run && run.setupError) lines.push({ kind: 'error', text: run.setupError });
    for (const r of (run && run.results) || []) {
        if (r.statement) lines.push({ kind: 'stdin', text: r.statement.length > 400 ? `${r.statement.slice(0, 400)}…` : r.statement });
        if (r.kind === 'error') lines.push({ kind: 'error', text: r.error });
        else if (r.kind === 'rows') {
            lines.push({ kind: 'stdout', text: asciiTable(r.columns || [], (r.rows || []).slice(0, 20)) });
            lines.push({ kind: 'info', text: `${r.message}${r.rowCount > 20 ? ` (first 20 of ${r.rowCount} shown)` : ''}` });
        } else if (r.kind === 'value') lines.push({ kind: 'stdout', text: String(r.display || '').slice(0, 4000) });
        else if (r.kind === 'output') lines.push({ kind: 'stdout', text: (r.output || []).join('\n') });
        else if (r.message) lines.push({ kind: 'info', text: r.message });
    }
    if (run && run.stopped === 'timeout') lines.push({ kind: 'warning', text: 'The run was stopped: a statement took too long.' });
    lines.push(...extraLines);
    if (!lines.length) lines.push({ kind: 'info', text: '(The script returned nothing.)' });
    return { lines, stdin: '', stale: false, ranAt: new Date().toISOString() };
}

module.exports = { dbEngineOf, isDbQuestion, setupFor, runScript, gradeScript, sampleSetup, toRunOutput, lastResultText };
