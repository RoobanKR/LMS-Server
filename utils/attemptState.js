// Where one student stands on one You Do test, for the trainer's Manage Users
// list: Not Started, In Progress or Completed.
//
//   • Not Started: never clicked Start (or, after an Unlock, not since).
//   • In Progress: started and not submitted, while their window is open.
//   • Completed:   submitted, OR started and their window has closed. The
//     window closes at the assessment's end time (the cut-off when late
//     submission is on), or, for a student the trainer unlocked with their
//     own start/end, at that end.
//
// The facts are read here; the client applies the clock (attemptState) so the
// list flips at the close time without a refetch. Read-only: nothing is
// written.

const STALE_MS = 60 * 1000; // same as liveDashboard.js: no activity for 60 s = not in the test

const ms = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};
const iso = (t) => (t == null ? null : new Date(t).toISOString());

/** When work stops coming in for the whole class: the end, or a later cut-off. */
function classCloseTime(ap) {
  const end = ms(ap && ap.endDate);
  if (end == null) return null;
  const cut = ap.cutOffEnabled ? ms(ap.cutOffDate) : null;
  return cut != null && cut > end ? cut : end;
}

/**
 * @param record  the student's answer record for this exercise, or null
 * @param session the student's ExamSession for it, or null
 * @param ap      the exercise's availabilityPeriod
 */
function attemptFacts(record, session, ap, now = Date.now()) {
  const rw = (record && record.retestWindow) || null;
  const unlockedAt = ms(rw && rw.unlockedAt);
  // After an Unlock only what happened since counts: the old answers are kept
  // to pre-fill the retake, and the old exam session belongs to the old try.
  const sinceUnlock = (d) => {
    const t = ms(d);
    return t != null && (unlockedAt == null || t > unlockedAt);
  };

  let started = false;
  let finished = false;
  let live = false;

  // Unlock deletes the old session and Start retires a stale one; a session
  // that began before the latest unlock is the old attempt all the same.
  const current = session && (unlockedAt == null || sinceUnlock(session.startedAt || session.joinedAt || session.createdAt))
    ? session
    : null;
  if (current) {
    started = true; // a session is made when Start is clicked
    finished = current.status === "submitted" || current.status === "terminated" || !!current.submittedAt;
    const recent = (ms(current.lastActivityAt) || 0) >= now - STALE_MS;
    live = !finished && !!current.inProgress && current.isOnline !== false && recent;
  }

  if (record) {
    // A final submit stamps these; Unlock clears them.
    if ((record.testSubmissions || 0) > 0 || sinceUnlock(record.lastTestSubmittedAt)) {
      started = true;
      finished = true;
    }
    if (unlockedAt == null && ["completed", "submitted", "evaluated"].includes(String(record.status || "").toLowerCase())) {
      started = true;
      finished = true;
    }
    // Older attempts made without an exam session: answers mean they started.
    const answered = (record.questions || []).some((q) =>
      unlockedAt == null || sinceUnlock(q && (q.submittedAt || q.updatedAt)));
    if (answered) started = true;
  }
  if (finished) live = false;

  // A student unlocked with their own dates closes at their own end.
  const ownEnd = unlockedAt != null ? ms(rw.endDate) : null;
  const closesAt = ownEnd != null ? ownEnd : classCloseTime(ap);

  const facts = {
    started,
    finished,
    live,
    closesAt: iso(closesAt),
    unlockedAt: iso(unlockedAt),
    retestStart: unlockedAt != null ? iso(ms(rw.startDate)) : null,
    retestEnd: iso(ownEnd),
  };
  return { ...facts, state: attemptState(facts, now) };
}

/** 'not_started' | 'in_progress' | 'completed' at `now`. Mirrored on the client. */
function attemptState(f, now = Date.now()) {
  if (f.finished) return "completed";
  if (!f.started) return "not_started";
  const closesAt = ms(f.closesAt);
  if (closesAt != null && now > closesAt && !f.live) return "completed";
  return "in_progress";
}

module.exports = { attemptFacts, attemptState, classCloseTime };
