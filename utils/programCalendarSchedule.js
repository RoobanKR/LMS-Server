// The Program Calendar's schedule, computed on the server.
//
// The Program Calendar page (Client/src/app/lms/pages/coursestructure/programcalendar/
// ProgramCalendarContent.tsx) builds its schedule in the browser and stores none of it.
// Attendance needs the same answer, the day the training's last session falls, to bound
// marking, to list a batch as running and to raise "attendance missing". It used to
// estimate that as total hours ÷ hours per day, counting every merged You Do (Practice
// too) and ignoring how the page lays sessions, assessments and half-day holidays out,
// so it drifted from the calendar (Janatics on 2026-12-09: window 15 Feb, calendar 12 Feb).
//
// So this file runs the page's own schedule. The functions marked "page" below are the
// page's buildTableRows, getAffectedRowIds, isCellMerged, buildCourseHours,
// buildContentItems and generateCalendar, transpiled from it with their logic unchanged.
// They run over the inputs the page loads: the course's modules / sub-modules / topics /
// sub-topics / pedagogy views, the modules narrowed to the calendar's phase, the
// institute + client holidays, the calendar's start date and sessions, and per batch its
// cancelled days.
//
// The end date is an output: start date + course-structure hours (You Do counts only
// when its name is an assessment) + holidays. Nothing here aims at a date. A change to
// the page's schedule must be made here too;
// lms-content/_scripts/calendar/compare-window.cjs checks the two agree for every course.
const Module1 = require("../models/Courses/moduleStructure/moduleModal");
const SubModule1 = require("../models/Courses/moduleStructure/subModuleModal");
const Topic1 = require("../models/Courses/moduleStructure/topicModal");
const SubTopic1 = require("../models/Courses/moduleStructure/subTopicModal");
const PedagogyView = require("../models/Courses/moduleStructure/pedagogyViewModal");
const ServiceMapping = require("../models/ServiceMappingModel");

// Course fields the schedule reads. Callers add them to their own course select.
const SCHEDULE_COURSE_FIELDS = "institution courseName coursePath mappingId courseHierarchy I_Do We_Do You_Do";
// The page's working days: Monday–Saturday (Sunday excluded); holidays and Weekly Off do the rest.
const WORKING_DAYS = [1, 2, 3, 4, 5, 6];

// ── page: helpers ───────────────────────────────────────────────────────────
const ASSESSMENT_ACTIVITY = /asses|test|exam|quiz|mock/i;
function parseTimeMins(t) { if (!t) return 0; const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); }
function durationMins(start, end) { const d = parseTimeMins(end) - parseTimeMins(start); return d > 0 ? d : d < 0 ? d + 24 * 60 : 0; }
function addDays(d, n) { const r = new Date(d); r.setDate(r.getDate() + n); return r; }
function isoDate(d) { const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), dd = String(d.getDate()).padStart(2, "0"); return `${y}-${m}-${dd}`; }
// Ids reach these functions as strings, as they reach the page (JSON); see toPlain.
function idStr(v) {
  if (v == null) return "";
  if (typeof v === "object") return String(v._id ?? v.id ?? "");
  return String(v);
}
function idEq(a, b) { return idStr(a) === idStr(b) && idStr(a) !== ""; }

// ── page: buildTableRows ────────────────────────────────────────────────────
function buildTableRows(course, modules, subModules, topics, subTopics) {
  const h = course.courseHierarchy || [];
  const hasM = h.includes("Module"), hasSM = h.includes("Sub Module"), hasT = h.includes("Topic"), hasST = h.includes("Sub Topic");
  const rows = [];
  let idx = 0;
  const push = (r) => rows.push({ ...r, rowIndex: idx++ });
  if (!hasM && !hasT) return rows;
  if (hasM) {
    modules.forEach((mod) => {
      if (hasSM) {
        const mSubs = subModules.filter((s) => idEq(s.moduleId, mod._id));
        if (mSubs.length > 0) {
          mSubs.forEach((sub) => {
            if (hasT) {
              const sTs = topics.filter((t) => idEq(t.subModuleId, sub._id));
              if (sTs.length > 0) {
                sTs.forEach((topic) => {
                  if (hasST) {
                    const stList = subTopics.filter((st) => idEq(st.topicId, topic._id));
                    if (stList.length > 0) {
                      stList.forEach((st) => push({ moduleId: mod._id, moduleName: mod.title, subModuleId: sub._id, subModuleName: sub.title, topicId: topic._id, topicName: topic.title, subtopicId: st._id, subtopicName: st.title, rowId: `${mod._id}-${sub._id}-${topic._id}-${st._id}` }));
                    } else {
                      push({ moduleId: mod._id, moduleName: mod.title, subModuleId: sub._id, subModuleName: sub.title, topicId: topic._id, topicName: topic.title, subtopicId: `${topic._id}-ph`, subtopicName: "-", rowId: `${mod._id}-${sub._id}-${topic._id}-ph` });
                    }
                  } else {
                    push({ moduleId: mod._id, moduleName: mod.title, subModuleId: sub._id, subModuleName: sub.title, topicId: topic._id, topicName: topic.title, subtopicId: null, subtopicName: "", rowId: `${mod._id}-${sub._id}-${topic._id}` });
                  }
                });
              } else {
                push({ moduleId: mod._id, moduleName: mod.title, subModuleId: sub._id, subModuleName: sub.title, topicId: `${sub._id}-ph`, topicName: "-", subtopicId: `${sub._id}-ph-s`, subtopicName: "-", rowId: `${mod._id}-${sub._id}-ph` });
              }
            } else {
              push({ moduleId: mod._id, moduleName: mod.title, subModuleId: sub._id, subModuleName: sub.title, topicId: null, topicName: "", subtopicId: null, subtopicName: "", rowId: `${mod._id}-${sub._id}` });
            }
          });
        } else {
          push({ moduleId: mod._id, moduleName: mod.title, subModuleId: `${mod._id}-ph`, subModuleName: "-", topicId: `${mod._id}-ph-t`, topicName: "-", subtopicId: `${mod._id}-ph-s`, subtopicName: "-", rowId: `${mod._id}-ph` });
        }
      } else if (hasT) {
        const mTs = topics.filter((t) => idEq(t.moduleId, mod._id));
        if (mTs.length > 0) {
          mTs.forEach((topic) => {
            if (hasST) {
              const stList = subTopics.filter((st) => idEq(st.topicId, topic._id));
              if (stList.length > 0) {
                stList.forEach((st) => push({ moduleId: mod._id, moduleName: mod.title, subModuleId: null, subModuleName: "", topicId: topic._id, topicName: topic.title, subtopicId: st._id, subtopicName: st.title, rowId: `${mod._id}-${topic._id}-${st._id}` }));
              } else {
                push({ moduleId: mod._id, moduleName: mod.title, subModuleId: null, subModuleName: "", topicId: topic._id, topicName: topic.title, subtopicId: `${topic._id}-ph`, subtopicName: "-", rowId: `${mod._id}-${topic._id}-ph` });
              }
            } else {
              push({ moduleId: mod._id, moduleName: mod.title, subModuleId: null, subModuleName: "", topicId: topic._id, topicName: topic.title, subtopicId: null, subtopicName: "", rowId: `${mod._id}-${topic._id}` });
            }
          });
        } else {
          push({ moduleId: mod._id, moduleName: mod.title, subModuleId: null, subModuleName: "", topicId: `${mod._id}-ph`, topicName: "-", subtopicId: `${mod._id}-ph-s`, subtopicName: "-", rowId: `${mod._id}-ph` });
        }
      } else {
        push({ moduleId: mod._id, moduleName: mod.title, subModuleId: null, subModuleName: "", topicId: null, topicName: "", subtopicId: `${mod._id}-ph`, subtopicName: "-", rowId: `${mod._id}-ph` });
      }
    });
  } else if (hasT) {
    topics.forEach((topic) => push({ moduleId: null, moduleName: "", subModuleId: null, subModuleName: "", topicId: topic._id, topicName: topic.title, subtopicId: null, subtopicName: "", rowId: `${topic._id}` }));
  }
  return rows;
}

// ── page: getAffectedRowIds / isCellMerged / buildCourseHours ───────────────
function getAffectedRowIds(mIds, smIds, tIds, stIds, rows) {
  const s = new Set();
  const mSet = mIds.map(idStr), smSet = smIds.map(idStr), tSet = tIds.map(idStr), stSet = stIds.map(idStr);
  rows.forEach((r) => {
    if (mSet.length > 0 && !mSet.includes(idStr(r.moduleId))) return;
    if (smSet.length > 0) { if (r.subModuleId && !r.subModuleId.includes("placeholder") && !smSet.includes(idStr(r.subModuleId))) return; }
    else if (r.subModuleId && !r.subModuleId.includes("placeholder")) return;
    if (tSet.length > 0) { if (r.topicId && !r.topicId.includes("placeholder") && !tSet.includes(idStr(r.topicId))) return; }
    else if (r.topicId && !r.topicId.includes("placeholder")) return;
    if (stSet.length > 0) { if (r.subtopicId && !r.subtopicId.includes("placeholder") && !stSet.includes(idStr(r.subtopicId))) return; }
    else if (r.subtopicId && !r.subtopicId.includes("placeholder")) return;
    s.add(r.rowId);
  });
  return Array.from(s);
}

function isCellMerged(ridx, type, activity, pvs, rows) {
  const row = rows[ridx];
  if (!row) return { isMerged: false };
  for (const view of pvs) {
    for (const p of view.pedagogies || []) {
      const mIds = p.module || [], smIds = p.subModule || [], tIds = p.topic || [], stIds = p.subTopic || [];
      const isMulti = mIds.length > 1 || smIds.length > 1 || tIds.length > 1 || stIds.length > 1;
      if (!isMulti) continue;
      const mM = mIds.length === 0 || mIds.map(idStr).includes(idStr(row.moduleId));
      const smM = smIds.length === 0 || !row.subModuleId || row.subModuleId.includes("placeholder") || smIds.map(idStr).includes(idStr(row.subModuleId));
      const tM = tIds.length === 0 || !row.topicId || row.topicId.includes("placeholder") || tIds.map(idStr).includes(idStr(row.topicId));
      const stM = stIds.length === 0 || !row.subtopicId || row.subtopicId.includes("placeholder") || stIds.map(idStr).includes(idStr(row.subtopicId));
      if (mM && smM && tM && stM) {
        const ad = (p[type] || []).find((a) => a.type === activity);
        if (!ad) continue;
        const affIds = getAffectedRowIds(mIds, smIds, tIds, stIds, rows);
        const idxs = affIds.map((rid) => rows.findIndex((r) => r.rowId === rid)).filter((i) => i !== -1).sort((a, b) => a - b);
        // A merge counts only over a CONTIGUOUS block of rows (the page's rowSpan rule).
        const isContiguous = idxs.length > 0 && idxs.every((v, k) => v === idxs[0] + k);
        if (isContiguous && idxs.includes(ridx)) return { isMerged: true, isStart: ridx === idxs[0], rowSpan: idxs.length, value: ad.duration, type };
      }
    }
  }
  return { isMerged: false };
}

function buildCourseHours(pvs, rows) {
  const h = {};
  pvs.forEach((view) => {
    (view.pedagogies || []).forEach((p) => {
      const mIds = p.module || [], smIds = p.subModule || [], tIds = p.topic || [], stIds = p.subTopic || [];
      if (mIds.length > 1 || smIds.length > 1 || tIds.length > 1 || stIds.length > 1) return;
      const mid = mIds[0] || "", tid = tIds[0] || "", sid = stIds[0] || "";
      if (!mid) return;
      const mi = rows.findIndex((r) => idEq(r.moduleId, mid) && (!smIds[0] || idEq(r.subModuleId, smIds[0])) && (!tid || idEq(r.topicId, tid)) && (!sid || idEq(r.subtopicId, sid)));
      if (mi === -1) return;
      const row = rows[mi];
      const eT = row.topicId || `${row.moduleId}-dt`, eS = row.subtopicId || (row.topicId ? `${row.topicId}-ds` : `${row.moduleId}-ds`);
      if (!h[row.moduleId]) h[row.moduleId] = {};
      if (!h[row.moduleId][eT]) h[row.moduleId][eT] = {};
      if (!h[row.moduleId][eT][eS]) h[row.moduleId][eT][eS] = { iDo: {}, weDo: {}, youDo: {} };
      const slot = h[row.moduleId][eT][eS];
      (p.iDo || []).forEach((a) => { slot.iDo[a.type] = a.duration; });
      (p.weDo || []).forEach((a) => { slot.weDo[a.type] = a.duration; });
      (p.youDo || []).forEach((a) => { slot.youDo[a.type] = a.duration; });
    });
  });
  return h;
}

// ── page: postponed hours (blockStarts, applyPostponements) ─────────────────
// The block each row belongs to, for the given merged-cell activities: a block starts
// on a row unless the row continues a merge (I Do + We Do = a Total Hours / Start / End
// cell; assessment You Do = an Assessment bar).
function blockStarts(rows, pvs, acts) {
  const starts = [];
  let cur = 0;
  rows.forEach((_, ridx) => {
    let anyMerged = false, isStart = true;
    acts.forEach(([type, activity]) => {
      const mi = isCellMerged(ridx, type, activity, pvs, rows);
      if (mi.isMerged) { anyMerged = true; if (!mi.isStart) isStart = false; }
    });
    if (!(anyMerged && !isStart)) cur = ridx;
    starts.push(cur);
  });
  return starts;
}

// Marks each block's postponed part deferred: as many hours as were postponed, up to
// the block's own, taken off the END of the block's queue items (an item is split when
// only part of it goes). Every deferred item carries the block's whole postponement as
// waitMins, which may be more than the block itself (a 1 h assessment postponed 12 h =
// two days of sessions): generateCalendar holds it back where it would have run, runs
// the next items that long first, then runs it, never on the working day it was due.
// Hours needed for other work (a purpose is given, e.g. Orientation) hold nothing back:
// an "other" item of that many hours goes in front of the block's first item, so the
// block starts that much later and the order stays as it is.
function applyPostponements(items, postponements) {
  const total = {};
  const other = {};
  (postponements || []).forEach((p) => {
    const mins = Math.round((Number(p && p.hours) || 0) * 60);
    if (!p || !p.blockKey || !(mins > 0)) return;
    const purpose = String(p.purpose || "").trim();
    if (purpose) (other[p.blockKey] = other[p.blockKey] || []).push({ module: "", subModule: "", topic: "", subTopic: "", activity: purpose, type: "other", hours: mins / 60 });
    else total[p.blockKey] = (total[p.blockKey] || 0) + mins;
  });
  if (!Object.keys(total).length && !Object.keys(other).length) return items;
  const left = { ...total };
  const deferMins = new Array(items.length).fill(0);
  for (let i = items.length - 1; i >= 0; i--) {
    const k = items[i].blockKey;
    if (!k || !left[k] || items[i].type === "assessmentGap") continue;
    const d = Math.min(Math.round(items[i].hours * 60), left[k]);
    deferMins[i] = d;
    left[k] -= d;
  }
  const out = [];
  items.forEach((it, i) => {
    if (it.blockKey && other[it.blockKey]) { out.push(...other[it.blockKey]); delete other[it.blockKey]; }
    const d = deferMins[i];
    if (!d) { out.push(it); return; }
    const mins = Math.round(it.hours * 60);
    if (d < mins) out.push({ ...it, hours: (mins - d) / 60 });
    out.push({ ...it, hours: d / 60, deferred: true, waitMins: total[it.blockKey] });
  });
  return out;
}

// ── page: buildContentItems (a closure over the page's state there) ─────────
// Only assessment-named You Do is scheduled, merged or not; each assessment block is
// queued after its group's last row, and the next content follows it in the same day's
// remaining sessions. Each item names its calendar block (blockKey) for postponements.
function buildContentItems({ tableRows, activityTypes, pedagogyViews, getSingleHour }, gapDays) {
  const items = [];
  const mergedSeen = new Set();
  const asmtActs = activityTypes.youDo.filter((activity) => ASSESSMENT_ACTIVITY.test(activity));
  const teachStart = blockStarts(tableRows, pedagogyViews, [
    ...activityTypes.iDo.map((a) => ["iDo", a]),
    ...activityTypes.weDo.map((a) => ["weDo", a]),
  ]);
  const asmtStart = blockStarts(tableRows, pedagogyViews, asmtActs.map((a) => ["youDo", a]));
  const teachKey = (ridx) => `t:${tableRows[teachStart[ridx]].rowId}`;
  const asmtKey = (ridx) => `a:${tableRows[asmtStart[ridx]].rowId}`;
  const pendingYouDoByEndRow = {};
  tableRows.forEach((row, ridx) => {
    asmtActs.forEach((activity) => {
      const mi = isCellMerged(ridx, "youDo", activity, pedagogyViews, tableRows);
      if (mi.isMerged) {
        // A 0 h assessment schedules nothing.
        if (mi.isStart && mi.value > 0) {
          const key = `youDo-${activity}-${mi.rowSpan}-${mi.value}-${ridx}`;
          if (!mergedSeen.has(key)) {
            mergedSeen.add(key);
            const endRow = ridx + mi.rowSpan - 1;
            (pendingYouDoByEndRow[endRow] || (pendingYouDoByEndRow[endRow] = [])).push({ module: row.moduleName, subModule: row.subModuleName, topic: row.topicName, subTopic: row.subtopicName, activity, type: "youDo", hours: mi.value, blockKey: asmtKey(ridx) });
          }
        }
      } else {
        const v = getSingleHour(row, "youDo", activity);
        if (v > 0) (pendingYouDoByEndRow[ridx] || (pendingYouDoByEndRow[ridx] = [])).push({ module: row.moduleName, subModule: row.subModuleName, topic: row.topicName, subTopic: row.subtopicName, activity, type: "youDo", hours: v, blockKey: asmtKey(ridx) });
      }
    });
  });
  tableRows.forEach((row, ridx) => {
    ["iDo", "weDo"].forEach((type) => {
      activityTypes[type].forEach((activity) => {
        const mi = isCellMerged(ridx, type, activity, pedagogyViews, tableRows);
        if (mi.isMerged) {
          if (mi.isStart) {
            const key = `${type}-${activity}-${mi.rowSpan}-${mi.value}-${ridx}`;
            if (!mergedSeen.has(key)) {
              mergedSeen.add(key);
              items.push({ module: row.moduleName, subModule: row.subModuleName, topic: row.topicName, subTopic: row.subtopicName, activity, type, hours: mi.value, blockKey: teachKey(ridx) });
            }
          }
        } else {
          const v = getSingleHour(row, type, activity);
          if (v > 0) items.push({ module: row.moduleName, subModule: row.subModuleName, topic: row.topicName, subTopic: row.subtopicName, activity, type, hours: v, blockKey: teachKey(ridx) });
        }
      });
    });
    if (pendingYouDoByEndRow[ridx]) {
      if (gapDays > 0) items.push({ module: "", subModule: "", topic: "", subTopic: "", activity: "assessmentGap", type: "assessmentGap", hours: 0, gapDays });
      items.push(...pendingYouDoByEndRow[ridx]);
    }
  });
  return items;
}

// ── page: generateCalendar (session-slot fill) ──────────────────────────────
function generateCalendar(daySlots, contentItems, config, holidays) {
  const sessionSlots = daySlots.filter((s) => s.kind === "session" && durationMins(s.startTime, s.endTime) > 0)
    .sort((a, b) => parseTimeMins(a.startTime) - parseTimeMins(b.startTime));
  if (!sessionSlots.length || !contentItems.length || !config.startDate) return [];
  const holidayMap = new Map(holidays.map((h) => [h.date, h.duration || "full"]));
  const isWorking = (d) => config.workingDays.includes(d.getDay()) && holidayMap.get(isoDate(d)) !== "full";
  // A half-day holiday blocks only the sessions on its side of the day's midpoint.
  const dayMidMins = sessionSlots.length
    ? (parseTimeMins(sessionSlots[0].startTime) + parseTimeMins(sessionSlots[sessionSlots.length - 1].endTime)) / 2
    : 0;
  const sessionAllowedOnHoliday = (slot, duration) => {
    if (duration === "full") return false;
    const start = parseTimeMins(slot.startTime), end = parseTimeMins(slot.endTime);
    if (duration === "first-half") return start >= dayMidMins;
    return end <= dayMidMins;
  };
  const queue = contentItems.map((i) => ({ ...i, remMins: Math.round(i.hours * 60) }));
  let qi = 0;
  // Postponed (deferred) items wait here from the moment they fall due. The items after
  // them run meanwhile; a waiting item runs, ahead of whatever is next, once those have
  // run its postponed hours (waitMins) and a later working day than the one it fell due
  // on has begun. With nothing left to run, it goes on the next working day. A block's
  // postponed items wait together, in their order. Hours blocked for other work pass for
  // a waiting item too, but run in one piece: an item due meanwhile goes right after.
  let carry = [];
  let workDay = 0;
  const release = () => {
    const now = queue[qi];
    if (now && now.type === "other" && now.remMins < Math.round(now.hours * 60)) return;
    const ready = carry.filter((c) => c.day < workDay && (c.waitMins <= 0 || qi >= queue.length));
    if (!ready.length) return;
    queue.splice(qi, 0, ...ready.flatMap((c) => c.items.map((it) => ({ ...it, deferred: false }))));
    carry = carry.filter((c) => !ready.includes(c));
  };
  const rows = [];
  let cur = new Date(config.startDate + "T00:00:00");
  let guard = 0;
  while ((qi < queue.length || carry.length > 0) && guard < 2000) {
    guard++;
    if (qi < queue.length && queue[qi].type === "assessmentGap") {
      const gapDays = queue[qi].gapDays || 1;
      for (let i = 0; i < gapDays - 1; i++) cur = addDays(cur, 1);
      while (!isWorking(cur) && guard < 2000) { guard++; cur = addDays(cur, 1); }
      qi++;
      continue;
    }
    if (!isWorking(cur)) { cur = addDays(cur, 1); continue; }
    // A new working day: postponed items now due go first.
    workDay++;
    release();
    const holidayDuration = holidayMap.get(isoDate(cur));
    for (const slot of sessionSlots) {
      if (qi >= queue.length) break;
      if (queue[qi].type === "assessmentGap") break;
      if (holidayDuration && !sessionAllowedOnHoliday(slot, holidayDuration)) continue;
      let clock = parseTimeMins(slot.startTime);
      const slotEnd = parseTimeMins(slot.endTime);
      while (clock < slotEnd && qi < queue.length) {
        const item = queue[qi];
        if (item.type === "assessmentGap") break;
        if (item.deferred) {
          const key = item.blockKey || "";
          const waiting = carry.find((c) => c.key === key);
          if (waiting) waiting.items.push(item);
          else carry.push({ key, items: [item], waitMins: item.waitMins || 0, day: workDay });
          qi++; release(); continue;
        }
        const avail = slotEnd - clock;
        // Stop where a waiting item falls due, so it runs right there.
        const due = item.type === "other" ? Infinity : carry.reduce((m, c) => (c.day < workDay && c.waitMins > 0 ? Math.min(m, c.waitMins) : m), Infinity);
        const use = Math.min(item.remMins, avail, due);
        if (use <= 0) { qi++; continue; }
        rows.push({
          module: item.module, subModule: item.subModule, topic: item.topic, subTopic: item.subTopic,
          activity: item.activity, type: item.type, hours: Math.round((use / 60) * 100) / 100,
          date: new Date(cur), startMins: clock, endMins: clock + use, slotName: slot.name,
        });
        clock += use;
        item.remMins -= use;
        carry.forEach((c) => { c.waitMins -= use; });
        if (item.remMins <= 0) qi++;
        release();
      }
    }
    cur = addDays(cur, 1);
  }
  return rows;
}

// ── phases (Client coursePhases.ts configuredPhaseNames + the page's inCurrentPhase) ──
const PATH_SEP = " ▸ ";
const norm = (v) => String(v ?? "").trim().toLowerCase();
const str = (v) => (v ? String(v).trim() : "");
const cleanStrArray = (arr) => (Array.isArray(arr) ? arr.map((x) => String(x).trim()).filter(Boolean) : []);
const phaseOfPath = (path) => {
  const parts = (path || "").split(PATH_SEP).map((p) => p.trim()).filter(Boolean);
  return parts.length === 1 ? parts[0] : "";
};
// The page reads the mapping from the detail endpoint, which derives course
// configurations for a mapping saved before they existed
// (serviceMappingController courseConfigurationsFromLegacy). Only what decides the
// phase names is derived here.
const courseConfigurationsOf = (mapping) => {
  if (Array.isArray(mapping.courseConfigurations) && mapping.courseConfigurations.length) return mapping.courseConfigurations;
  const courses = Array.isArray(mapping.courses) ? mapping.courses : [];
  if (!courses.length) return [];
  const phaseEntry = (Array.isArray(mapping.masterData) ? mapping.masterData : []).find(
    (m) => m && String(m.level).toLowerCase() === "phase"
  );
  const phaseNames = cleanStrArray(phaseEntry && phaseEntry.values);
  if (phaseNames.length) {
    const first = courses[0] || {};
    return [{ courseName: str(first.courseName) || phaseNames[0], phaseConfigEnabled: true, phases: phaseNames.map((name, i) => ({ name, order: i })) }];
  }
  return courses.map((c) => ({ courseName: str(c.courseName), phaseConfigEnabled: false, phases: [] }));
};
// The course's phases, in order; [] for a course that does not run in phases.
const configuredPhaseNames = (mapping, courseName) => {
  if (!mapping) return [];
  const wanted = norm(courseName);
  const config = courseConfigurationsOf(mapping).find((c) => wanted && norm(c.courseName) === wanted);
  if (config) {
    if (!config.phaseConfigEnabled) return [];
    return [...(config.phases || [])]
      .map((p, i) => ({ name: String(p?.name ?? "").trim(), order: p?.order ?? i }))
      .filter((p) => p.name)
      .sort((a, b) => a.order - b.order)
      .map((p) => p.name);
  }
  const configured = (mapping.masterData || [])
    .filter((m) => norm(m.level) === "phase")
    .flatMap((m) => m.values || [])
    .map((v) => String(v ?? "").trim())
    .filter(Boolean);
  if (!configured.length) return [];
  const inPhase = configured.map(norm);
  const courses = mapping.courses || [];
  const belongs =
    courses.some((c) => norm(c.courseName) === wanted && inPhase.includes(norm(phaseOfPath(c.path)))) ||
    (inPhase.includes(wanted) && courses.some((c) => norm(phaseOfPath(c.path)) === wanted));
  return belongs ? configured : [];
};
// A module tagged with a phase belongs to it; an untagged one (saved before phases) to the first.
const moduleInPhase = (m, phase, phaseNames) => {
  if (!phaseNames.length) return true;
  const tagged = String(m?.phase || "").trim();
  return tagged ? tagged === phase : phaseNames[0] === phase;
};

// ── content: what the page loads for a course ───────────────────────────────
// Plain JSON, as the page receives it: ObjectIds become strings (idStr would read an
// ObjectId's binary `id` otherwise).
const toPlain = (x) => JSON.parse(JSON.stringify(x));
const byIndex = (a, b) => (a.index || 0) - (b.index || 0);

// One course's schedule inputs from preloaded documents (plain or lean). Pure, so the
// compare script can feed it the same documents.
const buildScheduleContent = (course, docs) => {
  const c = toPlain(course);
  const id = String(c._id);
  const mine = (list) => toPlain((list || []).filter((d) => String(d.courses) === id)).sort(byIndex);
  const wd = c.We_Do;
  return {
    course: c,
    modules: mine(docs.modules),
    subModules: mine(docs.subModules),
    topics: mine(docs.topics),
    subTopics: mine(docs.subTopics),
    // In load order (later views win a cell, as on the page); not sorted.
    pedagogyViews: toPlain((docs.pedagogyViews || []).filter((v) => String(v.courses) === id)),
    activityTypes: { iDo: c.I_Do || [], weDo: !wd ? [] : Array.isArray(wd) ? wd : Object.values(wd).flat(), youDo: c.You_Do || [] },
    phaseNames: configuredPhaseNames(docs.mapping || null, c.courseName),
    itemsByPhase: new Map(),
  };
};

// Load the schedule inputs of many courses in one query per collection.
// `courses` need SCHEDULE_COURSE_FIELDS. Returns Map(courseId → content).
const loadScheduleContent = async (courses) => {
  const list = (courses || []).filter((c) => c && c._id);
  if (!list.length) return new Map();
  const ids = list.map((c) => c._id);
  const mappingIds = [...new Set(list.map((c) => String(c.mappingId || "")).filter((m) => /^[0-9a-f]{24}$/i.test(m)))];
  const [modules, subModules, topics, subTopics, pedagogyViews, mappings] = await Promise.all([
    Module1.find({ courses: { $in: ids } }).select("_id title index courses phase").lean(),
    SubModule1.find({ courses: { $in: ids } }).select("_id title index courses moduleId").lean(),
    Topic1.find({ courses: { $in: ids } }).select("_id title index courses moduleId subModuleId").lean(),
    SubTopic1.find({ courses: { $in: ids } }).select("_id title index courses topicId").lean(),
    PedagogyView.find({ courses: { $in: ids } }).select("courses pedagogies").lean(),
    mappingIds.length
      ? ServiceMapping.find({ _id: { $in: mappingIds } }).select("courseConfigurations masterData courses").lean()
      : [],
  ]);
  const mappingById = new Map(mappings.map((m) => [String(m._id), m]));
  const out = new Map();
  for (const course of list) {
    out.set(String(course._id), buildScheduleContent(course, {
      modules, subModules, topics, subTopics, pedagogyViews,
      mapping: mappingById.get(String(course.mappingId || "")) || null,
    }));
  }
  return out;
};

// The queue the page schedules for one calendar: its phase's rows (a calendar saved
// before phases is the first phase's), I Do + We Do + assessment You Do.
const contentItemsFor = (content, calendarPhase) => {
  const phaseNames = content.phaseNames;
  const phase = phaseNames.length ? String(calendarPhase || "").trim() || phaseNames[0] : "";
  if (content.itemsByPhase.has(phase)) return content.itemsByPhase.get(phase);
  const modules = content.modules.filter((m) => moduleInPhase(m, phase, phaseNames));
  const tableRows = buildTableRows(content.course, modules, content.subModules, content.topics, content.subTopics);
  const courseHours = buildCourseHours(content.pedagogyViews, tableRows);
  const getSingleHour = (row, type, activity) => {
    const eT = row.topicId || `${row.moduleId}-dt`, eS = row.subtopicId || (row.topicId ? `${row.topicId}-ds` : `${row.moduleId}-ds`);
    return courseHours?.[row.moduleId]?.[eT]?.[eS]?.[type]?.[activity] || 0;
  };
  // The page's gap before an assessment is 0 days (globalAsmtGapDays is never set).
  const items = buildContentItems({ tableRows, activityTypes: content.activityTypes, pedagogyViews: content.pedagogyViews, getSingleHour }, 0);
  content.itemsByPhase.set(phase, items);
  return items;
};

// The date ("YYYY-MM-DD") of the calendar's last session, or null when there is no
// schedule yet (no start date, no sessions or no hours). `holidays` = [{date, duration}];
// `cancelledDates` = deviation dates, taken as full holidays (the page's "actual" calendar).
const lastTeachingDay = (calendar, items, holidays, cancelledDates = []) => {
  const daySlots = (calendar?.sessions || []).map((s) => ({ ...s }));
  const teachingMins = daySlots.filter((s) => s.kind === "session").reduce((a, s) => a + durationMins(s.startTime, s.endTime), 0);
  if (!calendar?.startDate || teachingMins <= 0 || !items.length) return null;
  const all = [...holidays, ...cancelledDates.map((date) => ({ date, duration: "full" }))];
  const rows = generateCalendar(daySlots, items, { startDate: calendar.startDate, workingDays: WORKING_DAYS }, all);
  return rows.length ? isoDate(rows[rows.length - 1].date) : null;
};

// One calendar's training window, the shape attendance combines:
// { exists, startDate, endFor(batchId) }. endFor = the day of the batch's last session
// on the page's actual calendar: the all-batch cancelled days plus the batch's own
// (none of the batch-only ones without a batch, as the page's "All batches" view).
// null while the calendar has no schedule yet (no sessions or no hours).
// `holidayMap` = date → "full" | "first-half" | "second-half", client over institute.
const scheduleWindow = (calendar, content, holidayMap) => {
  if (!calendar || !calendar.startDate) return { exists: false };
  const holidays = [...(holidayMap || new Map())].map(([date, duration]) => ({ date, duration }));
  // The page's planned queue: the content with the calendar's postponed hours marked.
  const items = content ? applyPostponements(contentItemsFor(content, calendar.phase), calendar.postponements) : [];
  const deviations = calendar.deviations || [];
  const ends = new Map();
  return {
    exists: true,
    startDate: calendar.startDate,
    endFor: (batchId) => {
      const id = batchId ? String(batchId) : "";
      const cancelled = deviations
        .filter((dv) => dv && dv.date && (!(dv.appliesTo && dv.appliesTo.length) || (id && dv.appliesTo.includes(id))))
        .map((dv) => dv.date);
      const key = cancelled.join(",");
      if (!ends.has(key)) ends.set(key, lastTeachingDay(calendar, items, holidays, cancelled));
      return ends.get(key);
    },
  };
};

// Which modules one calendar teaches on each day, for one batch: the same actual
// calendar endFor ends on (holidays, the all-batch cancelled days and the batch's
// own left out; postponed hours where they ran). Map("YYYY-MM-DD" → [module names,
// in the order taught that day]). Empty while the calendar has no schedule yet. A
// course without modules names the topic instead.
const teachingModulesByDay = (calendar, content, holidayMap, batchId) => {
  const out = new Map();
  if (!calendar || !calendar.startDate || !content) return out;
  const holidays = [...(holidayMap || new Map())].map(([date, duration]) => ({ date, duration }));
  const items = applyPostponements(contentItemsFor(content, calendar.phase), calendar.postponements);
  const daySlots = (calendar.sessions || []).map((s) => ({ ...s }));
  const teachingMins = daySlots.filter((s) => s.kind === "session").reduce((a, s) => a + durationMins(s.startTime, s.endTime), 0);
  if (teachingMins <= 0 || !items.length) return out;
  const id = batchId ? String(batchId) : "";
  const cancelled = (calendar.deviations || [])
    .filter((dv) => dv && dv.date && (!(dv.appliesTo && dv.appliesTo.length) || (id && dv.appliesTo.includes(id))))
    .map((dv) => dv.date);
  const all = [...holidays, ...cancelled.map((date) => ({ date, duration: "full" }))];
  for (const row of generateCalendar(daySlots, items, { startDate: calendar.startDate, workingDays: WORKING_DAYS }, all)) {
    const name = String(row.module || row.topic || "").trim();
    if (!name || name === "-") continue;
    const key = isoDate(row.date);
    const names = out.get(key) || [];
    if (!names.includes(name)) names.push(name);
    out.set(key, names);
  }
  return out;
};

module.exports = {
  SCHEDULE_COURSE_FIELDS,
  WORKING_DAYS,
  ASSESSMENT_ACTIVITY,
  loadScheduleContent,
  buildScheduleContent,
  contentItemsFor,
  lastTeachingDay,
  scheduleWindow,
  teachingModulesByDay,
  configuredPhaseNames,
  // the page's own functions, for the compare script and tests
  _page: { buildTableRows, getAffectedRowIds, isCellMerged, buildCourseHours, blockStarts, applyPostponements, buildContentItems, generateCalendar, isoDate },
};
