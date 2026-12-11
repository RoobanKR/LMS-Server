// ─── Live Dashboard: timer + attendance ─────────────────────────────────────
//
// Timer — the dashboard shows each student's own test clock
// (utils/attemptClock.js) read at `now`: the seconds left, and whether the
// clock is running (the test page is open and sending its heartbeat). The page
// counts down from that reading while it runs and stands still while the test
// is closed, the same way the student's timer does. A reload reads it again,
// so the countdown is right after a reload too.
//
// Attendance — a student is Present when they ticked "I've read the
// instructions" on the You Do instructions page on the test day (from 00:00
// IST of the start date to the end of the window), or started the test.

const attemptClock = require("./attemptClock");

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ms = (d) => (d ? new Date(d).getTime() : NaN);

// The timer fields of one ExamSession, read at `now`.
function timerSnapshot(session, now = Date.now()) {
  if (!session) return {};
  const total = Number(session.totalDurationSeconds);
  const timed = Number.isFinite(total) && total > 0;
  const status = session.status || (session.submittedAt ? "submitted" : "active");
  const active = status === "active";
  const beat = ms(session.lastBeatAt);
  const clockRunning = active
    && typeof session.usedSeconds === "number"
    && !!session.activeSince
    && Number.isFinite(beat)
    && now - beat <= attemptClock.BEAT_GRACE_MS;
  return {
    startedAt: session.startedAt || session.joinedAt || null,
    timeLimitSeconds: timed ? total : null,
    remainingSeconds: timed ? attemptClock.remainingSeconds(session, now) : null,
    elapsedSeconds: attemptClock.elapsedSeconds(session, now),
    clockRunning,
    endedAt: active ? null : (session.submittedAt || null),
  };
}

// 00:00 IST of the day `d` falls on (IST has no daylight saving).
function istDayStart(d) {
  const t = ms(d);
  if (!Number.isFinite(t)) return NaN;
  return Math.floor((t + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
}

function inWindow(at, startDate, endDate) {
  const t = ms(at);
  if (!Number.isFinite(t)) return false;
  const from = istDayStart(startDate);
  if (Number.isFinite(from) && t < from) return false;
  const to = ms(endDate);
  if (Number.isFinite(to) && t > to) return false;
  return true;
}

// The tick that makes the student Present for this window, or null: the
// latest tick if it falls in the window, else the first one if that does.
function countedAcknowledgement(ack, startDate, endDate) {
  if (!ack) return null;
  if (inWindow(ack.acknowledgedAt, startDate, endDate)) return ack.acknowledgedAt;
  if (inWindow(ack.firstAcknowledgedAt, startDate, endDate)) return ack.firstAcknowledgedAt;
  return null;
}

module.exports = { timerSnapshot, istDayStart, countedAcknowledgement };
