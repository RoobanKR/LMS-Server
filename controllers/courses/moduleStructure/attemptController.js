// ─── Assessment Attempt Lifecycle ──────────────────────────────────────────
// Endpoints that own the "one attempt per (student, exercise)" contract for
// the Recovery & Resume feature.
//
// TIMER MODEL — TIME USED WHILE THE TEST IS OPEN (utils/attemptClock.js)
//   The clock runs while the test page is open (it sends a heartbeat every
//   15 s) and stops when the student closes it. Reopening resumes with the
//   time it had left at that moment, on the question it was on:
//     Start 10:00 · close 10:08 · reopen 11:30 → 22 of 30 min left.
//   Rows from before this clock keep the old freeze-at-last-answer rule until
//   their next start moves them over.
//
// RESUME (2026-12-06)
//   Closing and reopening resumes straight away — no trainer approval — as
//   long as the attempt is still active. A violation, time-up or submit makes
//   it terminal, and a terminal attempt never reopens. The trainer's Reject
//   (`rejected`) still keeps a student out until Approve.
//   After the test's window has closed, an attempt under way can be reopened
//   for one test-length more (2026-12-14, utils/youDoWindowGate.js
//   enforceYouDoResumeTime): a student the network cut off near the end still
//   gets the minutes they had left. A reload of an open page always gets in.
//
// Endpoints:
//   POST  /courses/attempt/start              — idempotent; resumes an active attempt
//   GET   /courses/attempt/state              — full resume payload (answers, timer, position)
//   GET   /courses/attempt/open               — the caller's attempts under way (assessment list)
//   PATCH /courses/attempt/current-question   — debounced position tracking
//   PATCH /courses/attempt/heartbeat          — the open page's 15 s heartbeat (drives the clock)
//   POST  /courses/attempt/submit             — terminal, idempotent
//   POST  /courses/attempt/request-resume     — student asks for permission
//   POST  /courses/attempt/approve-resume     — trainer approves (from dashboard)
//   POST  /courses/attempt/reject-resume      — trainer rejects
//
// This controller intentionally does NOT compute scores. Actual answer
// persistence still flows through submitAnswer / submitMultipleFiles.

const mongoose = require('mongoose');
const ExamSession = require('../../../models/Courses/moduleStructure/ExamSessionModel');
const StudentQuestionActivity = require('../../../models/Courses/moduleStructure/StudentQuestionActivityModel');
const User = require('../../../models/UserModel');
const QuestionDraft = require('../../../models/QuestionDraftModel');
const socketIO = require('../../../utils/socket');
// The Live Dashboard's Activity log (best effort, never fails a request).
const activityLog = require('../../../utils/assessmentActivityLog');
const { enforceYouDoStartTime } = require('../../../utils/youDoStartGate');
const { enforceYouDoEndTime, enforceYouDoResumeTime, findRetestWindow } = require('../../../utils/youDoWindowGate');
const examDeviceLock = require('../../../utils/examDeviceLock');

// The caller's own unlock window for the instructions page, or null.
async function ownRetestWindow(userId, exerciseId, courseId) {
  try {
    const w = await findRetestWindow(userId, exerciseId, courseId);
    return w ? { startDate: w.startDate, endDate: w.endDate } : null;
  } catch {
    return null;
  }
}
const attemptClock = require('../../../utils/attemptClock');
const securityEnd = require('../../../utils/attemptSecurityEnd');
const { misuseEndOf, recordReason } = require('../../../utils/misuseEnd');
const { timerSnapshot } = require('../../../utils/liveDashboardTiming');
const { isMcqAnswer } = require('../../../utils/mcqMarksHidden');
const { attemptsAllowedOf } = require('../../../utils/attemptLimit');

const Module1 = mongoose.model('Module1');
const SubModule1 = mongoose.model('SubModule1');
const Topic1 = mongoose.model('Topic1');
const SubTopic1 = mongoose.model('SubTopic1');

const entityModelByType = {
  modules: Module1,
  submodules: SubModule1,
  topics: Topic1,
  subtopics: SubTopic1,
};

// Sanity cap on any client-provided timer hint.
const MAX_DURATION_MINUTES = 24 * 60;

// ─── Helpers ────────────────────────────────────────────────────────────────

// The exercise stored on a node — in its shared pedagogy or any batch's
// bucket — or null. `anyBucket` also searches the category's other buckets
// when the named one misses: older buckets are keyed by the tab label as
// typed ("Assesment") while players send the normalised key ("assesment").
async function findExerciseOnNode({ exerciseId, nodeId, nodeType, subcategory, category, anyBucket = false }) {
  const Model = entityModelByType[nodeType];
  if (!Model || !nodeId || !exerciseId || !subcategory) return null;
  const entity = await Model.findById(nodeId);
  if (!entity) return null;
  const containers = [];
  if (entity.pedagogy) containers.push(entity.pedagogy);
  const bp = entity.batchPedagogy;
  if (bp) {
    const ids = typeof bp.keys === 'function' ? Array.from(bp.keys()) : Object.keys(bp);
    for (const id of ids) {
      const bucket = typeof bp.get === 'function' ? bp.get(id) : bp[id];
      if (bucket) containers.push(bucket);
    }
  }
  const target = String(exerciseId);
  const cat = category || 'You_Do';
  for (const c of containers) {
    const section = c?.[cat];
    if (!section) continue;
    const list = typeof section.get === 'function' ? section.get(subcategory) : section[subcategory];
    if (!Array.isArray(list)) continue;
    const found = list.find((e) => e && String(e._id) === target);
    if (found) return found;
  }
  if (anyBucket) {
    for (const c of containers) {
      const section = c?.[cat];
      if (!section) continue;
      const lists = typeof section.values === 'function' ? Array.from(section.values()) : Object.values(section);
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        const found = list.find((e) => e && String(e._id) === target);
        if (found) return found;
      }
    }
  }
  return null;
}

async function resolveExerciseDuration(args) {
  const found = await findExerciseOnNode(args);
  if (!found) return null;
  if (found?.exerciseInformation?.isTimeBased === false) return null;
  const raw = found?.exerciseInformation?.totalDuration;
  const mins = Number(raw);
  if (Number.isFinite(mins) && mins > 0 && mins <= MAX_DURATION_MINUTES) return mins;
  return null;
}

// Shape returned to the client on /start and /state. Includes the timer
// values so the client never has to compute them itself: remainingSeconds
// against the server's duration, and elapsedSeconds (time used so far) for
// test pages that time themselves by another duration setting.
function serialiseAttempt(session) {
  if (!session) return null;
  const now = new Date();
  const remaining = attemptClock.remainingSeconds(session, now.getTime());
  const total = Number.isFinite(Number(session.totalDurationSeconds))
    ? Number(session.totalDurationSeconds) : null;
  return {
    id: String(session._id),
    exerciseId: session.assessmentId,
    studentId: session.studentId,
    startedAt: session.startedAt || session.joinedAt,
    lastSubmittedAt: session.lastSubmittedAt || null,
    totalDurationSeconds: total,
    remainingSeconds: remaining,
    elapsedSeconds: attemptClock.elapsedSeconds(session, now.getTime()),
    // Legacy wall-clock fallback for old rows / clients that still read it.
    // Computed from remainingSeconds so it always agrees with the new model.
    serverExpiresAt: remaining != null ? new Date(now.getTime() + remaining * 1000) : null,
    status: session.status || 'active',
    terminationReason: session.terminationReason || null,
    currentQuestionId: session.currentQuestionId || null,
    submittedAt: session.submittedAt || null,
    resumeState: session.resumeState || 'active',
    resumeRequestedAt: session.resumeRequestedAt || null,
    resumeApprovedAt: session.resumeApprovedAt || null,
    // Tab switches this attempt has used (Security › Prevent Tab Switching),
    // counted by liveDashboardSocket.js `student:tab_switch` across reloads.
    // A reopened test page carries on from here instead of from 0.
    tabSwitchCount: Math.max(0, Math.floor(Number(session.tabSwitchCount) || 0)),
  };
}

async function loadPersistedAnswers({ userId, courseId, exerciseId, category, subcategory }) {
  const user = await User.findById(userId).select('courses').lean();
  if (!user || !Array.isArray(user.courses)) return [];
  const course = user.courses.find((c) => c.courseId && String(c.courseId) === String(courseId));
  if (!course || !course.answers || !course.answers[category]) return [];
  const map = course.answers[category];
  const key = (category === 'We_Do' || category === 'You_Do') ? subcategory : String(exerciseId);
  const list = (map instanceof Map ? map.get(key) : map[key]) || [];
  const exProgress = list.find((e) => e && String(e.exerciseId) === String(exerciseId));
  if (!exProgress || !Array.isArray(exProgress.questions)) return [];
  return exProgress.questions.map((q) => ({
    questionId: String(q.questionId),
    code: q.codeAnswer || q.code || '',
    language: q.language || '',
    othersFiles: Array.isArray(q.othersFiles) ? q.othersFiles : undefined,
    notionPages: Array.isArray(q.notionPages) ? q.notionPages : undefined,
    selectedProgrammingLanguage: q.selectedProgrammingLanguage || undefined,
    // An MCQ's mark is not told while the test runs (utils/mcqMarksHidden.js).
    ...(isMcqAnswer(q) ? { status: 'saved' } : {
      score: typeof q.score === 'number' ? q.score : undefined,
      status: q.status || 'attempted',
    }),
    submittedAt: q.submittedAt || null,
    attempts: q.attempts || 0,
  }));
}

// Fire-and-forget broadcast to the teacher room. Best-effort — a socket
// outage never blocks a lifecycle write.
function broadcastResumeStateChange(session, extra = {}) {
  try {
    const io = socketIO.getIO && socketIO.getIO();
    if (!io || !session) return;
    io.to(`assessment_${session.assessmentId}_teachers`).emit('dashboard:student_update', {
      studentId: session.studentId,
      resumeState: session.resumeState,
      resumeRequestedAt: session.resumeRequestedAt || null,
      resumeApprovedAt: session.resumeApprovedAt || null,
      attemptStatus: session.status || 'active',
      inProgress: !!session.inProgress,
      isOnline: !!session.isOnline,
      ...extra,
    });
    // Also nudge the student's own socket-room so their waiting screen
    // updates without polling. Convention: `assessment_<id>_student_<studentId>`.
    io.to(`assessment_${session.assessmentId}_student_${session.studentId}`).emit('attempt:resume_state', {
      resumeState: session.resumeState,
      resumeApprovedAt: session.resumeApprovedAt || null,
    });
  } catch { /* ignore */ }
}

// Live Dashboard Timer column: the attempt's started time + clock, sent the
// moment it starts, resumes or ends. Best-effort, like the broadcast above.
function broadcastTimer(session) {
  try {
    const io = socketIO.getIO && socketIO.getIO();
    if (!io || !session) return;
    io.to(`assessment_${session.assessmentId}_teachers`).emit('dashboard:student_update', {
      studentId: String(session.studentId),
      ...timerSnapshot(session, Date.now()),
    });
  } catch { /* ignore */ }
}

// ─── POST /courses/attempt/start ───────────────────────────────────────────
// Body: { exerciseId, courseId, nodeId, nodeType, subcategory, category?='You_Do',
//         totalQuestions?, durationMinutesHint? }
// Latest coordinator-unlock time on the student's answer record for this
// exercise (any subcategory bucket of the category), or null.
async function findUnlockedAt(userId, courseId, exerciseId, category) {
  try {
    const user = await User.findById(userId).select('courses').lean();
    const course = (user?.courses || []).find((c) => c?.courseId && c.courseId.toString() === String(courseId));
    const buckets = course?.answers?.[category] || {};
    let latest = null;
    for (const arr of Object.values(buckets)) {
      if (!Array.isArray(arr)) continue;
      for (const ex of arr) {
        if (!ex?.exerciseId || ex.exerciseId.toString() !== String(exerciseId)) continue;
        const at = ex.retestWindow?.unlockedAt ? new Date(ex.retestWindow.unlockedAt) : null;
        if (at && (!latest || at > latest)) latest = at;
      }
    }
    return latest;
  } catch {
    return null;
  }
}

exports.startAttempt = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const {
      exerciseId, courseId, nodeId, nodeType, subcategory,
      category = 'You_Do', totalQuestions = 0, durationMinutesHint,
    } = req.body || {};

    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId) return res.status(400).json({ success: false, message: 'exerciseId is required' });
    if (!courseId) return res.status(400).json({ success: false, message: 'courseId is required' });

    // A student can't start a You Do test before its start time by the
    // server's clock (staff can). See utils/youDoStartGate.js.
    const early = await enforceYouDoStartTime({ user: req.user, category, nodeId, nodeType, exerciseId });
    if (early) return res.status(early.status).json(early.body);

    const now = new Date();

    // ── Open on another system ──────────────────────────────────────────────
    // The test page claims the test for its system before it starts it
    // (utils/examDeviceLock.js); a start from any other system the student is
    // logged in on is refused here too, so the attempt and its clock are only
    // ever driven from one system. A page that sends no deviceId (opened
    // before this shipped) is let through.
    const deviceId = examDeviceLock.cleanId(req.body?.deviceId);
    if (deviceId && await examDeviceLock.isLockedUser(req.user)) {
      const holder = await examDeviceLock.examDeviceHolder({
        studentId: userId, exerciseId: String(exerciseId), deviceId, now,
      });
      if (holder) return res.status(409).json(examDeviceLock.lockedBody(holder, now));
    }

    let existing = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });

    // ── Retake after a coordinator Unlock ───────────────────────────────────
    // Unlock resets the student's answer record and stamps
    // `retestWindow.unlockedAt` on it. An attempt that ENDED before that
    // stamp is the old attempt: left in place, its terminal status would make
    // every retake write fail with `attempt_terminal` (and Finish never land).
    // Retire it so this Start opens a fresh attempt with a full timer. An
    // attempt that ended AFTER the unlock is the retake itself and stays final.
    if (existing && existing.status && existing.status !== 'active') {
      const endedAt = existing.submittedAt || existing.updatedAt;
      const unlockedAt = await findUnlockedAt(userId, courseId, exerciseId, category);
      if (unlockedAt && (!endedAt || unlockedAt > new Date(endedAt))) {
        await ExamSession.deleteOne({ _id: existing._id });
        existing = null;
      }
    }

    // ── Resume path ─────────────────────────────────────────────────────────
    // Where the test lives (utils/abandonedAttemptSweep.js reads it).
    const place = {
      courseId: String(courseId),
      nodeId: nodeId ? String(nodeId) : null,
      nodeType: nodeType ? String(nodeType) : null,
      category: String(category || 'You_Do'),
      subcategory: subcategory ? String(subcategory) : null,
    };

    if (existing) {
      // Late backfill for pre-existing rows.
      if (!existing.startedAt) existing.startedAt = existing.joinedAt || now;
      if (!existing.nodeId && place.nodeId) Object.assign(existing, place);
      if (!existing.status) existing.status = existing.submittedAt ? 'submitted' : 'active';
      if (existing.resumeState == null) existing.resumeState = 'active';
      // Backfill totalDurationSeconds from the exercise for older rows so the
      // elapsed-time model has something to compute against.
      if (!existing.totalDurationSeconds) {
        const mins = await resolveExerciseDuration({ exerciseId, nodeId, nodeType, subcategory, category });
        const fromHint = Number(durationMinutesHint);
        const useMins = mins || (Number.isFinite(fromHint) && fromHint > 0 && fromHint <= MAX_DURATION_MINUTES ? fromHint : null);
        if (useMins) existing.totalDurationSeconds = useMins * 60;
      }

      // ── Terminal ────────────────────────────────────────────────────────
      // Submitted / terminated attempts never re-enter the exam. Return the
      // record so the client renders the completed state.
      if (existing.status !== 'active') {
        await existing.save();
        return res.json({
          success: true,
          attempt: serialiseAttempt(existing),
          canResume: false,
          requiresApproval: false,
          serverNow: now,
        });
      }

      // ── Too late to come back ───────────────────────────────────────────
      // After the window closed, the attempt reopens for one test-length more
      // (utils/youDoWindowGate.js); a page open on it right now always gets in.
      // Refused without writing anything.
      const late = await enforceYouDoResumeTime({
        user: req.user, category, subcategory, nodeId, nodeType, exerciseId, courseId, session: existing,
      });
      if (late) return res.status(late.status).json(late.body);

      // ── Tab-switch allowance used up ────────────────────────────────────
      // The page did not end it (utils/attemptSecurityEnd.js): it ends now,
      // as a security termination, and is never reopened.
      if (securityEnd.tabLimitDue(existing, now.getTime())) {
        await existing.save();
        // retryFor 0: ended now, even when the judge of the code fails.
        const closed = await securityEnd.endTabLimitAttempt({
          assessmentId: existing.assessmentId, studentId: existing.studentId, now: now.getTime(), retryFor: 0,
        });
        const ended = closed || await ExamSession.findById(existing._id);
        return res.json({
          success: true,
          attempt: serialiseAttempt(ended || existing),
          canResume: false,
          requiresApproval: false,
          serverNow: now,
        });
      }

      // ── Resume ──────────────────────────────────────────────────────────
      // Closing and reopening the test resumes it straight away (2026-12-06),
      // with the time left when it was closed. No approval state keeps a
      // student out: not a gate a disconnect armed under the old flow
      // (sessions left in awaiting_approval), not a trainer's Reject — when
      // the list offers Start, Start works.
      const wasGated = existing.resumeState !== 'active';
      // How long the test was away (closed, offline, the system switched
      // off): its last heartbeat until now. The Activity log shows it.
      const lastBeatMs = existing.lastBeatAt ? new Date(existing.lastBeatAt).getTime() : NaN;
      const awaySeconds = Number.isFinite(lastBeatMs) ? Math.max(0, Math.floor((now.getTime() - lastBeatMs) / 1000)) : null;
      existing.resumeState = 'active';
      existing.isOnline = true;
      existing.lastActivityAt = now;
      existing.inProgress = true;
      // The previous page is gone: bank its stretch, start this one.
      attemptClock.openStretch(existing, now);
      await existing.save();
      if (wasGated) broadcastResumeStateChange(existing);
      broadcastTimer(existing);
      void activityLog.record({
        assessmentId: String(exerciseId), studentId: userId, courseId, type: 'attempt_resumed', at: now,
        seconds: awaySeconds,
        ...activityLog.systemOf(req),
      });
      return res.json({
        success: true,
        attempt: serialiseAttempt(existing),
        canResume: true,
        requiresApproval: false,
        serverNow: now,
      });
    }

    // ── First-time start ────────────────────────────────────────────────────
    // After the test's window has closed, only a student the trainer unlocked
    // starts it, inside their own start/end (utils/youDoWindowGate.js); an
    // attempt already running (resume, above) is never cut off here.
    const closed = await enforceYouDoEndTime({ user: req.user, category, subcategory, nodeId, nodeType, exerciseId, courseId });
    if (closed) return res.status(closed.status).json(closed.body);

    let durationMinutes = await resolveExerciseDuration({ exerciseId, nodeId, nodeType, subcategory, category });
    if (durationMinutes == null) {
      const hint = Number(durationMinutesHint);
      if (Number.isFinite(hint) && hint > 0 && hint <= MAX_DURATION_MINUTES) durationMinutes = hint;
    }
    const totalDurationSeconds = durationMinutes ? durationMinutes * 60 : null;

    const created = await ExamSession.create({
      assessmentId: String(exerciseId),
      studentId: userId,
      joinedAt: now,
      startedAt: now,
      totalDurationSeconds,
      // Legacy wall-clock field kept in sync only for old readers.
      serverExpiresAt: totalDurationSeconds ? new Date(now.getTime() + totalDurationSeconds * 1000) : null,
      status: 'active',
      resumeState: 'active',
      terminationReason: null,
      isOnline: true,
      lastActivityAt: now,
      totalQuestions: Number(totalQuestions) || 0,
      inProgress: true,
      // Clock: nothing used yet, the first stretch opens now.
      usedSeconds: 0,
      activeSince: now,
      lastBeatAt: now,
      ...place,
    });
    broadcastTimer(created);
    void activityLog.record({
      assessmentId: String(exerciseId), studentId: userId, courseId, type: 'attempt_started', at: now,
      ...activityLog.systemOf(req),
    });

    return res.json({
      success: true,
      attempt: serialiseAttempt(created),
      canResume: false,
      requiresApproval: false,
      serverNow: now,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      try {
        const winner = await ExamSession.findOne({
          assessmentId: String(req.body?.exerciseId || ''),
          studentId: String(req.user?._id || ''),
        });
        if (winner) {
          return res.json({
            success: true,
            attempt: serialiseAttempt(winner),
            canResume: winner.status === 'active',
            requiresApproval: false,
            serverNow: new Date(),
          });
        }
      } catch { /* fall through */ }
    }
    console.error('[attempt.start] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to start attempt' });
  }
};

// ─── GET /courses/attempt/state ────────────────────────────────────────────
exports.getAttemptState = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const { exerciseId, courseId, category = 'You_Do', subcategory } = req.query || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId) return res.status(400).json({ success: false, message: 'exerciseId is required' });

    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    // The caller's own start/end from a trainer's Unlock — the instructions
    // page opens Start inside it. Another user's request finds none.
    const retestWindow = await ownRetestWindow(userId, exerciseId, courseId);
    if (!session) {
      return res.json({
        success: true, attempt: null, savedAnswers: [], questionStatuses: [],
        canResume: false, requiresApproval: false, retestWindow, serverNow: new Date(),
      });
    }

    const activities = await StudentQuestionActivity.find({ examSessionId: session._id }).lean();
    const questionStatuses = activities.map((a) => ({
      questionId: String(a.questionId),
      status: a.status || 'pending',
      lastActivityAt: a.lastActivityAt || null,
      submittedAt: a.submittedAt || null,
      timeTakenSeconds: a.timeTakenSeconds || 0,
    }));

    let savedAnswers = [];
    if (courseId && subcategory) {
      savedAnswers = await loadPersistedAnswers({ userId, courseId, exerciseId, category, subcategory });
    }

    return res.json({
      success: true,
      attempt: serialiseAttempt(session),
      savedAnswers,
      questionStatuses,
      canResume: session.status === 'active',
      // No approval gate: attempt/start always lets an active attempt back in.
      requiresApproval: false,
      retestWindow,
      serverNow: new Date(),
    });
  } catch (err) {
    console.error('[attempt.state] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load attempt state' });
  }
};

// ─── GET /courses/attempt/open?exerciseIds=a,b,c ───────────────────────────
// The caller's attempts still under way among these tests, with their clock:
// the student's assessment list offers "Resume Assessment" for them on any
// computer (and, for one test-length, after the end time — the same rule as
// enforceYouDoResumeTime). Read-only; only the caller's own sessions.
const OPEN_LIST_MAX = 200;
exports.listOpenAttempts = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    const ids = [...new Set(String(req.query?.exerciseIds || '')
      .split(',').map((s) => s.trim()).filter(Boolean))].slice(0, OPEN_LIST_MAX);
    const now = new Date();
    const attempts = {};
    if (ids.length) {
      const sessions = await ExamSession.find({
        studentId: userId, assessmentId: { $in: ids }, status: 'active',
      }).select('assessmentId startedAt joinedAt totalDurationSeconds usedSeconds activeSince lastBeatAt lastSubmittedAt serverExpiresAt currentQuestionId tabLimitReachedAt').lean();
      for (const s of sessions) {
        // Its tab-switch allowance is used up: it is being ended, never resumed.
        if (s.tabLimitReachedAt) continue;
        const total = Number(s.totalDurationSeconds);
        attempts[String(s.assessmentId)] = {
          remainingSeconds: attemptClock.remainingSeconds(s, now.getTime()),
          elapsedSeconds: attemptClock.elapsedSeconds(s, now.getTime()),
          totalDurationSeconds: Number.isFinite(total) && total > 0 ? total : null,
          currentQuestionId: s.currentQuestionId || null,
          startedAt: s.startedAt || s.joinedAt || null,
          openNow: attemptClock.isOpenNow(s, now.getTime()),
        };
      }
    }
    return res.json({ success: true, attempts, serverNow: now });
  } catch (err) {
    console.error('[attempt.open] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load open attempts' });
  }
};

// ─── PATCH /courses/attempt/current-question ───────────────────────────────
exports.setCurrentQuestion = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const { exerciseId, questionId } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId || !questionId) {
      return res.status(400).json({ success: false, message: 'exerciseId and questionId are required' });
    }
    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    if (!session) return res.json({ success: true, ignored: 'no attempt' });
    if (session.status !== 'active') return res.json({ success: true, ignored: 'terminal' });
    session.currentQuestionId = String(questionId);
    session.lastActivityAt = new Date();
    // Moving between questions means the page is open: it counts as a beat.
    attemptClock.beat(session, session.lastActivityAt);
    await session.save();
    return res.json({ success: true });
  } catch (err) {
    console.error('[attempt.setCurrentQuestion] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to save current question' });
  }
};

// ─── PATCH /courses/attempt/heartbeat ──────────────────────────────────────
// Body: { exerciseId, closing? }. Sent by the open test page every 15 s and
// once more when it closes (keepalive). Keeps the clock running while the
// test is open; when the beats stop, the clock stops at the last one, so a
// reopened test resumes with the time it had left (utils/attemptClock.js).
exports.heartbeatAttempt = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const { exerciseId } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId) return res.status(400).json({ success: false, message: 'exerciseId is required' });
    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    if (!session) return res.json({ success: true, ignored: 'no attempt' });
    if (session.status !== 'active') {
      return res.json({
        success: true, ignored: 'terminal', attemptStatus: session.status,
        terminationReason: session.terminationReason || null,
      });
    }
    const now = new Date();
    // Offline before (the server paused the clock for it): this beat says the
    // page is back, usually seconds before its socket reconnects. Not the
    // last beat of a page closing (`leaving`), nor one that lands in the few
    // seconds before the server confirms a page gone (the clock still runs).
    const clockWasPaused = attemptClock.isPaused(session);
    const backFromOffline = session.isOnline === false && clockWasPaused && req.body?.leaving !== true;
    attemptClock.beat(session, now);
    session.lastActivityAt = now;
    await session.save();
    if (backFromOffline) {
      const io = socketIO.getIO && socketIO.getIO();
      if (io) {
        // Lazy: liveDashboardSocket loads at boot after the routes.
        await require('../../../utils/liveDashboardSocket')
          .markBackOnline(io, { assessmentId: String(exerciseId), studentId: userId, now, clockWasPaused, system: activityLog.systemOf(req) })
          .catch((e) => console.error('[attempt.heartbeat] back online:', e.message));
      }
    }
    return res.json({
      success: true,
      remainingSeconds: attemptClock.remainingSeconds(session, now.getTime()),
      elapsedSeconds: attemptClock.elapsedSeconds(session, now.getTime()),
      serverNow: now,
    });
  } catch (err) {
    console.error('[attempt.heartbeat] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record heartbeat' });
  }
};

// ─── POST /courses/attempt/submit ──────────────────────────────────────────
exports.finaliseAttempt = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const { exerciseId, terminationReason = 'submit', autoReason } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId) return res.status(400).json({ success: false, message: 'exerciseId is required' });

    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    if (!session) return res.status(404).json({ success: false, message: 'No attempt to submit' });

    if (session.status !== 'active') {
      return res.json({ success: true, attempt: serialiseAttempt(session), alreadyFinal: true });
    }

    const now = new Date();
    // Bank the open stretch: usedSeconds = the time the attempt took.
    attemptClock.closeStretch(session, now.getTime());
    session.status = 'submitted';
    session.terminationReason = terminationReason === 'timer' ? 'timer'
      : terminationReason === 'security' ? 'security'
      : 'submit';
    // A security limit ended it: the page hands the test in the same way as at
    // time-up, only its reason tells them apart. Kept on the attempt for the
    // Live Dashboard's Terminated list. A page that sent no reason here filed
    // it with the answers just before.
    if (session.terminationReason !== 'submit') {
      const why = typeof autoReason === 'string' && autoReason.trim()
        ? autoReason.trim()
        : await recordReason({ User, studentId: userId, exerciseId, session });
      session.misuseEnd = misuseEndOf({ session, reason: why, security: session.terminationReason === 'security', now: now.getTime() });
      if (session.misuseEnd) session.terminationReason = 'security';
    }
    session.submittedAt = now;
    session.inProgress = false;
    session.lastActivityAt = now;
    // Stamp lastSubmittedAt here too so the frozen-clock computation shows
    // the final elapsed time correctly (matching the "assessment start →
    // final submit" duration the student saw).
    session.lastSubmittedAt = now;
    await session.save();
    broadcastTimer(session);
    // `autoReason`: what ended it on its own (time up, a security limit).
    void activityLog.record({
      assessmentId: session.assessmentId, studentId: userId, courseId: session.courseId,
      type: 'test_finished', at: now,
      detail: session.terminationReason === 'submit'
        ? ''
        : (typeof autoReason === 'string' && autoReason.trim() ? autoReason.trim() : 'Submitted automatically'),
      ...activityLog.systemOf(req),
    });

    // Tell the trainer pages (Live Dashboard, Manage Users) at once. Every
    // test page submits through here, but only some also send the socket
    // "student:submitted" — the Programming, DB-query and frontend editors
    // don't — so without this their submits showed only after a refresh.
    // Same shape as liveDashboardSocket's student:submitted broadcast.
    try {
      const io = socketIO.getIO && socketIO.getIO();
      const begun = session.joinedAt || session.startedAt;
      const sec = begun ? Math.round((now.getTime() - new Date(begun).getTime()) / 1000) : NaN;
      io.to(`assessment_${session.assessmentId}_teachers`).emit('dashboard:student_update', {
        studentId: session.studentId,
        inProgress: false,
        submitted: true,
        attemptStatus: 'submitted',
        terminationReason: session.terminationReason,
        misuseEnd: session.misuseEnd || null,
        durationSeconds: Number.isFinite(sec) && sec >= 0 ? sec : null,
      });
    } catch (e) {
      console.error('[attempt.finalise] broadcast failed:', e && e.message ? e.message : e);
    }

    return res.json({ success: true, attempt: serialiseAttempt(session), alreadyFinal: false });
  } catch (err) {
    console.error('[attempt.finalise] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit attempt' });
  }
};

// ─── POST /courses/attempt/restart-mock ────────────────────────────────────
// Mock (and practice) tests don't lock: after an attempt the student can take
// a fresh one ("Retest") while attempts remain — the Attempt limit's count,
// or one attempt when the limit is off (2026-12-06; it used to be unlimited).
// Refused with 403 `attempts_used` after that. This clears the CALLER's own
// previous attempt — answers, counters, lock, saved drafts and the exam
// session — the way a coordinator unlock does (retest.js), except that the
// retake starts blank and a Final test is refused. The test type is read from
// the stored exercise, never from the request.
// Body: { exerciseId, courseId, nodeId, nodeType, subcategory, category?='You_Do' }
//   nodeId / nodeType — the node the exercise is STORED on.
exports.restartMockAttempt = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const {
      exerciseId, courseId, nodeId, nodeType, subcategory, category = 'You_Do',
    } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId || !courseId || !nodeId || !nodeType || !subcategory) {
      return res.status(400).json({
        success: false,
        message: 'exerciseId, courseId, nodeId, nodeType and subcategory are required',
      });
    }
    if (category !== 'You_Do') {
      return res.status(400).json({ success: false, message: 'Only You Do tests can be retaken' });
    }

    const exercise = await findExerciseOnNode({ exerciseId, nodeId, nodeType, subcategory, category, anyBucket: true });
    if (!exercise) return res.status(404).json({ success: false, message: 'Assessment not found' });
    const testType = String(exercise?.exerciseInformation?.testType || 'mock').toLowerCase();
    if (testType === 'final') {
      return res.status(403).json({ success: false, message: 'A final test cannot be retaken.' });
    }

    // An attempt still running is resumed, not thrown away.
    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    if (session && (session.status || 'active') === 'active') {
      return res.status(409).json({
        success: false,
        code: 'attempt_active',
        message: 'You have an attempt in progress. Continue it from Start.',
      });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: 'Student not found' });
    const courseIndex = (user.courses || []).findIndex(
      (c) => c.courseId && c.courseId.toString() === String(courseId)
    );
    if (courseIndex === -1) {
      return res.status(404).json({ success: false, message: 'You are not enrolled in this course' });
    }

    // Reset the bucket that actually holds this exercise (the label and the
    // key can differ, e.g. "Assesment" / "assesment" — see retest.js).
    const categoryMap = user.courses[courseIndex]?.answers?.[category];
    if (categoryMap && typeof categoryMap.entries === 'function') {
      let best = null;
      for (const [key, arr] of categoryMap.entries()) {
        if (!Array.isArray(arr)) continue;
        const ex = arr.find((e) => e?.exerciseId && e.exerciseId.toString() === String(exerciseId));
        if (ex && (!best || (ex.questions || []).length > best.count)) {
          best = { key, count: (ex.questions || []).length };
        }
      }
      if (best) {
        let list = categoryMap.get(best.key) || [];
        if (list.toObject) list = list.toObject();
        const idx = list.findIndex((e) => e?.exerciseId && e.exerciseId.toString() === String(exerciseId));
        if (idx > -1) {
          const entry = list[idx];
          // Attempts used = the ones Retest already cleared + this finished one.
          const allowed = attemptsAllowedOf(exercise);
          const used = Math.max(0, Number(entry.retakesTaken) || 0) + 1;
          if (used >= allowed) {
            return res.status(403).json({
              success: false,
              code: 'attempts_used',
              allowed,
              used,
              message: allowed === 1
                ? 'This test allows one attempt, and you have taken it.'
                : `You have used all ${allowed} attempts of this test.`,
            });
          }
          entry.retakesTaken = used;
          entry.questions = [];
          entry.testSubmissions = 0;
          entry.userAttempts = 0;
          entry.status = 'in-progress';
          entry.isLocked = false;
          entry.lastTestSubmittedAt = null;
          entry.lateSubmission = false;
          entry.submitType = null;
          entry.autoSubmitReason = null;
          categoryMap.set(best.key, list);
          user.markModified(`courses.${courseIndex}.answers.${category}`);
          await user.save();
        }
      }
    }

    // The previous attempt's session would refuse every write of the retake
    // (attempt_terminal); its activity rows would inflate the live dashboard;
    // its drafts would reopen the old code. All three go.
    if (session) {
      try {
        await StudentQuestionActivity.deleteMany({ examSessionId: session._id });
        await ExamSession.deleteOne({ _id: session._id });
      } catch (e) {
        console.error('[attempt.restartMock] session cleanup failed:', e.message);
      }
    }
    try {
      await QuestionDraft.deleteMany({ userId: req.user._id, exerciseId: String(exerciseId) });
    } catch (e) {
      console.error('[attempt.restartMock] draft cleanup failed:', e.message);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('[attempt.restartMock] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to restart the test' });
  }
};

// ─── POST /courses/attempt/request-resume ──────────────────────────────────
// Student asks the trainer for permission to resume. Idempotent: if the
// student is already in `awaiting_approval` this is a no-op. Once approved
// or the attempt has terminated, the endpoint refuses.
exports.requestResume = async (req, res) => {
  try {
    const userId = String(req.user?._id || '');
    const { exerciseId } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId) return res.status(400).json({ success: false, message: 'exerciseId is required' });

    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: userId });
    if (!session) return res.status(404).json({ success: false, message: 'No attempt to resume' });
    if (session.status !== 'active') {
      return res.status(410).json({
        success: false,
        message: 'Attempt is already complete',
        attemptStatus: session.status,
      });
    }
    if (session.resumeState === 'approved_for_resume') {
      // Already approved — student can just proceed.
      return res.json({ success: true, attempt: serialiseAttempt(session), alreadyApproved: true });
    }

    session.resumeState = 'awaiting_approval';
    session.resumeRequestedAt = new Date();
    session.resumeApprovedAt = null;
    session.resumeApprovedBy = null;
    await session.save();
    broadcastResumeStateChange(session);

    return res.json({ success: true, attempt: serialiseAttempt(session) });
  } catch (err) {
    console.error('[attempt.requestResume] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to request resume' });
  }
};

// ─── POST /courses/attempt/approve-resume ──────────────────────────────────
// Trainer/admin action. Body: { exerciseId, studentId }.
// Flips `resumeState` to `approved_for_resume`. Broadcasts to the student's
// waiting screen. The next /start from that student consumes the approval.
exports.approveResume = async (req, res) => {
  try {
    const approverId = String(req.user?._id || '');
    const { exerciseId, studentId } = req.body || {};
    if (!approverId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId || !studentId) {
      return res.status(400).json({ success: false, message: 'exerciseId and studentId are required' });
    }

    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: String(studentId) });
    if (!session) return res.status(404).json({ success: false, message: 'No attempt found' });
    if (session.status !== 'active') {
      return res.status(410).json({ success: false, message: 'Attempt is already complete' });
    }
    // Approving anything other than an in-flight request is fine — trainer
    // can pre-approve, or approve a rejected request retroactively.
    session.resumeState = 'approved_for_resume';
    session.resumeApprovedAt = new Date();
    session.resumeApprovedBy = approverId;
    await session.save();
    broadcastResumeStateChange(session);

    return res.json({ success: true, attempt: serialiseAttempt(session) });
  } catch (err) {
    console.error('[attempt.approveResume] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to approve resume' });
  }
};

// ─── POST /courses/attempt/reject-resume ───────────────────────────────────
// Trainer/admin action. Body: { exerciseId, studentId, terminate?: boolean }.
// Default flips `resumeState = 'rejected'` (student can re-request later).
// `terminate: true` also flips the attempt to `status='terminated'` with
// reason 'security' — the student can no longer resume ever.
exports.rejectResume = async (req, res) => {
  try {
    const approverId = String(req.user?._id || '');
    const { exerciseId, studentId, terminate = false } = req.body || {};
    if (!approverId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    if (!exerciseId || !studentId) {
      return res.status(400).json({ success: false, message: 'exerciseId and studentId are required' });
    }

    const session = await ExamSession.findOne({ assessmentId: String(exerciseId), studentId: String(studentId) });
    if (!session) return res.status(404).json({ success: false, message: 'No attempt found' });

    session.resumeState = 'rejected';
    session.resumeApprovedAt = null;
    session.resumeApprovedBy = approverId;
    if (terminate) {
      const now = new Date();
      attemptClock.closeStretch(session, now.getTime());
      session.status = 'terminated';
      session.terminationReason = 'security';
      session.submittedAt = now;
      session.inProgress = false;
      session.isOnline = false;
      session.lastActivityAt = now;
    }
    await session.save();
    broadcastResumeStateChange(session);

    return res.json({ success: true, attempt: serialiseAttempt(session), terminated: !!terminate });
  } catch (err) {
    console.error('[attempt.rejectResume] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reject resume' });
  }
};

// Arms the permission gate for a student who went offline. No longer called
// (2026-12-06): closing and reopening a test resumes it without approval, so
// liveDashboardSocket.js stopped arming the gate on disconnect. Kept for any
// caller that still wants the old behaviour.
exports.armResumeGateOnDisconnect = async (assessmentId, studentId) => {
  try {
    const session = await ExamSession.findOne({ assessmentId: String(assessmentId), studentId: String(studentId) });
    if (!session) return;
    if (session.status !== 'active') return;
    if (session.resumeState === 'awaiting_approval' || session.resumeState === 'approved_for_resume') return;
    session.resumeState = 'awaiting_approval';
    session.resumeRequestedAt = null;
    session.resumeApprovedAt = null;
    session.resumeApprovedBy = null;
    await session.save();
    broadcastResumeStateChange(session);
  } catch (err) {
    console.error('[attempt.armResumeGateOnDisconnect] error:', err);
  }
};

// Also exported: the socket layer's per-question submit hook calls this to
// stamp lastSubmittedAt on the session (drives the elapsed-time clock).
exports.stampLastSubmittedAt = async (assessmentId, studentId, when = new Date()) => {
  try {
    await ExamSession.updateOne(
      { assessmentId: String(assessmentId), studentId: String(studentId) },
      { $set: { lastSubmittedAt: when, lastActivityAt: when } },
    );
  } catch (err) {
    console.error('[attempt.stampLastSubmittedAt] error:', err);
  }
};

// ─── Is this test over for the student? ────────────────────────────────────
// Read before a test page opens (examDeviceLockController: device-claim and
// device-locks), so a test handed in on one system says "already submitted"
// on every other one instead of opening — by the rule the student's
// assessment list uses (client assessments.tsx, getTestSubmissions and
// limitReached), so the page never disagrees with the list:
//   • the attempt was handed in or ended (ExamSession submitted / terminated;
//     /start never reopens it);
//   • the answer record says handed in (testSubmissions, or status completed /
//     submitted / solved / terminated);
//   • a question of it was submitted: the list then shows "Submitted" with no
//     Resume. `handedIn: false` on the answer, so the caller can let the same
//     tab that had the test open carry on after a reload mid-test.
// A Mock test is over once handed in (its Retest resets the record first); a
// Final once its attempts are used. A coordinator Unlock (retestWindow.
// unlockedAt) makes everything before it not count. You Do only — never
// Practice, which works like a We Do assignment (submit again any time).
// Returns null (the test can open) or { reason: 'submitted' | 'ended',
// handedIn, mock, message }. Never throws: an error is null.
const SUBMITTED_QUESTION = new Set(['solved', 'submitted', 'evaluated', 'completed']);
const HANDED_IN_STATUS = new Set(['completed', 'submitted', 'solved', 'terminated']);
const ASSESSMENT_KEYS = new Set(['assessment', 'assessments', 'assesment', 'assesments']);
const subKey = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, '_');
const isYouDo = (v) => /^you[\s_-]?do$/i.test(String(v || ''));

// The student's You Do answer record for the test (the course named first),
// and the bucket holding it; `weDo` when it sits under We Do instead.
function findYouDoEntry(userDoc, exerciseId, courseId) {
  const target = String(exerciseId);
  const courses = (userDoc?.courses || []).filter((c) => c && c.courseId);
  const ordered = courseId
    ? [...courses.filter((c) => String(c.courseId) === String(courseId)), ...courses.filter((c) => String(c.courseId) !== String(courseId))]
    : courses;
  let weDo = false;
  for (const course of ordered) {
    for (const cat of ['You_Do', 'We_Do']) {
      const buckets = course?.answers?.[cat];
      if (!buckets) continue;
      const pairs = typeof buckets.entries === 'function' ? Array.from(buckets.entries()) : Object.entries(buckets);
      for (const [bucketKey, arr] of pairs) {
        if (!Array.isArray(arr)) continue;
        const entry = arr.find((e) => e?.exerciseId && String(e.exerciseId) === target);
        if (!entry) continue;
        if (cat === 'You_Do') return { entry, bucketKey, courseId: String(course.courseId) };
        weDo = true;
      }
    }
  }
  return { entry: null, bucketKey: null, courseId: null, weDo };
}

function doneMessage(reason, mock) {
  if (reason === 'ended') {
    return mock
      ? 'This attempt has ended. Take the mock test again with Retest on the assessment list.'
      : 'This test has ended for you.';
  }
  return mock
    ? 'You have already submitted this mock test. Take it again with Retest on the assessment list.'
    : 'You have already submitted this test.';
}

async function testDoneFor({ userId, exerciseId, courseId, nodeId, nodeType, subcategory, category, userDoc } = {}) {
  try {
    if (!userId || !exerciseId) return null;
    if (category && !isYouDo(category)) return null;
    const [session, user] = await Promise.all([
      ExamSession.findOne({ assessmentId: String(exerciseId), studentId: String(userId) }).lean(),
      userDoc ? Promise.resolve(userDoc) : User.findById(userId).select('courses').lean(),
    ]);
    const found = findYouDoEntry(user, exerciseId, courseId);
    // Not a You Do test of this student's: nothing to say (We Do, or a test
    // never opened).
    if (!found.entry && (found.weDo || !session || (session.category && !isYouDo(session.category)))) return null;
    const bucket = subcategory || session?.subcategory || found.bucketKey || '';
    if (subKey(bucket) === 'practice') return null;

    const entry = found.entry;
    const unlockedAt = entry?.retestWindow?.unlockedAt ? new Date(entry.retestWindow.unlockedAt) : null;

    // The exercise: whether it is a Mock, and how many attempts a Final has.
    const place = {
      nodeId: nodeId || session?.nodeId || null,
      nodeType: nodeType || session?.nodeType || null,
      subcategory: bucket,
    };
    let exercisePromise = null;
    const exercise = () => {
      if (!exercisePromise) {
        exercisePromise = place.nodeId && place.nodeType && place.subcategory
          ? findExerciseOnNode({ exerciseId, ...place, category: 'You_Do', anyBucket: true }).catch(() => null)
          : Promise.resolve(null);
      }
      return exercisePromise;
    };
    const isMock = async () => {
      const ex = await exercise();
      return ASSESSMENT_KEYS.has(subKey(bucket)) && String(ex?.exerciseInformation?.testType || '').toLowerCase() !== 'final';
    };

    // 1. The attempt itself is closed, and no Unlock came after it.
    if (session && session.status && session.status !== 'active') {
      const endedAt = session.submittedAt || session.updatedAt || null;
      const retaken = unlockedAt && (!endedAt || unlockedAt > new Date(endedAt));
      if (!retaken) {
        const reason = session.status === 'terminated' && session.terminationReason !== 'timer' && session.terminationReason !== 'submit'
          ? 'ended' : 'submitted';
        const mock = await isMock();
        return { reason, handedIn: true, mock, message: doneMessage(reason, mock) };
      }
    }
    if (!entry) return null;

    // 2. The answer record (an Unlock resets its counters and status).
    const counter = Math.max(0, Number(entry.testSubmissions) || 0);
    const status = String(entry.status || '').toLowerCase();
    const handedIn = counter > 0 || HANDED_IN_STATUS.has(status);
    const questionSubmitted = !handedIn && (entry.questions || []).some((q) => {
      if (!SUBMITTED_QUESTION.has(String(q?.status || '').toLowerCase())) return false;
      if (!unlockedAt) return true;
      const at = new Date(q?.submittedAt || q?.updatedAt || 0);
      return at > unlockedAt;
    });
    if (!handedIn && !questionSubmitted) return null;

    const mock = await isMock();
    const submissions = handedIn ? Math.max(1, counter) : 1;
    // A Final is over once its attempts are used (one with the limit off).
    if (!mock && submissions < attemptsAllowedOf(await exercise())) return null;
    const reason = status === 'terminated' ? 'ended' : 'submitted';
    return { reason, handedIn, mock, message: doneMessage(reason, mock) };
  } catch (err) {
    console.error('[attempt.testDoneFor] error:', err);
    return null;
  }
}
exports.testDoneFor = testDoneFor;
