// ─── Attempts nobody came back to: handed in by the server ──────────────────
//
// A You Do attempt stays `active` while its test page is closed: the clock
// stops (utils/attemptClock.js), the Live Dashboard shows it "Paused", and the
// student may reopen it until one test-length after the class closes
// (utils/youDoWindowGate.js enforceYouDoResumeTime). A student who never came
// back (closed the browser, lost the network, or, 11 Dec 2026, whose login
// ran out mid-test) was left Paused for good, and the code of the question
// they were on was never handed in.
//
// Every 5 minutes this hands such an attempt in the way the test page's own
// time-up does, once nobody can reopen it any more:
//   • code-editor test: the question the student was on gets its latest code,
//     the editor's own copy on the server (/draft/save), submitted and judged
//     through the normal hand-in (answer.js submitMultipleFiles), unless the
//     student's own Submit of that question is the same code or newer, or the
//     code is blank / still the starter (the editor won't submit that either).
//     Other questions keep what the student submitted, as at time-up.
//   • every test: answers already saved stay as they are; the answer record
//     is marked completed (AUTO, with the reason), the open working-time log
//     ends when the student left, and the attempt is closed as handed in at
//     time-up (`submitted` / `timer`), which the Live Dashboard and the
//     student's cards show as Submitted.
// The hand-in time is when the student was last on the test, not when the
// server got to it, and the attempt keeps the time it had used.
//
// Left alone: tests without a close time (the student can always come back),
// You Do Practice, staff, a test page open right now, and an attempt touched
// in the last 10 minutes. A judge that fails is tried again at a later run;
// 6 hours after the first try the attempt is closed with what is stored.
// Never sends mail or WhatsApp: the grader notice of a hand-in is not sent.

const mongoose = require('mongoose');
const attemptClock = require('./attemptClock');
const { misuseEndOf } = require('./misuseEnd');
const { classCloseTime, findRetestWindow, resumeDeadline } = require('./youDoWindowGate');
const { findYouDoExercises, isStaffUser } = require('./youDoStartGate');
const { isPractice } = require('./activityKind');
const { timerSnapshot } = require('./liveDashboardTiming');

const SWEEP_MS = 5 * 60 * 1000;
const FIRST_RUN_MS = 60 * 1000;
// Untouched this long (no heartbeat, answer or reconnect): nobody is on it.
const QUIET_MS = 10 * 60 * 1000;
// A hand-in whose judge keeps failing is retried until this long after the
// first try; then the attempt is closed with the answers already stored.
const GIVE_UP_MS = 6 * 60 * 60 * 1000;
const MAX_HAND_INS_PER_RUN = 25;

const AUTO_REASON = 'Handed in by the server: the student did not come back before the test closed';

// ── Dependencies (tests swap the whole set with _useDeps) ───────────────────
let deps = null;
function loadDeps() {
  return {
    ExamSession: require('../models/Courses/moduleStructure/ExamSessionModel'),
    QuestionDraft: require('../models/QuestionDraftModel'),
    User: require('../models/UserModel'),
    ActivityLog: require('../models/ActivityLog'),
    nodeModels: [
      ['topic', require('../models/Courses/moduleStructure/topicModal')],
      ['module', require('../models/Courses/moduleStructure/moduleModal')],
      ['submodule', require('../models/Courses/moduleStructure/subModuleModal')],
      ['subtopic', require('../models/Courses/moduleStructure/subTopicModal')],
    ],
    findYouDoExercises,
    findRetestWindow,
    isStaffUser,
    // Required when used: answer.js pulls in most of the server.
    loadForJudge: (args) => require('../services/questionResolver').loadForJudge(args),
    isDbQuestion: (raw) => require('../services/dbCompiler').isDbQuestion(raw),
    submitMultipleFiles: (req, res) => require('../controllers/courses/moduleStructure/answer').submitMultipleFiles(req, res),
    getIO: () => {
      try { const s = require('./socket'); return s.getIO ? s.getIO() : null; } catch { return null; }
    },
    // The Live Dashboard's Activity log (never throws).
    recordActivity: (entry) => require('./assessmentActivityLog').record(entry),
  };
}
const getDeps = () => deps || (deps = loadDeps());
function _useDeps(fake) { deps = fake; }

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};
const sleep = (msec) => new Promise((resolve) => setTimeout(resolve, msec));

// The open working-time log of a student's You Do test (Daily Report).
const openLogQuery = (userId, exerciseId) => ({
  userId, action: 'exercise_start', 'details.method': 'You_Do',
  'details.exerciseId': exerciseId, 'details.duration': null,
});
// How long to wait for the log a hand-in opens (it is written after the reply).
const LOG_WAIT = { tries: 20, ms: 250 };

/** When the student was last on the test: its last heartbeat, answer or move. */
function leftAt(session) {
  const times = [session.lastBeatAt, session.lastActivityAt, session.lastSubmittedAt, session.startedAt, session.joinedAt]
    .map(ms).filter((t) => t != null);
  return times.length ? Math.max(...times) : null;
}

/**
 * Whether attempt `session` may be handed in at `now`: `{ due, reason, until }`.
 * `copies` = the test's batch copies, `win` = the student's own unlock window
 * (it can only move the close later, so without it the earliest deadline is
 * given), `subcategory` = where the test lives.
 */
function dueDecision({ session, copies, win = null, now, subcategory }) {
  if (isPractice('You_Do', subcategory)) return { due: false, reason: 'practice' };
  if (attemptClock.isOpenNow(session, now)) return { due: false, reason: 'open' };
  const touched = ms(session.updatedAt);
  if (touched != null && now - touched < QUIET_MS) return { due: false, reason: 'recent' };
  if (!Array.isArray(copies) || !copies.length) return { due: false, reason: 'not_found' };
  const classClose = classCloseTime(copies);
  if (classClose == null) return { due: false, reason: 'no_close' };
  const ownEnd = win ? ms(win.endDate) : null;
  const closesAt = ownEnd != null && ownEnd > classClose ? ownEnd : classClose;
  const until = resumeDeadline(closesAt, session.totalDurationSeconds);
  if (until == null || now <= until) return { due: false, reason: 'not_due', until };
  return { due: true, until };
}

// Same code: path → content, an empty file counted as the editor sends it ("\n").
function filesSignature(files) {
  return JSON.stringify(
    (Array.isArray(files) ? files : [])
      .filter(Boolean)
      .map((f) => [String(f.path || `/${f.filename || f.name || ''}`), f.content && String(f.content).length ? String(f.content) : '\n'])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );
}

/**
 * Whether `draft` (the editor's copy on the server) still has to be handed in
 * over `stored` (the student's submitted answer to that question, or null).
 * `expectsJudging`: the server judges this question, so a stored answer of the
 * same code without its result (the judge failed) is handed in again.
 */
function draftNeedsHandIn({ draft, stored, expectsJudging }) {
  if (!draft || !Array.isArray(draft.files) || !draft.files.length) return false;
  if (!stored) return true;
  if (filesSignature(stored.files) === filesSignature(draft.files)) {
    return !!expectsJudging && !(stored.evaluationBreakdown && stored.evaluationBreakdown.method);
  }
  const storedAt = ms(stored.updatedAt) ?? ms(stored.submittedAt);
  const draftAt = ms(draft.updatedAt);
  return storedAt == null || (draftAt != null && draftAt > storedAt);
}

// The author's Starter Code of a question (newer field, then the older
// `solutions.startedCode` / misspelled `staetedCode`), as the editor reads it.
const authoredStarterOf = (q) => (
  q && typeof q.starterCode === 'string' ? q.starterCode
    : q && q.solutions && typeof q.solutions.startedCode === 'string' ? q.solutions.startedCode
      : q && q.solutions && typeof q.solutions.staetedCode === 'string' ? q.solutions.staetedCode
        : ''
);

/**
 * Nothing worth handing in, by the editor's own rule (its Submit says "Write
 * your code before submitting"): every file blank, or the one file still
 * exactly the starter.
 */
function isUntouchedCode(files, starter) {
  const fs = Array.isArray(files) ? files : [];
  if (fs.every((f) => !String((f && f.content) || '').trim())) return true;
  return fs.length === 1 && !!starter && String(fs[0].content || '').trim() === String(starter).trim();
}

// The editor's per-file language, from the extension (the hand-in checks that
// html / css / js / json / txt / md / xml / sql files carry their own).
const LANG_BY_EXT = {
  py: 'python', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp',
  js: 'javascript', ts: 'typescript', go: 'go', rb: 'ruby', php: 'php', kt: 'kotlin', rs: 'rust',
  html: 'html', htm: 'html', css: 'css', json: 'json', sql: 'sql', txt: 'text', md: 'markdown', xml: 'xml',
};

/** The hand-in body's files and folders from a draft ({ name, path, content }). */
function draftToProject(draft) {
  const files = (draft.files || []).filter((f) => f && (f.path || f.name)).map((f, i) => {
    const path = String(f.path || `/${f.name}`);
    const filename = String(f.name || path.split('/').pop() || `file${i + 1}`);
    const cut = path.lastIndexOf('/');
    const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
    return {
      id: `draft-${i + 1}`,
      filename,
      content: f.content && String(f.content).length ? String(f.content) : '\n',
      language: LANG_BY_EXT[ext] || 'plaintext',
      path,
      folderPath: cut > 0 ? path.slice(0, cut) : '/',
      isEntryPoint: false,
      lastModified: draft.updatedAt || new Date(),
    };
  });
  const folders = (draft.folders || []).filter((f) => f && f.path).map((f) => {
    const path = String(f.path);
    const cut = path.replace(/\/+$/, '').lastIndexOf('/');
    return { name: f.name || path.replace(/\/+$/, '').split('/').pop(), path, parentPath: cut > 0 ? path.slice(0, cut) : '/' };
  });
  return { files, folders };
}

/** Express handler called in-process: resolves `{ status, body }`. */
function callHandler(handler, req) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (status, body) => { if (!done) { done = true; resolve({ status, body }); } };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { finish(this.statusCode, body); return this; },
      send(body) { finish(this.statusCode, body); return this; },
      set() { return this; },
      setHeader() {},
    };
    Promise.resolve()
      .then(() => handler(req, res))
      .then(() => finish(res.statusCode, null), (e) => finish(500, { success: false, message: e && e.message }));
  });
}

/** The student's answer record for this test: `{ courseIndex, courseId, key, list, entry }`, or null. */
function findAnswerEntry(user, exerciseId) {
  const courses = (user && user.courses) || [];
  for (let courseIndex = 0; courseIndex < courses.length; courseIndex++) {
    const course = courses[courseIndex];
    const youDo = course && course.answers && course.answers.You_Do;
    if (!youDo) continue;
    const pairs = youDo instanceof Map ? Array.from(youDo.entries()) : Object.entries(youDo);
    for (const [key, list] of pairs) {
      if (!Array.isArray(list)) continue;
      const entry = list.find((ex) => ex && ex.exerciseId && String(ex.exerciseId) === String(exerciseId));
      if (entry) return { courseIndex, courseId: course.courseId ? String(course.courseId) : null, key, list, entry };
    }
  }
  return null;
}

// exerciseId → { nodeId, nodeType, courseId, subcategory } | null, for the
// life of the process (ids never move).
const located = new Map();

/**
 * Finds the nodes holding You Do tests `exerciseIds` (shared or a batch's own
 * section), one query per node collection for all of them, into `located`.
 */
async function locateExercises(exerciseIds) {
  const wanted = [...new Set(exerciseIds.map(String))].filter((id) => !located.has(id));
  if (!wanted.length) return;
  const ids = wanted.flatMap((id) => (mongoose.isValidObjectId(id) ? [id, new mongoose.Types.ObjectId(id)] : [id]));
  const asObject = (expr) => ({ $cond: [{ $eq: [{ $type: expr }, 'object'] }, expr, {}] });
  for (const [nodeType, Model] of getDeps().nodeModels) {
    const hits = await Model.aggregate([
      { $match: { $or: [{ 'pedagogy.You_Do': { $exists: true } }, { batchPedagogy: { $exists: true, $ne: null } }] } },
      {
        $project: {
          courses: 1,
          lists: {
            $concatArrays: [
              { $objectToArray: asObject('$pedagogy.You_Do') },
              {
                $reduce: {
                  input: { $objectToArray: asObject('$batchPedagogy') },
                  initialValue: [],
                  in: { $concatArrays: ['$$value', { $objectToArray: asObject('$$this.v.You_Do') }] },
                },
              },
            ],
          },
        },
      },
      { $unwind: '$lists' },
      { $match: { 'lists.v._id': { $in: ids } } },
      { $unwind: '$lists.v' },
      { $match: { 'lists.v._id': { $in: ids } } },
      { $project: { courses: 1, subcategory: '$lists.k', exerciseId: '$lists.v._id' } },
    ]);
    for (const h of hits) {
      const id = String(h.exerciseId);
      if (located.get(id)) continue;
      located.set(id, { nodeId: String(h._id), nodeType, courseId: h.courses ? String(h.courses) : null, subcategory: h.subcategory || null });
    }
  }
  for (const id of wanted) if (!located.has(id)) located.set(id, null);
}

/**
 * Where the attempt's test lives and its batch copies. The node the start
 * request named (stamped on the attempt) is trusted only when it holds the
 * test; else the one `locateExercises` found.
 */
async function resolvePlace(session, runCache) {
  const exerciseId = String(session.assessmentId);
  const key = `${exerciseId}|${session.nodeId || ''}`;
  if (runCache.has(key)) return runCache.get(key);
  const d = getDeps();
  let place = null;
  if (session.nodeId && (!session.category || session.category === 'You_Do')) {
    const copies = await d.findYouDoExercises({ nodeId: session.nodeId, nodeType: session.nodeType, exerciseId });
    if (copies.length) {
      place = {
        nodeId: String(session.nodeId), nodeType: session.nodeType || null, courseId: session.courseId || null,
        subcategory: session.subcategory || null, copies,
      };
    }
  }
  if (!place) {
    if (!located.has(exerciseId)) await locateExercises([exerciseId]);
    const where = located.get(exerciseId);
    if (where) {
      const copies = await d.findYouDoExercises({ nodeId: where.nodeId, nodeType: where.nodeType, exerciseId });
      place = { ...where, copies };
    }
  }
  runCache.set(key, place);
  return place;
}

const plainTitle = (t) => (typeof t === 'string' ? t : '');

/**
 * Hand in one due attempt. Returns `{ action, ... }`:
 *   closed — handed in (with `handedIn` = the question whose code was judged)
 *   retry  — the code's hand-in failed; left active for a later run
 *   skip   — not this run (another process got it, staff, ...)
 *
 * For an ending the server makes itself (handInNow: the tab-switch limit):
 *   autoReason — the answer record's reason
 *   retryFor   — how long a failing judge is tried again before the attempt
 *                closes with what is stored
 *   closeAs    — 'terminated': the attempt closes as a security termination
 *                and the record as terminated and locked, as /exercise/lock
 *                records one ('submitted' = at time-up, as above)
 *   pageReason — the student's page may still be open: it is told the
 *                attempt ended, with this reason, and closes the test
 */
async function handInAttempt({
  session, place, decision, now, dryRun, log,
  autoReason = AUTO_REASON, retryFor = GIVE_UP_MS, closeAs = 'submitted', pageReason = null,
}) {
  const terminate = closeAs === 'terminated';
  const d = getDeps();
  const exerciseId = String(session.assessmentId);
  const studentId = String(session.studentId);

  const user = mongoose.isValidObjectId(studentId) ? await d.User.findById(studentId).populate('role') : null;
  if (!user) return { action: 'skip', reason: 'no_user' };
  if (await d.isStaffUser(user)) return { action: 'skip', reason: 'staff' };

  const left = leftAt(session) ?? now;
  // The page is closed, so its last stretch ended at its last heartbeat.
  const usedSeconds = attemptClock.elapsedSeconds(session, now);
  const found = findAnswerEntry(user, exerciseId);
  const courseId = (found && found.courseId) || place.courseId || session.courseId || null;
  const subcategory = (found && found.key) || session.subcategory || place.subcategory || 'assesment';
  const copy = place.copies[0] || {};

  // ── The question the student was on, and its latest code ──
  let questionId = session.currentQuestionId ? String(session.currentQuestionId) : null;
  let draft = null;
  if (questionId) {
    draft = await d.QuestionDraft.findOne({ userId: user._id, exerciseId, questionId }).lean();
  } else {
    // The page never said which question it was on: the code edited last.
    draft = await d.QuestionDraft.findOne({ userId: user._id, exerciseId }).sort({ updatedAt: -1 }).lean();
    if (draft) questionId = String(draft.questionId);
  }

  // Already handed in for this attempt (the code reached the server, only the
  // attempt's close was lost): the answers and the record stay as they are.
  const handedInBefore = !!(found && found.entry.status === 'completed'
    && ms(found.entry.lastTestSubmittedAt) != null
    && ms(found.entry.lastTestSubmittedAt) >= (ms(session.startedAt) ?? ms(session.joinedAt) ?? 0));

  let handIn = null;
  let codeUntouched = false;
  if (draft && questionId && courseId && !handedInBefore) {
    const q = await d.loadForJudge({
      nodeType: place.nodeType, nodeId: place.nodeId, category: 'You_Do', subcategory, exerciseId, questionId,
    });
    if (q && isUntouchedCode(draft.files, authoredStarterOf(q.raw))) {
      codeUntouched = true;
    } else if (q) {
      const method = q.evaluationMethod && q.evaluationMethod.method;
      const judgeThis = method === 'testcase' || (method !== 'manual' && method !== 'ai');
      const expectsJudging = judgeThis && (d.isDbQuestion(q.raw) || (Array.isArray(q.testCases) && q.testCases.length > 0));
      const stored = found && Array.isArray(found.entry.questions)
        ? found.entry.questions.find((x) => x && x.questionId && String(x.questionId) === questionId) || null
        : null;
      if (draftNeedsHandIn({ draft, stored, expectsJudging })) handIn = { q, expectsJudging };
    }
  }

  const plan = {
    exerciseId, studentId, courseId, subcategory,
    exerciseName: (copy.exerciseInformation && copy.exerciseInformation.exerciseName) || null,
    leftAt: new Date(left).toISOString(), deadline: new Date(decision.until).toISOString(),
    usedSeconds, handIn: handIn ? questionId : null, codeUntouched, handedInBefore, hasRecord: !!found,
    // The record exists, or the hand-in below makes it.
    markRecord: !handedInBefore && (!!found || !!handIn),
  };
  if (dryRun) return { action: 'would_close', ...plan };

  // ── Claim: only if nothing touched the attempt since it was read ──
  const firstTry = ms(session.handInTriedAt) ?? now;
  const claimed = await d.ExamSession.findOneAndUpdate(
    { _id: session._id, status: 'active', updatedAt: session.updatedAt },
    { $set: { handInTriedAt: new Date(firstTry) } },
    { new: true },
  );
  if (!claimed) return { action: 'skip', reason: 'changed' };

  // ── Hand in the code (as the student, through the normal hand-in) ──
  // When no working-time log is open, the hand-in opens one itself, but writes
  // it after its reply (answer.js trackAssignmentDuration is not awaited): the
  // log step below then waits for it.
  let logPending = false;
  if (handIn) {
    const { files, folders } = draftToProject(draft);
    const qRaw = handIn.q.raw || {};
    const openBefore = await d.ActivityLog.findOne(openLogQuery(user._id, exerciseId)).select('_id').lean();
    const result = await callHandler(d.submitMultipleFiles, {
      user,
      headers: {},
      body: {
        courseId, exerciseId, questionId,
        questionTitle: plainTitle(qRaw.title) || `Question ${questionId}`,
        exerciseName: (copy.exerciseInformation && copy.exerciseInformation.exerciseName) || undefined,
        category: 'You_Do', subcategory,
        selectedProgrammingLanguage: draft.language || 'python',
        nodeId: place.nodeId, nodeName: '', nodeType: place.nodeType,
        files, folders,
        hasFolders: folders.length > 0, folderCount: folders.length, totalFiles: files.length,
        isMultiFile: true, status: 'submitted', score: 0, isTestSubmission: false,
      },
    });
    // The hand-in counts as a heartbeat: put the clock back as the student left it.
    const clock = {
      $set: {
        activeSince: session.activeSince || null, lastBeatAt: session.lastBeatAt || null,
        lastSubmittedAt: session.lastSubmittedAt || null, lastActivityAt: session.lastActivityAt || null,
      },
    };
    if (typeof session.usedSeconds === 'number') clock.$set.usedSeconds = session.usedSeconds;
    else clock.$unset = { usedSeconds: 1 };
    await d.ExamSession.updateOne({ _id: session._id, status: 'active' }, clock);
    const ok = result.status === 200 && result.body && result.body.success !== false;
    logPending = ok && !openBefore;
    const breakdown = ok && result.body.data ? result.body.data.evaluationBreakdown : null;
    const judged = !handIn.expectsJudging || !!(breakdown && breakdown.method);
    if (!ok || !judged) {
      const why = !ok ? `hand-in ${result.status}: ${JSON.stringify(result.body && result.body.message).slice(0, 200)}` : 'not judged';
      if (now - firstTry < retryFor) {
        log.warn(`[attempt.abandoned] ${exerciseId}/${studentId}: ${why}, trying again later`);
        return { action: 'retry', reason: why, ...plan };
      }
      log.warn(`[attempt.abandoned] ${exerciseId}/${studentId}: ${why}, closing with what is stored`);
      plan.handIn = null;
      plan.markRecord = !!found;
    } else {
      plan.score = result.body.data ? result.body.data.score : undefined;
    }
  }

  // ── The answer record: completed, AUTO, handed in when the student left ──
  if (plan.markRecord) {
    const fresh = await d.User.findById(studentId);
    const again = fresh ? findAnswerEntry(fresh, exerciseId) : null;
    if (again) {
      const ci = again.courseIndex;
      const youDo = fresh.courses[ci].answers.You_Do;
      const { list, entry } = again;
      const ap = copy.availabilityPeriod || {};
      const end = ms(ap.endDate);
      entry.status = terminate ? 'terminated' : 'completed';
      if (terminate) entry.isLocked = true;
      entry.userAttempts = (entry.userAttempts || 0) + 1;
      entry.testSubmissions = (entry.testSubmissions || 0) + 1;
      entry.lastTestSubmittedAt = new Date(left);
      entry.lateSubmission = !!(ap.cutOffEnabled && end != null && left > end);
      entry.submitType = 'AUTO';
      entry.autoSubmitReason = String(autoReason || '').slice(0, 300);
      entry.updatedAt = new Date(now);
      if (youDo instanceof Map) youDo.set(again.key, list);
      fresh.markModified(`courses.${ci}.answers.You_Do`);
      await fresh.save();
    }
  }

  // ── Working-time log (Daily Report): it ends when the student left ──
  // The open log is the student's own (opened by their first answer), or, when
  // they had none, the one the hand-in above opened: that one is dated back to
  // the attempt's start so it doesn't count as work done today.
  try {
    const q = openLogQuery(user._id, exerciseId);
    let open = plan.handedInBefore ? null : await d.ActivityLog.findOne(q).sort({ createdAt: -1 });
    const wait = d.logWait || LOG_WAIT;
    for (let i = 0; !open && logPending && i < wait.tries; i++) {
      await sleep(wait.ms);
      open = await d.ActivityLog.findOne(q).sort({ createdAt: -1 });
    }
    if (!open && logPending) log.warn(`[attempt.abandoned] ${exerciseId}/${studentId}: the hand-in's working-time log did not show up`);
    if (open) {
      const created = ms(open.createdAt);
      const begun = created != null && created <= left ? created : (ms(session.startedAt) ?? ms(session.joinedAt) ?? left);
      // Straight to the collection: mongoose never lets an update move
      // `createdAt` (a timestamps field), and updatedAt stays as it was.
      await d.ActivityLog.collection.updateOne(
        { _id: open._id },
        {
          $set: {
            ...(begun !== created ? { createdAt: new Date(begun) } : {}),
            'details.duration': Math.max(0, Math.round((left - begun) / 1000)),
            'details.closedAt': new Date(left),
            'details.status': 'submitted',
          },
        },
      );
    }
  } catch (e) {
    log.warn(`[attempt.abandoned] ${exerciseId}/${studentId}: working-time log not closed: ${e && e.message}`);
  }

  // ── Close the attempt, as handed in at time-up (or a security ending) ──
  const closedStatus = terminate ? 'terminated' : 'submitted';
  const closedReason = terminate ? 'security' : 'timer';
  const closed = await d.ExamSession.findOneAndUpdate(
    { _id: session._id, status: 'active' },
    {
      $set: {
        status: closedStatus, terminationReason: closedReason,
        submittedAt: new Date(left), lastSubmittedAt: new Date(left),
        usedSeconds, activeSince: null, inProgress: false, isOnline: false,
        autoClosedAt: new Date(now),
        misuseEnd: terminate ? misuseEndOf({ session, reason: autoReason, security: true, now: left }) : null,
      },
    },
    { new: true },
  );
  if (!closed) return { action: 'skip', reason: 'closed_meanwhile', ...plan };

  if (typeof d.recordActivity === 'function') {
    Promise.resolve(d.recordActivity({
      assessmentId: closed.assessmentId, studentId: closed.studentId, courseId: closed.courseId,
      type: 'handed_in', at: new Date(now), detail: String(autoReason || ''),
      deviceId: null, // the server's own doing: from no system
    })).catch(() => {});
  }

  try {
    const io = d.getIO();
    if (io) {
      const begun = ms(closed.startedAt) ?? ms(closed.joinedAt);
      io.to(`assessment_${closed.assessmentId}_teachers`).emit('dashboard:student_update', {
        studentId: closed.studentId,
        inProgress: false,
        isOnline: false,
        submitted: true,
        attemptStatus: closedStatus,
        terminationReason: closedReason,
        misuseEnd: closed.misuseEnd || null,
        durationSeconds: begun != null ? Math.max(0, Math.round((left - begun) / 1000)) : null,
        ...timerSnapshot(closed, now),
      });
      // The page joined this room (student:join_attempt_room); useAttemptSession
      // marks the attempt ended and the page closes the test.
      if (pageReason) {
        io.to(`assessment_${closed.assessmentId}_student_${closed.studentId}`).emit('attempt:ended', {
          attemptStatus: closedStatus,
          terminationReason: closedReason,
          reason: pageReason,
        });
      }
    }
  } catch { /* the dashboard catches up on its next load */ }

  log.info(`[attempt.abandoned] closed ${exerciseId}/${studentId} (left ${plan.leftAt}, deadline ${plan.deadline})`
    + (plan.handIn ? `, handed in question ${plan.handIn} → ${plan.score}` : ''));
  return { action: 'closed', ...plan };
}

/**
 * Hand in active attempt `session` now, whatever its test's close time: the
 * code of the question the student was on, the answer record and the
 * attempt's close, as above. For an ending the server makes itself
 * (utils/attemptSecurityEnd.js: the tab-switch limit); `opts` as
 * handInAttempt. Returns its result, or `{ action: 'skip', reason }`.
 */
async function handInNow({ session, now = Date.now(), log = console, ...opts }) {
  const place = await resolvePlace(session, new Map());
  if (!place) return { action: 'skip', reason: 'not_found' };
  return handInAttempt({ session, place, decision: { until: now }, now, dryRun: false, log, ...opts });
}

let running = false;

/**
 * One run over the active attempts. `dryRun` writes nothing and reports what
 * it would do. Returns one row per attempt looked at.
 */
async function sweepAbandonedAttempts({ now = Date.now(), dryRun = false, log = console, maxHandIns = MAX_HAND_INS_PER_RUN } = {}) {
  if (running) return [];
  running = true;
  const rows = [];
  try {
    const d = getDeps();
    const sessions = await d.ExamSession.find({ status: 'active', updatedAt: { $lt: new Date(now - QUIET_MS) } })
      .sort({ updatedAt: 1 })
      .lean();
    // Tests of attempts that don't name their node: found in one go.
    await locateExercises(sessions.filter((s) => !s.nodeId).map((s) => s.assessmentId));
    const runCache = new Map();
    let handIns = 0;
    for (const session of sessions) {
      const row = { sessionId: String(session._id), exerciseId: String(session.assessmentId), studentId: String(session.studentId) };
      try {
        const place = await resolvePlace(session, runCache);
        const subcategory = (place && place.subcategory) || session.subcategory;
        let decision = dueDecision({ session, copies: place && place.copies, now, subcategory });
        if (decision.due) {
          const win = await d.findRetestWindow(String(session.studentId), String(session.assessmentId), place.courseId || null);
          if (win) decision = dueDecision({ session, copies: place.copies, win, now, subcategory });
        }
        if (!decision.due) {
          rows.push({ ...row, action: 'skip', reason: decision.reason, ...(decision.until ? { deadline: new Date(decision.until).toISOString() } : {}) });
          continue;
        }
        if (handIns >= maxHandIns) {
          rows.push({ ...row, action: 'skip', reason: 'next_run' });
          continue;
        }
        handIns++;
        rows.push({ ...row, ...(await handInAttempt({ session, place, decision, now, dryRun, log })) });
      } catch (e) {
        log.error(`[attempt.abandoned] ${row.exerciseId}/${row.studentId} failed:`, e && e.message ? e.message : e);
        rows.push({ ...row, action: 'error', reason: e && e.message });
      }
    }
  } catch (e) {
    log.error('[attempt.abandoned] run failed:', e && e.message ? e.message : e);
  } finally {
    running = false;
  }
  return rows;
}

let started = false;
/** Every 5 minutes, the first run a minute after the server starts. */
function startAbandonedAttemptSweep() {
  if (started) return;
  started = true;
  const run = () => { sweepAbandonedAttempts().catch(() => {}); };
  setTimeout(run, FIRST_RUN_MS).unref?.();
  setInterval(run, SWEEP_MS).unref?.();
}

module.exports = {
  startAbandonedAttemptSweep,
  sweepAbandonedAttempts,
  handInNow,
  // for tests
  dueDecision,
  draftNeedsHandIn,
  isUntouchedCode,
  authoredStarterOf,
  draftToProject,
  filesSignature,
  findAnswerEntry,
  leftAt,
  callHandler,
  _useDeps,
  AUTO_REASON,
  QUIET_MS,
  GIVE_UP_MS,
};
