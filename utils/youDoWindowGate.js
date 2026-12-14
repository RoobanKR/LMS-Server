// After a You Do test's window closes, only a student the trainer unlocked
// may start it — and only inside the start/end the trainer gave them
// (retest.js unlockAssessment stamps `retestWindow` on that student's own
// answer record). Anyone else who opens the link — another student logging
// in with it, say — is refused with "This assessment has expired".
//
// Checked when a NEW attempt is started (POST /courses/attempt/start); an
// attempt already running is never cut off here. Staff may still start.
// Fails open, like youDoStartGate.js: a test it cannot find, a copy with no
// end date, or a lookup error never blocks anyone. Practice is never gated.
//
// Coming back to an attempt already under way (enforceYouDoResumeTime): a
// student the network or a closed browser cut off may reopen it after the
// close for one test-length more (its duration), and goes on with the time it
// had left. Past that the attempt can't be reopened (a trainer's Unlock can
// still give a new one). A page open on the attempt right now (a reload) is
// never turned away. The student's list offers "Resume Assessment" by the
// same rule (client resumeDeadline in assessments.tsx / the instructions page).

const User = require('../models/UserModel');
const { findYouDoExercises, isStaffUser } = require('./youDoStartGate');
const { isPractice } = require('./activityKind');
const attemptClock = require('./attemptClock');

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/**
 * When the class can no longer start: the latest of end, grace and cut-off
 * (the instructions page lets a student start in grace and late-submission
 * time too), across the test's batch copies. null = never closes.
 */
function classCloseTime(copies) {
  let latest = null;
  for (const ex of copies || []) {
    const ap = ex?.availabilityPeriod || {};
    const end = ms(ap.endDate);
    if (end == null) return null;
    let close = end;
    const grace = ap.gracePeriodAllowed ? ms(ap.gracePeriodDate) : null;
    const cut = ap.cutOffEnabled ? ms(ap.cutOffDate) : null;
    if (grace != null && grace > close) close = grace;
    if (cut != null && cut > close) close = cut;
    if (latest == null || close > latest) latest = close;
  }
  return latest;
}

/**
 * The student's own unlock window for this test, from their answer record:
 * `{ startDate, endDate, unlockedAt }` of the latest Unlock that set dates,
 * else null. An Unlock without dates (given while the test was still open)
 * opens no window of its own.
 */
async function findRetestWindow(userId, exerciseId, courseId) {
  if (!userId || !exerciseId) return null;
  const user = await User.findById(userId).select('courses').lean();
  let best = null;
  for (const course of user?.courses || []) {
    if (courseId && String(course?.courseId || '') !== String(courseId)) continue;
    for (const section of ['You_Do', 'We_Do', 'I_Do']) {
      for (const list of Object.values(course?.answers?.[section] || {})) {
        if (!Array.isArray(list)) continue;
        for (const ex of list) {
          if (!ex?.exerciseId || String(ex.exerciseId) !== String(exerciseId)) continue;
          const w = ex.retestWindow;
          const at = ms(w?.unlockedAt);
          if (at == null || (!w.startDate && !w.endDate)) continue;
          if (!best || at > ms(best.unlockedAt)) {
            best = { startDate: w.startDate || null, endDate: w.endDate || null, unlockedAt: w.unlockedAt };
          }
        }
      }
    }
  }
  return best;
}

/**
 * Pure rule. `{ ok: true }`, or `{ ok: false, code: 'expired' }`, or
 * `{ ok: false, code: 'not_started', startsAt }` while the student's own
 * window is still ahead.
 */
function windowDecision({ closesAt, win, now }) {
  if (closesAt == null || now <= closesAt) return { ok: true };
  if (win) {
    const start = ms(win.startDate);
    const end = ms(win.endDate);
    if (start != null && now < start) return { ok: false, code: 'not_started', startsAt: start };
    // A window with a start but no end closes with the test's own end — past.
    if (end != null && now <= end) return { ok: true };
  }
  return { ok: false, code: 'expired' };
}

/** `{ status: 403, body }` when this student may not start the test now, else null. */
async function enforceYouDoEndTime({ user, category = 'You_Do', subcategory, nodeId, nodeType, exerciseId, courseId }) {
  // You Do > Practice works like a We Do assignment and keeps taking work
  // after its dates.
  if (category !== 'You_Do' || isPractice(category, subcategory)) return null;
  try {
    if (!exerciseId || !nodeId) return null;
    const closesAt = classCloseTime(await findYouDoExercises({ nodeId, nodeType, exerciseId }));
    const now = Date.now();
    if (closesAt == null || now <= closesAt) return null;
    if (await isStaffUser(user)) return null;
    const win = await findRetestWindow(String(user?._id || ''), exerciseId, courseId);
    const verdict = windowDecision({ closesAt, win, now });
    if (verdict.ok) return null;
    const serverNow = new Date(now).toISOString();
    if (verdict.code === 'not_started') {
      return {
        status: 403,
        body: {
          success: false, code: 'not_started', message: 'Your retest has not started yet.',
          startsAt: new Date(verdict.startsAt).toISOString(), serverNow,
        },
      };
    }
    return {
      status: 403,
      body: {
        success: false, code: 'expired', message: 'This assessment has expired.',
        closedAt: new Date(win && ms(win.endDate) != null && ms(win.endDate) > closesAt ? ms(win.endDate) : closesAt).toISOString(),
        serverNow,
      },
    };
  } catch (err) {
    console.error('[youDoWindowGate] check failed, allowing:', err?.message || err);
    return null;
  }
}

/**
 * Until when an attempt already under way may be opened again once the window
 * has closed at `closesAt` (ms): one test-length after it, so a student who
 * started in time can still use the minutes they had left. An untimed attempt
 * gets no extra time. null = no limit (the window never closes).
 */
function resumeDeadline(closesAt, totalDurationSeconds) {
  if (closesAt == null) return null;
  const total = Number(totalDurationSeconds);
  return Number.isFinite(total) && total > 0 ? closesAt + total * 1000 : closesAt;
}

/**
 * `{ status: 403, body }` when this student may no longer reopen their attempt
 * `session` (still active) because the window closed too long ago, else null.
 * The close is the class's (end, grace, cut-off), or the student's own unlock
 * end when later.
 */
async function enforceYouDoResumeTime({ user, category = 'You_Do', subcategory, nodeId, nodeType, exerciseId, courseId, session }) {
  if (category !== 'You_Do' || isPractice(category, subcategory)) return null;
  try {
    if (!exerciseId || !nodeId || !session) return null;
    const now = Date.now();
    // A page open on the attempt right now is reloading: never cut it off.
    if (attemptClock.isOpenNow(session, now)) return null;
    const classClose = classCloseTime(await findYouDoExercises({ nodeId, nodeType, exerciseId }));
    if (classClose == null || now <= classClose) return null;
    if (await isStaffUser(user)) return null;
    const win = await findRetestWindow(String(user?._id || ''), exerciseId, courseId);
    const ownEnd = win ? ms(win.endDate) : null;
    const closesAt = ownEnd != null && ownEnd > classClose ? ownEnd : classClose;
    const until = resumeDeadline(closesAt, session.totalDurationSeconds);
    if (until == null || now <= until) return null;
    return {
      status: 403,
      body: {
        success: false, code: 'expired', message: 'This assessment has expired.',
        closedAt: new Date(until).toISOString(), serverNow: new Date(now).toISOString(),
      },
    };
  } catch (err) {
    console.error('[youDoWindowGate] resume check failed, allowing:', err?.message || err);
    return null;
  }
}

module.exports = { enforceYouDoEndTime, enforceYouDoResumeTime, resumeDeadline, findRetestWindow, windowDecision, classCloseTime };
