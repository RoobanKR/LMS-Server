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

const User = require('../models/UserModel');
const { findYouDoExercises, isStaffUser } = require('./youDoStartGate');
const { isPractice } = require('./activityKind');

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

module.exports = { enforceYouDoEndTime, findRetestWindow, windowDecision, classCloseTime };
