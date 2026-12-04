// You Do tests open at their start time by THIS SERVER's clock. Before it, a
// student can neither start the test (POST /courses/attempt/start) nor save
// an answer to it (/courses/answers/submit, /submit-multiple-files), whatever
// their computer's clock says. Staff (trainers, admins, ...) may still try a
// test early.
//
// Like the late-submission and attempt-limit checks, it reads the test from
// the node it is stored on and fails open: a test it cannot find, one without
// a start time, or a lookup error never blocks anyone.

const mongoose = require('mongoose');
const Role = require('../models/RoleModel');
const { mergeSectionAcrossBatches } = require('./pedagogyScope');
const { isStudentUser } = require('./batchResources');

const NODE_MODELS = ['Module1', 'SubModule1', 'Topic1', 'SubTopic1'];
// Pages send the node type as "topic" or "topics" (some send none, or the
// question type), so it only decides which collection is tried first.
const MODEL_BY_TYPE = { module: 'Module1', submodule: 'SubModule1', topic: 'Topic1', subtopic: 'SubTopic1' };

/**
 * Every copy of You Do test `exerciseId` stored on node `nodeId` (the shared
 * one and each batch's), or [] when the node doesn't hold it.
 */
async function findYouDoExercises({ nodeId, nodeType, exerciseId }) {
  if (!exerciseId || !nodeId || !mongoose.isValidObjectId(String(nodeId))) return [];
  const first = MODEL_BY_TYPE[String(nodeType || '').toLowerCase().replace(/s$/, '')];
  const order = first ? [first, ...NODE_MODELS.filter((m) => m !== first)] : NODE_MODELS;
  const target = String(exerciseId);
  for (const name of order) {
    const doc = await mongoose.model(name).findById(nodeId).select('pedagogy.You_Do batchPedagogy').lean();
    if (!doc) continue;
    const copies = [];
    for (const [, list] of mergeSectionAcrossBatches(doc, 'You_Do')) {
      if (Array.isArray(list)) copies.push(...list.filter((e) => e && String(e._id) === target));
    }
    return copies; // the node exists; ids are unique across the collections
  }
  return [];
}

/**
 * When the test opens: the earliest start among its copies (batches may be
 * scheduled apart, so no student waits past their own batch's time). null =
 * no limit: the test wasn't found, or a copy has no start time.
 */
function earliestStart(copies) {
  let earliest = null;
  for (const ex of copies) {
    const start = new Date(ex?.availabilityPeriod?.startDate || NaN);
    if (Number.isNaN(start.getTime())) return null;
    if (!earliest || start < earliest) earliest = start;
  }
  return earliest;
}

/** The test's start time while it is still ahead of `now`, else null. */
function startsAtIfNotOpen(exercise, now = new Date()) {
  const raw = exercise?.availabilityPeriod?.startDate;
  if (!raw) return null;
  const start = new Date(raw);
  return !Number.isNaN(start.getTime()) && now < start ? start : null;
}

// Each answer save checks again, so a test's start time is kept for a minute
// instead of reading its node every time (a reschedule shows within 60 s).
const START_CACHE_MS = 60 * 1000;
const startCache = new Map(); // "nodeId|exerciseId" -> { startDate, at }

async function cachedStartDate({ nodeId, nodeType, exerciseId }) {
  const key = `${nodeId}|${exerciseId}`;
  const hit = startCache.get(key);
  if (hit && Date.now() - hit.at < START_CACHE_MS) return hit.startDate;
  const startDate = earliestStart(await findYouDoExercises({ nodeId, nodeType, exerciseId }));
  if (startCache.size > 5000) startCache.clear();
  startCache.set(key, { startDate, at: Date.now() });
  return startDate;
}

/** True for staff; a user whose role can't be read counts as a student. */
async function isStaffUser(user) {
  let role = user?.role;
  if (!role) return false;
  if (!(role.roleName || role.roleValue || role.originalRole || role.renameRole)) {
    role = await Role.findById(role).select('roleName roleValue originalRole renameRole').lean();
  }
  return !!role && !isStudentUser({ role });
}

/**
 * `{ status: 403, body }` when a student is too early for a You Do test,
 * else null. `body.code` is "not_started"; `startsAt` / `serverNow` let the
 * page show when it opens by the server's clock.
 */
async function enforceYouDoStartTime({ user, category = 'You_Do', nodeId, nodeType, exerciseId, messageAsList = false }) {
  if (category !== 'You_Do') return null;
  try {
    const now = new Date();
    if (!exerciseId || !nodeId) return null;
    const startDate = await cachedStartDate({ nodeId, nodeType, exerciseId });
    const startsAt = startsAtIfNotOpen({ availabilityPeriod: { startDate } }, now);
    if (!startsAt || (await isStaffUser(user))) return null;
    const text = 'This assessment has not started yet.';
    return {
      status: 403,
      body: {
        success: false,
        code: 'not_started',
        // The answer endpoints' other refusals send [{ key, value }].
        message: messageAsList ? [{ key: 'not_started', value: text }] : text,
        startsAt: startsAt.toISOString(),
        serverNow: now.toISOString(),
      },
    };
  } catch (err) {
    console.error('[youDoStartGate] check failed, allowing:', err?.message || err);
    return null;
  }
}

module.exports = { enforceYouDoStartTime, findYouDoExercises, earliestStart, startsAtIfNotOpen, isStaffUser };
