// ─── Tests ended for misuse ("Terminated" on the Live Dashboard) ────────────
//
// Which attempts a security rule ended, and which rule. Two kinds of rule end
// a test today:
//   • tabSwitch — Prevent Tab Switching's "Allow up to N switches": another
//     tab, another app on top of the test, or leaving fullscreen while tab
//     switches are limited, all on one allowance;
//   • noFace / multipleFaces — the camera checks, past their warnings.
// Copy / paste, developer tools, print… are blocked and counted, but never end
// a test, so they are never a reason here.
//
// Saved on the attempt (ExamSession.misuseEnd) the moment it ends:
//   • the page hands the test in at the limit (attemptController finaliseAttempt);
//   • the page locks the test (POST /exercise/lock → attemptSecurityEnd closeAttempt);
//   • the server ends it (attemptSecurityEnd / abandonedAttemptSweep handInNow).
// Attempts from before 23 Dec 2026 have no such field: `misuseEnds` works it
// out from the reason stored with the answers, or the Activity log's own
// "test finished" entry. No stored reason = not misuse: a tab-switch count
// alone never makes a submitted test one. An attempt the student submitted, a
// time-up, and a trainer's Reject are never misuse.

const CODES = ['tabSwitch', 'noFace', 'multipleFaces', 'other'];

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/** The rule a stored ending reason names, or null (time up, a submit, unknown text). */
function misuseCodeOf(reason) {
  const s = String(reason || '').toLowerCase();
  if (!s) return null;
  if (/tab[\s-]*switch/.test(s)) return 'tabSwitch';
  if (/multiple\s+(person|people|face)/.test(s)) return 'multipleFaces';
  if (/face\s+(was\s+)?not/.test(s)) return 'noFace';
  if (/for a security reason/.test(s)) return 'other';
  return null;
}

const violationsOf = (session, kind) => {
  const v = session && session.securityViolations;
  if (!v) return 0;
  return Number(typeof v.get === 'function' ? v.get(kind) : v[kind]) || 0;
};

/**
 * What to save on an attempt that ends now for `reason`, or null when the
 * reason is not a misuse rule. `security`: the attempt was closed as a
 * security ending; with no reason sent, a used-up tab-switch allowance is then
 * the reason. Any other unnamed ending stays unlabelled: a page also locks a
 * test the student simply left after finishing it.
 */
function misuseEndOf({ session, reason, security = false, now = Date.now() }) {
  let code = misuseCodeOf(reason);
  const tabs = Number(session && session.tabSwitchCount) || 0;
  const tabLimit = Number(session && session.tabSwitchLimit) || 0;
  if (code === 'other' || (security && !String(reason || '').trim())) {
    if (tabLimit > 0 && tabs >= tabLimit) code = 'tabSwitch';
  }
  if (!code) return null;
  let count = null;
  let limit = null;
  if (code === 'tabSwitch') {
    limit = tabLimit > 0 ? tabLimit : null;
    // The last switch's own message can land after the page's hand-in.
    count = Math.max(tabs, limit || 0) || null;
  } else if (code !== 'other') {
    count = violationsOf(session, code) || null;
  }
  return { code, reason: String(reason || '').slice(0, 300), count, limit, at: new Date(now) };
}

/** The reason stored with the answers, when it belongs to this attempt. */
function fromRecord(entry, session) {
  if (!entry || String(entry.submitType || '').toUpperCase() !== 'AUTO') return null;
  const code = misuseCodeOf(entry.autoSubmitReason);
  if (!code) return null;
  // An Unlock puts the record back to in-progress: what it says is then old.
  const status = String(entry.status || '').toLowerCase();
  if (status !== 'terminated' && status !== 'completed' && status !== 'submitted') return null;
  const handedAt = ms(entry.lastTestSubmittedAt);
  const begun = session ? ms(session.startedAt) ?? ms(session.joinedAt) : null;
  if (status !== 'terminated' && begun != null && (handedAt == null || handedAt < begun)) return null;
  return { reason: entry.autoSubmitReason, at: handedAt ?? ms(entry.updatedAt) };
}

const isEnded = (s) => s && (s.status === 'submitted' || s.status === 'terminated');
/** Ended by a trainer's Reject (attemptController rejectResume): not a rule. */
const endedByTrainer = (s) => s.status === 'terminated' && s.resumeState === 'rejected';

let _Log = null;
const Log = () => _Log || (_Log = require('../models/Courses/moduleStructure/AssessmentActivityLogModel'));

/**
 * Every misuse-ended attempt of the test: Map(studentId → { code, reason,
 * count, limit, at, how }). `rows`: [{ studentId, session, entry }] — the
 * attempt (lean) and the answer record, either may be missing. `how` (tab
 * switches): how many times each way, { tab, window, fullscreen }, off the
 * Activity log. Never throws: a log that can't be read only costs the detail.
 */
async function misuseEnds({ assessmentId, rows }) {
  const out = new Map();
  const askLog = [];
  for (const { studentId, session, entry } of rows) {
    if (!session) {
      const r = fromRecord(entry, null);
      if (r) out.set(studentId, { ...misuseEndOf({ session: null, reason: r.reason }), at: r.at ? new Date(r.at) : null });
      continue;
    }
    if (!isEnded(session) || endedByTrainer(session)) continue;
    if (session.misuseEnd && session.misuseEnd.code) {
      out.set(studentId, { ...session.misuseEnd });
      continue;
    }
    if (session.terminationReason === 'submit') continue;
    const at = ms(session.submittedAt) ?? ms(session.updatedAt) ?? Date.now();
    const r = fromRecord(entry, session);
    if (r) out.set(studentId, misuseEndOf({ session, reason: r.reason, now: at }));
    else askLog.push({ studentId, session, at });
  }

  try {
    if (askLog.length) {
      const ends = await Log().find({
        assessmentId: String(assessmentId),
        studentId: { $in: askLog.map((a) => a.studentId) },
        type: { $in: ['test_finished', 'handed_in'] },
        detail: { $ne: '' },
      }).select('studentId detail at').sort({ at: 1 }).lean();
      for (const { studentId, session, at } of askLog) {
        const begun = ms(session.startedAt) ?? ms(session.joinedAt) ?? 0;
        const last = ends.filter((e) => e.studentId === studentId && ms(e.at) >= begun).pop();
        const found = misuseEndOf({
          session, reason: last ? last.detail : '', now: at,
          security: session.status === 'terminated' && session.terminationReason === 'security',
        });
        if (found) out.set(studentId, found);
      }
    }
    const ids = [...out].filter(([, m]) => m.code !== 'other').map(([id]) => id);
    if (ids.length) {
      const begunOf = new Map(rows.map((r) => [r.studentId, ms(r.session && (r.session.startedAt || r.session.joinedAt)) ?? 0]));
      const tries = await Log().find({
        assessmentId: String(assessmentId), studentId: { $in: ids }, type: { $in: ['tab_switch', 'violation'] },
      }).select('studentId type kind detail count limit at').sort({ at: 1 }).lean();
      for (const e of tries) {
        const m = out.get(e.studentId);
        if (!m || ms(e.at) < begunOf.get(e.studentId)) continue;
        if (m.code === 'tabSwitch') {
          const way = e.type === 'tab_switch' ? (/another app/i.test(e.detail || '') ? 'window' : 'tab')
            : e.kind === 'fullscreenExit' && /counted as a tab switch/i.test(e.detail || '') ? 'fullscreen' : null;
          if (!way) continue;
          m.how = m.how || { tab: 0, window: 0, fullscreen: 0 };
          m.how[way] += 1;
        } else if (e.kind !== m.code) continue;
        if (e.limit) m.limit = e.limit;
        if (e.count) m.count = Math.max(m.count || 0, e.count);
      }
    }
  } catch (e) {
    console.error('[misuseEnd] activity log not read:', e && e.message);
  }
  return out;
}

/** The latest reason stored with this student's answers for the test, or ''. */
async function recordReason({ User, studentId, exerciseId, session }) {
  try {
    const user = await User.findById(studentId).select('courses').lean();
    for (const course of (user && user.courses) || []) {
      for (const list of Object.values((course.answers && course.answers.You_Do) || {})) {
        const entry = Array.isArray(list) && list.find((e) => e && String(e.exerciseId) === String(exerciseId));
        const r = entry && fromRecord(entry, session);
        if (r) return r.reason;
      }
    }
  } catch (e) {
    console.error('[misuseEnd] answer record not read:', e && e.message);
  }
  return '';
}

module.exports = { CODES, misuseCodeOf, misuseEndOf, misuseEnds, recordReason };
