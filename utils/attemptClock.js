// ─── Assessment clock: time used while the test is open ────────────────────
// A You Do attempt (ExamSession) is timed by the time the student actually
// spends in it. Closing the test and opening it again resumes it with the
// time it had left when it was closed, on the question it was on — until a
// violation ends the attempt (that makes it terminal, and it never reopens).
//
//   usedSeconds  time spent in earlier stretches (closed and reopened)
//   activeSince  start of the stretch that is open now (null once closed)
//   lastBeatAt   the test page's last heartbeat in that stretch (every 15 s,
//                and once more when the page closes)
//
// While the page keeps beating the stretch runs to `now`; once its beats stop
// for longer than BEAT_GRACE_MS the stretch ended at its last beat. A hidden
// tab still beats (browsers slow its timers to about once a minute, inside
// the grace), so switching away never stops the clock — only closing does.
//
// Rows from before this clock (no usedSeconds) keep the old rule: time stood
// still after the last answer saved (lastSubmittedAt). The next start moves
// them onto this clock from that value.

const BEAT_GRACE_MS = 150 * 1000;

const ms = (d) => (d ? new Date(d).getTime() : NaN);

// Seconds of the open stretch at `now` (0 when none is open).
function openStretchSeconds(session, now = Date.now()) {
  const since = ms(session && session.activeSince);
  if (!Number.isFinite(since)) return 0;
  const beat = ms(session.lastBeatAt);
  const end = Number.isFinite(beat) && now - beat > BEAT_GRACE_MS ? beat : now;
  return Math.max(0, Math.floor((end - since) / 1000));
}

// The old freeze-at-last-answer rule, for rows that predate usedSeconds.
function legacyElapsedSeconds(session) {
  if (!session || !session.startedAt) return 0;
  const anchor = session.lastSubmittedAt || session.startedAt;
  return Math.max(0, Math.floor((ms(anchor) - ms(session.startedAt)) / 1000));
}

const onNewClock = (session) => !!session && typeof session.usedSeconds === 'number' && Number.isFinite(session.usedSeconds);

// Seconds of the attempt used so far.
function elapsedSeconds(session, now = Date.now()) {
  if (!session) return 0;
  if (!onNewClock(session)) return legacyElapsedSeconds(session);
  return Math.max(0, Math.floor(session.usedSeconds)) + openStretchSeconds(session, now);
}

// Seconds left, or null for an untimed attempt.
function remainingSeconds(session, now = Date.now()) {
  const total = Number(session && session.totalDurationSeconds);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, total - elapsedSeconds(session, now));
}

// Close the open stretch at its last beat (the previous page is gone: this is
// a reopen) and open a new one now. Mutates the session; the caller saves.
function openStretch(session, now = new Date()) {
  if (!onNewClock(session)) {
    session.usedSeconds = legacyElapsedSeconds(session);
  } else if (session.activeSince) {
    const since = ms(session.activeSince);
    const beat = ms(session.lastBeatAt);
    const end = Number.isFinite(beat) ? beat : since;
    session.usedSeconds = Math.max(0, Math.floor(session.usedSeconds)) + Math.max(0, Math.floor((end - since) / 1000));
  }
  session.activeSince = now;
  session.lastBeatAt = now;
}

// A heartbeat from the open test page. After a long silence (laptop asleep,
// network gone) the old stretch ended at its last beat and a new one starts.
function beat(session, now = new Date()) {
  if (!onNewClock(session)) { openStretch(session, now); return; }
  const last = ms(session.lastBeatAt);
  if (!session.activeSince || !Number.isFinite(last) || now.getTime() - last > BEAT_GRACE_MS) {
    openStretch(session, now);
    return;
  }
  session.lastBeatAt = now;
}

// The test page went offline (network down, the system switched off): the
// open stretch ends at the page's last heartbeat, and the clock stands still
// until the page is back — its next heartbeat, a reconnect (openStretch) or
// a reopen starts a new stretch. Mutates the session; the caller saves.
// True when it stopped a running clock.
function pauseStretch(session) {
  if (!onNewClock(session) || !session.activeSince) return false;
  const since = ms(session.activeSince);
  const last = ms(session.lastBeatAt);
  const end = Number.isFinite(last) ? Math.max(since, last) : since;
  session.usedSeconds = Math.max(0, Math.floor(session.usedSeconds)) + Math.max(0, Math.floor((end - since) / 1000));
  session.activeSince = null;
  return true;
}

// True while the clock stands still for an offline page (pauseStretch).
const isPaused = (session) => onNewClock(session) && !session.activeSince;

// The attempt ended (submit / time-up / violation): bank the open stretch.
function closeStretch(session, now = Date.now()) {
  if (!onNewClock(session)) { session.usedSeconds = legacyElapsedSeconds(session); }
  else session.usedSeconds = Math.max(0, Math.floor(session.usedSeconds)) + openStretchSeconds(session, now);
  session.activeSince = null;
}

// True while a test page is open on the attempt right now: its stretch is
// open and the last heartbeat is inside the grace. A reload of that page
// counts as open; a closed test (or one cut off by the network) does not.
function isOpenNow(session, now = Date.now()) {
  if (!session || !session.activeSince) return false;
  const beat = ms(session.lastBeatAt);
  return Number.isFinite(beat) && now - beat <= BEAT_GRACE_MS;
}

// Seconds past the limit a write is still accepted: the auto-submit at 0:00
// travels after the clock ran out, and must still save the answers.
const WRITE_GRACE_SECONDS = 90;

function isExpired(session, now = Date.now(), graceSeconds = WRITE_GRACE_SECONDS) {
  const total = Number(session && session.totalDurationSeconds);
  if (Number.isFinite(total) && total > 0) {
    if (!session.startedAt && !onNewClock(session)) return false;
    return elapsedSeconds(session, now) >= total + graceSeconds;
  }
  // Legacy rows with only the old wall-clock deadline.
  return !!(session && session.serverExpiresAt && ms(session.serverExpiresAt) + graceSeconds * 1000 <= now);
}

module.exports = {
  BEAT_GRACE_MS,
  WRITE_GRACE_SECONDS,
  elapsedSeconds,
  remainingSeconds,
  openStretch,
  pauseStretch,
  isPaused,
  beat,
  closeStretch,
  isOpenNow,
  isExpired,
};
