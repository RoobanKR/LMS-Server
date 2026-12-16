// ─── A security limit ends the attempt, on the server too ──────────────────
//
// The test page ends a You Do test itself when a security limit is reached
// (Security › Prevent Tab Switching "Allow up to N switches", face detection):
// it hands the answers in, or locks the test (POST /exercise/lock). Two gaps
// left such an attempt `active`, so the student's list offered "Resume
// Assessment" and the Live Dashboard kept showing "Started" (13/5 switches):
//   • /exercise/lock marked the answer record but never closed the attempt —
//     lockExercise now calls closeAttempt below.
//   • a page whose own count was behind (reloads) never ended it at all.
//
// The server counts every tab switch (liveDashboardSocket.js
// `student:tab_switch`) and stamps `tabLimitReachedAt` when the count reaches
// the limit. An attempt still active GRACE_MS after that is ended here, as a
// security termination: the attempt is closed, the answer record is marked
// terminated (locked, AUTO, with the reason) so the student's list shows it
// done, and the trainers' dashboards and the student's open page are told.
// The grace lets the page's own ending land first: a write to an attempt that
// is already closed is refused (answer.js `attempt_terminal`).
//
// A page in test mode (NEXT_PUBLIC_DISABLE_ASSESSMENT_LOCK) says so with each
// switch; nothing is stamped then, so tests can be run end to end.

const mongoose = require('mongoose');
const attemptClock = require('./attemptClock');
const { timerSnapshot } = require('./liveDashboardTiming');

const GRACE_MS = 30 * 1000;
const TAB_LIMIT_REASON = 'Tab switch limit reached';

// ── Dependencies (tests swap the whole set with _useDeps) ───────────────────
let deps = null;
function loadDeps() {
  return {
    ExamSession: require('../models/Courses/moduleStructure/ExamSessionModel'),
    User: require('../models/UserModel'),
    findAnswerEntry: (user, exerciseId) => require('./abandonedAttemptSweep').findAnswerEntry(user, exerciseId),
    getIO: () => {
      try { const s = require('./socket'); return s.getIO ? s.getIO() : null; } catch { return null; }
    },
  };
}
const getDeps = () => deps || (deps = loadDeps());
function _useDeps(fake) { deps = fake; }

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/** The session's tab switches have reached its limit. */
function tabLimitUsedUp(session) {
  const limit = Number(session && session.tabSwitchLimit);
  return Number.isFinite(limit) && limit > 0 && (Number(session.tabSwitchCount) || 0) >= limit;
}

/** Reached the limit at least GRACE_MS ago and still under way: the server ends it. */
function tabLimitDue(session, now = Date.now()) {
  const at = ms(session && session.tabLimitReachedAt);
  return at != null && (session.status || 'active') === 'active' && now - at >= GRACE_MS;
}

/** Trainers' dashboards and the student's own open page: the attempt has ended. */
function tell(closed, now, reason) {
  try {
    const io = getDeps().getIO();
    if (!io || !closed) return;
    const begun = ms(closed.joinedAt) ?? ms(closed.startedAt);
    io.to(`assessment_${closed.assessmentId}_teachers`).emit('dashboard:student_update', {
      studentId: String(closed.studentId),
      inProgress: false,
      isOnline: false,
      submitted: true,
      attemptStatus: 'terminated',
      terminationReason: closed.terminationReason,
      durationSeconds: begun != null ? Math.max(0, Math.round((now - begun) / 1000)) : null,
      ...timerSnapshot(closed, now),
    });
    // The page joined this room (student:join_attempt_room); useAttemptSession
    // marks the attempt ended and the page closes the test.
    io.to(`assessment_${closed.assessmentId}_student_${closed.studentId}`).emit('attempt:ended', {
      attemptStatus: 'terminated',
      terminationReason: closed.terminationReason,
      reason: reason || null,
    });
  } catch { /* the dashboard catches up on its next load */ }
}

/**
 * Close the student's attempt as `terminated` with `terminationReason`
 * ('security' | 'timer'), if it is still active. Returns the closed session,
 * or null when there was nothing to close.
 */
async function closeAttempt({ assessmentId, studentId, terminationReason = 'security', reason = '', now = Date.now() }) {
  const { ExamSession } = getDeps();
  const session = await ExamSession.findOne({
    assessmentId: String(assessmentId), studentId: String(studentId), status: 'active',
  }).lean();
  if (!session) return null;
  // Bank the open stretch: usedSeconds = the time the attempt took.
  attemptClock.closeStretch(session, now);
  const closed = await ExamSession.findOneAndUpdate(
    { _id: session._id, status: 'active' },
    {
      $set: {
        status: 'terminated',
        terminationReason: terminationReason === 'timer' ? 'timer' : 'security',
        submittedAt: new Date(now),
        inProgress: false,
        isOnline: false,
        lastActivityAt: new Date(now),
        usedSeconds: session.usedSeconds,
        activeSince: null,
      },
    },
    { new: true },
  );
  if (!closed) return null; // handed in meanwhile
  tell(closed, now, reason);
  return closed;
}

/**
 * The student's answer record for the test: terminated, locked, AUTO with
 * `reason` — as POST /exercise/lock records a security ending. Left alone when
 * the page already handed this attempt in, or when there is no record.
 */
async function markRecordTerminated({ studentId, exerciseId, reason, startedAt, now = Date.now(), log = console }) {
  const d = getDeps();
  if (!mongoose.isValidObjectId(String(studentId))) return false;
  const user = await d.User.findById(String(studentId));
  const found = user ? d.findAnswerEntry(user, exerciseId) : null;
  if (!found) {
    log.warn(`[attempt.securityEnd] ${exerciseId}/${studentId}: no answer record to mark`);
    return false;
  }
  const { entry, list, key, courseIndex } = found;
  const handedIn = (entry.status === 'completed' || entry.status === 'submitted')
    && ms(entry.lastTestSubmittedAt) != null
    && ms(entry.lastTestSubmittedAt) >= (ms(startedAt) ?? 0);
  if (handedIn) return false;
  entry.status = 'terminated';
  entry.isLocked = true;
  entry.submitType = 'AUTO';
  entry.autoSubmitReason = String(reason || '').slice(0, 300);
  entry.updatedAt = new Date(now);
  const youDo = user.courses[courseIndex].answers.You_Do;
  if (youDo instanceof Map) youDo.set(key, list);
  user.markModified(`courses.${courseIndex}.answers.You_Do`);
  await user.save();
  return true;
}

/** End one attempt whose tab-switch allowance ran out. Returns the closed session or null. */
async function endTabLimitAttempt({ assessmentId, studentId, now = Date.now(), log = console }) {
  const closed = await closeAttempt({
    assessmentId, studentId, terminationReason: 'security', reason: TAB_LIMIT_REASON, now,
  });
  if (!closed) return null;
  try {
    await markRecordTerminated({
      studentId, exerciseId: assessmentId, reason: TAB_LIMIT_REASON,
      startedAt: closed.startedAt || closed.joinedAt, now, log,
    });
  } catch (e) {
    log.error(`[attempt.securityEnd] ${assessmentId}/${studentId}: answer record not marked:`, e && e.message);
  }
  log.info(`[attempt.securityEnd] ended ${assessmentId}/${studentId}: ${TAB_LIMIT_REASON} (${closed.tabSwitchCount}/${closed.tabSwitchLimit})`);
  return closed;
}

/** One sweep step: every attempt past its tab-switch limit by GRACE_MS is ended. */
async function endDueTabLimitAttempts({ now = Date.now(), log = console } = {}) {
  const { ExamSession } = getDeps();
  const due = await ExamSession.find({
    status: 'active',
    tabLimitReachedAt: { $ne: null, $lte: new Date(now - GRACE_MS) },
  }).select('assessmentId studentId').lean();
  let ended = 0;
  for (const s of due) {
    try {
      if (await endTabLimitAttempt({ assessmentId: s.assessmentId, studentId: s.studentId, now, log })) ended++;
    } catch (e) {
      log.error(`[attempt.securityEnd] ${s.assessmentId}/${s.studentId} failed:`, e && e.message);
    }
  }
  return ended;
}

module.exports = {
  GRACE_MS,
  TAB_LIMIT_REASON,
  tabLimitUsedUp,
  tabLimitDue,
  closeAttempt,
  markRecordTerminated,
  endTabLimitAttempt,
  endDueTabLimitAttempts,
  _useDeps,
};
