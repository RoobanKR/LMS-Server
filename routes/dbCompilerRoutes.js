// Database exercises: run a student's SQL / MongoDB script on a real engine.
// Mounted under /api (server.js), next to /api/run/piston.
//
//   POST /api/db/run     { engine | language, script, setup?, context? }
//   GET  /api/db/sample?engine=mysql   the sample company database's setup
//   GET  /api/db/exercises?nodeId=…    the course's database exercises ("Database starts from")
//   POST /api/db/start   { nodeId, exerciseId, engine }  what an exercise's questions start on
//
// The work happens in lms-dbcompiler (services/dbCompiler.js): each Run gets a
// fresh database of its own, so the same names never clash between students.
// With `context` ({ courseId, exerciseId, questionId, nodeId, nodeType,
// category, subcategory }) a question that builds on the earlier ones runs on
// the database the student's own earlier answers leave (services/dbChain.js).

const express = require('express');
const { userAuth } = require('../middlewares/userAuth');
const db = require('../services/dbCompiler');
const dbChain = require('../services/dbChain');

const router = express.Router();

// One run at a time and 20 runs / minute per user.
const inflight = new Set();
const recent = new Map();
const PER_MINUTE = 20;

function gate(userId) {
    if (inflight.has(userId)) return 'Your previous run is still going.';
    const now = Date.now();
    const list = (recent.get(userId) || []).filter((t) => now - t < 60000);
    if (list.length >= PER_MINUTE) return 'Too many runs. Please wait a minute.';
    list.push(now);
    recent.set(userId, list);
    inflight.add(userId);
    return null;
}

router.post('/db/run', userAuth, async (req, res) => {
    const userId = String((req.user && req.user._id) || 'anon');
    const blocked = gate(userId);
    if (blocked) return res.status(429).json({ ok: false, error: blocked });
    try {
        const { engine, language, script, setup, database, context } = req.body || {};
        const eng = db.dbEngineOf(engine, language);
        if (!eng) return res.status(400).json({ ok: false, error: 'Unknown database. Use MySQL, PostgreSQL or MongoDB.' });
        if (typeof script !== 'string' || !script.trim()) return res.status(400).json({ ok: false, error: 'Write a query first.' });
        // No setup script: an empty database. (A `sample` flag from an older
        // page is ignored — the sample database is only something a trainer
        // loads into a question's setup.)
        const plain = {
            ...(typeof setup === 'string' && setup.trim() ? { setup } : {}),
            ...(typeof database === 'string' && database ? { database } : {}),
        };
        const out = context && typeof context === 'object'
            ? await dbChain.runChained({ user: req.user, context, engine: eng, script, plain })
            : await db.runScript({ engine: eng, script, ...plain });
        return res.json(out);
    } catch (e) {
        return res.status(e.status || 500).json({ ok: false, error: e.message || 'Could not run the query.' });
    } finally {
        inflight.delete(userId);
    }
});

// "Database starts from" (Exercise Settings): the course's database
// exercises to pick from. GET /api/db/exercises?nodeId=<any node of the course>
router.get('/db/exercises', userAuth, async (req, res) => {
    try {
        const out = await dbChain.databaseExercises({ nodeId: String(req.query.nodeId || ''), courseId: String(req.query.courseId || '') });
        return res.json({ ok: true, ...out });
    } catch (e) {
        return res.status(e.status || 500).json({ ok: false, error: e.message || 'Could not list the database exercises.' });
    }
});

// What an exercise's questions start on, for the trainer's Run in the
// question form: POST /api/db/start { nodeId, exerciseId, engine }
//   → { startsFrom, script, from, missing, error }
router.post('/db/start', userAuth, async (req, res) => {
    try {
        const { nodeId, exerciseId, engine } = req.body || {};
        const out = await dbChain.startForExercise({ nodeId: String(nodeId || ''), exerciseId: String(exerciseId || ''), engine });
        return res.json({ ok: true, ...out });
    } catch (e) {
        return res.status(e.status || 500).json({ ok: false, error: e.message || 'Could not build the starting database.' });
    }
});

router.get('/db/sample', userAuth, async (req, res) => {
    try {
        const eng = db.dbEngineOf(req.query.engine);
        if (!eng) return res.status(400).json({ ok: false, error: 'Unknown database.' });
        return res.json(await db.sampleSetup(eng));
    } catch (e) {
        return res.status(e.status || 500).json({ ok: false, error: e.message });
    }
});

module.exports = router;
