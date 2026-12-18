// ─── One system per test: endpoints ────────────────────────────────────────
// The contract is in utils/examDeviceLock.js.
//
//   POST /courses/attempt/device-claim    { exerciseId, deviceId, deviceLabel }
//        The test page, before it opens the test and every 20 s while open.
//        200 { success, enforced } · 409 { code: 'open_on_another_system', … }
//   POST /courses/attempt/device-release  { exerciseId, deviceId }
//        The test page closing normally — frees the test at once.
//   GET  /courses/attempt/device-locks    ?exerciseIds=a,b&deviceId=…
//        The caller's tests open on ANOTHER system right now.

const {
  cleanId, lockedBody, claimExamDevice, releaseExamDevice, examsOpenElsewhere, isLockedUser,
} = require('../../../utils/examDeviceLock');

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
    const result = await claimExamDevice({
      studentId, exerciseId, deviceId, deviceLabel: req.body?.deviceLabel, now,
    });
    if (!result.ok) return res.status(409).json(lockedBody(result.holder, now));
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
    if (!deviceId || !(await isLockedUser(req.user))) return res.json({ success: true, openElsewhere: [] });
    const openElsewhere = await examsOpenElsewhere({ studentId, exerciseIds, deviceId });
    return res.json({ success: true, openElsewhere });
  } catch (err) {
    console.error('[attempt.device-locks] error:', err);
    return res.status(500).json({ success: false, message: 'Failed to read the test locks' });
  }
};
