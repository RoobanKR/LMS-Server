// ─── One system per test ───────────────────────────────────────────────────
// A student's test (We Do or You Do: assessment, practice, practical) can be
// open on ONE system at a time. The first system to open it claims it; while
// that page is open it re-claims every 20 s, and any other system the same
// student logs in on is refused (`open_on_another_system`) — its test page
// shows a blocked screen instead of the test.
//
// The claim lapses one minute after the holding page last checked in, so a
// student whose system shut down (power cut, crash, browser closed) carries
// on elsewhere with the same attempt. A page that closes normally releases
// at once. The holder that lost its claim is refused on its next check-in,
// so the test is never open on two systems together.
//
// Staff are never locked (a trainer previewing a test, a coordinator).

const ExamDeviceLock = require('../models/Courses/moduleStructure/ExamDeviceLockModel');
const { isStaffUser } = require('./youDoStartGate');

const LOCK_STALE_MS = 60 * 1000;
const LOCKED_CODE = 'open_on_another_system';

const cleanId = (value, max = 100) => {
  const s = String(value ?? '').trim();
  return s && s.length <= max ? s : '';
};
const cleanLabel = (value) => String(value ?? '').trim().slice(0, 80);

const isFresh = (lock, now) =>
  !!lock && new Date(lock.lastSeenAt).getTime() > now.getTime() - LOCK_STALE_MS;

const secondsUntilFree = (lock, now) =>
  Math.max(1, Math.ceil((new Date(lock.lastSeenAt).getTime() + LOCK_STALE_MS - now.getTime()) / 1000));

/** The body every refusal sends. */
function lockedBody(holder, now = new Date()) {
  return {
    success: false,
    code: LOCKED_CODE,
    message: 'This test is already open on another system. Close it there to continue here.',
    deviceLabel: holder?.deviceLabel || '',
    lastSeenAt: holder?.lastSeenAt || null,
    retryAfterSeconds: holder ? secondsUntilFree(holder, now) : null,
  };
}

/**
 * Claim (or keep) the test for this system. `{ ok: true }`, or
 * `{ ok: false, holder }` while another system has it open.
 */
async function claimExamDevice({ studentId, exerciseId, deviceId, deviceLabel = '', now = new Date() }) {
  const staleBefore = new Date(now.getTime() - LOCK_STALE_MS);
  // Ours already, or free (never claimed / lapsed / released).
  const filter = { studentId, exerciseId, $or: [{ deviceId }, { lastSeenAt: { $lte: staleBefore } }] };
  const update = { $set: { deviceId, deviceLabel: cleanLabel(deviceLabel), lastSeenAt: now } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const lock = await ExamDeviceLock.findOneAndUpdate(filter, update, { upsert: true, new: true });
      return { ok: true, lock };
    } catch (err) {
      // The filter missed an existing record, so the upsert hit the unique
      // index: someone else holds it — unless two tabs of THIS system raced
      // or the holder lapsed in between, which the second try settles.
      if (!err || err.code !== 11000) throw err;
      const holder = await ExamDeviceLock.findOne({ studentId, exerciseId }).lean();
      if (holder && holder.deviceId !== deviceId && isFresh(holder, now)) return { ok: false, holder };
    }
  }
  const holder = await ExamDeviceLock.findOne({ studentId, exerciseId }).lean();
  return holder && holder.deviceId !== deviceId && isFresh(holder, now)
    ? { ok: false, holder }
    : { ok: true, lock: holder };
}

/** The page closed normally: free the test at once (only this system's claim). */
async function releaseExamDevice({ studentId, exerciseId, deviceId }) {
  await ExamDeviceLock.updateOne({ studentId, exerciseId, deviceId }, { $set: { lastSeenAt: new Date(0) } });
}

/** The other system holding this test right now, or null. */
async function examDeviceHolder({ studentId, exerciseId, deviceId, now = new Date() }) {
  const lock = await ExamDeviceLock.findOne({ studentId, exerciseId }).lean();
  return lock && lock.deviceId !== deviceId && isFresh(lock, now) ? lock : null;
}

/** Of `exerciseIds`, the ones open on another system right now. */
async function examsOpenElsewhere({ studentId, exerciseIds, deviceId, now = new Date() }) {
  if (!exerciseIds.length) return [];
  const locks = await ExamDeviceLock.find({
    studentId,
    exerciseId: { $in: exerciseIds },
    deviceId: { $ne: deviceId },
    lastSeenAt: { $gt: new Date(now.getTime() - LOCK_STALE_MS) },
  }).lean();
  return locks.map((lock) => ({
    exerciseId: lock.exerciseId,
    deviceLabel: lock.deviceLabel || '',
    lastSeenAt: lock.lastSeenAt,
    retryAfterSeconds: secondsUntilFree(lock, now),
  }));
}

/** Students are locked; staff never are. */
async function isLockedUser(user) {
  return !!user && !(await isStaffUser(user));
}

module.exports = {
  LOCK_STALE_MS,
  LOCKED_CODE,
  cleanId,
  lockedBody,
  claimExamDevice,
  releaseExamDevice,
  examDeviceHolder,
  examsOpenElsewhere,
  isLockedUser,
};
