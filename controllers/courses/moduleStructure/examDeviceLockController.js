// ─── One system per test: endpoints ────────────────────────────────────────
// The contract is in utils/examDeviceLock.js.
//
//   POST /courses/attempt/device-claim    { exerciseId, deviceId, deviceLabel,
//        first?, continuing?, courseId?, category?, subcategory?, nodeId?, nodeType? }
//        The test page, before it opens the test (`first`) and every 15 s
//        while open. 200 { success, enforced }
//        409 { code: 'open_on_another_system', … } — open on another system
//        409 { code: 'already_submitted' | 'test_ended', reason, mock, message }
//            — `first` only: the test is over for this student (handed in on
//            any system), so it does not open at all.
//   POST /courses/attempt/device-release  { exerciseId, deviceId }
//        The test page closing normally — frees the test at once.
//   GET  /courses/attempt/device-locks    ?exerciseIds=a,b&deviceId=…&withDone=1
//        The caller's tests open on ANOTHER system right now; with withDone,
//        also which of them are over (`done`, at most 20 tests read).

const {
  cleanId, lockedBody, claimExamDevice, releaseExamDevice, examsOpenElsewhere, examDeviceHolder, isLockedUser,
} = require('../../../utils/examDeviceLock');

// Loaded on first use: the attempt controller reads the node models when it
// loads, so it must come after the app has registered them.
const testDoneFor = (args) => require('./attemptController').testDoneFor(args);
const activityLog = require('../../../utils/assessmentActivityLog');
const DONE_LIST_MAX = 20;
const doneBody = (done) => ({
  success: false,
  code: done.reason === 'ended' ? 'test_ended' : 'already_submitted',
  reason: done.reason,
  mock: !!done.mock,
  message: done.message,
});
const contextOf = (src = {}) => ({
  courseId: cleanId(src.courseId) || null,
  category: cleanId(src.category) || null,
  subcategory: typeof src.subcategory === 'string' ? src.subcategory.slice(0, 100) : null,
  nodeId: cleanId(src.nodeId) || null,
  nodeType: cleanId(src.nodeType) || null,
});

exports.claimExamDevice = async (req, res) => {
  try {
    const studentId = String(req.user?._id || '');
    if (!studentId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    const exerciseId = cleanId(req.body?.exerciseId);
    const deviceId = cleanId(req.body?.deviceId);
    if (!exerciseId || !deviceId) {
      return res.status(400).json({ success: false, message: 'exerciseId and deviceId are required' });
    }
    if (!(await isLockedUser(req.user))) return res.json({ success: true, enforced: false });

    const now = new Date();

    // ── Already over? (before the test opens only) ──────────────────────────
    // A test handed in on any system never opens again — not here, not on
    // another system (attemptController.testDoneFor, the student's list's
    // rule). Only a question submitted, the test not handed in: the tab that
    // had it open carries on after a reload (`continuing`); while another
    // system still has it open, that system is named instead.
    if (req.body?.first === true || req.body?.first === 'true') {
      const done = await testDoneFor({ userId: studentId, exerciseId, ...contextOf(req.body) });
      if (done && done.handedIn) return res.status(409).json(doneBody(done));
      const continuing = req.body?.continuing === true || req.body?.continuing === 'true';
      if (done && !continuing) {
        const holder = await examDeviceHolder({ studentId, exerciseId, deviceId, now });
        if (holder) {
          void activityLog.record({
            assessmentId: exerciseId, studentId, courseId: contextOf(req.body).courseId,
            type: 'blocked_other_system', at: now,
            detail: holder.deviceLabel ? `Open on ${String(holder.deviceLabel)}` : '',
            // The system that was refused (not the one holding the test).
            ...activityLog.systemOf(req), deviceLabel: req.body?.deviceLabel || undefined,
          });
        }
        return res.status(409).json(holder ? lockedBody(holder, now) : doneBody(done));
      }
    }

    const result = await claimExamDevice({
      studentId, exerciseId, deviceId, deviceLabel: req.body?.deviceLabel, now,
    });
    if (!result.ok) {
      // Opening the test here was refused: the Activity log says so (not each
      // renewal of an open page).
      if (req.body?.first === true || req.body?.first === 'true') {
        void activityLog.record({
          assessmentId: exerciseId, studentId, courseId: contextOf(req.body).courseId,
          type: 'blocked_other_system', at: now,
          detail: result.holder && result.holder.deviceLabel ? `Open on ${String(result.holder.deviceLabel)}` : '',
          ...activityLog.systemOf(req), deviceLabel: req.body?.deviceLabel || undefined,
        });
      }
      return res.status(409).json(lockedBody(result.holder, now));
    }
    return res.json({ success: true, enforced: true, serverNow: now });
  } catch (err) {
    console.error('[attempt.device-claim] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to claim the test for this system' });
  }
};

exports.releaseExamDevice = async (req, res) => {
  try {
    const studentId = String(req.user?._id || '');
    if (!studentId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    const exerciseId = cleanId(req.body?.exerciseId);
    const deviceId = cleanId(req.body?.deviceId);
    if (!exerciseId || !deviceId) {
      return res.status(400).json({ success: false, message: 'exerciseId and deviceId are required' });
    }
    await releaseExamDevice({ studentId, exerciseId, deviceId });
    return res.json({ success: true });
  } catch (err) {
    console.error('[attempt.device-release] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to release the test' });
  }
};

exports.listExamDeviceLocks = async (req, res) => {
  try {
    const studentId = String(req.user?._id || '');
    if (!studentId) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    const deviceId = cleanId(req.query?.deviceId);
    const exerciseIds = String(req.query?.exerciseIds || '')
      .split(',')
      .map((id) => cleanId(id))
      .filter(Boolean)
      .slice(0, 200);
    if (!deviceId || !(await isLockedUser(req.user))) return res.json({ success: true, openElsewhere: [], done: [] });
    const openElsewhere = await examsOpenElsewhere({ studentId, exerciseIds, deviceId });
    // Instructions pages: a test already over says so instead of offering Start.
    const done = [];
    if (req.query?.withDone === '1' || req.query?.withDone === 'true') {
      const User = require('../../../models/UserModel');
      const userDoc = await User.findById(studentId).select('courses').lean();
      for (const exerciseId of exerciseIds.slice(0, DONE_LIST_MAX)) {
        const d = await testDoneFor({ userId: studentId, exerciseId, userDoc });
        if (d) done.push({ exerciseId, ...doneBody(d), handedIn: !!d.handedIn });
      }
    }
    return res.json({ success: true, openElsewhere, done });
  } catch (err) {
    console.error('[attempt.device-locks] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to read the test locks' });
  }
};
