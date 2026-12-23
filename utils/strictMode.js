// ─── Strict mode: how far the class is in a file ────────────────────────────
// Course Setup › Resource Type › PPT / PDF / Word / Video › Strict mode. While a
// trainer or admin has such a file open, the students' slides and pages are the
// trainer's own (`place`: forward and back with them), and a video can't be
// played past the second the class has reached (`limit`). The viewers report here
// through controllers/courses/strictModeController.js; this file only keeps who
// has which file open where, and answers how far a student may go.
//
// Kept in memory, like the open We Do editors (assignmentPresence.js): there is
// one server process, and an open viewer reports again every 20 s, so after a
// restart the class is back within seconds.

// A slide shown this long was shown to the class; one passed on the way wasn't.
const STAY_MS = 5 * 1000;
// Back at the beginning this long: the class starts over. A trainer often looks
// through the file first; opened again in class, they go on before this.
const START_OVER_MS = 15 * 1000;
// A viewer silent this long is closed (a tab in the background reports once a minute).
const TAB_GONE_MS = 150 * 1000;
// Opened again within this: the class goes on where it was.
const KEEP_MS = 10 * 60 * 1000;
// A viewer not moved for this long doesn't count while another trainer moves on.
const IDLE_MS = 30 * 60 * 1000;
// Nobody moved for this long: the file was left open, the students are free.
const OVER_MS = 60 * 60 * 1000;
// A student's viewer asks again every 40 s; silent this long it is closed.
const STUDENT_GONE_MS = 100 * 1000;

// fileId -> {
//   staff:    Map<userId, entry>              (see newEntry)
//   students: Map<userId, { groups, seen }>   who is looking at it
// }
const files = new Map();

const fileOf = (fileId) => {
  const key = String(fileId);
  let f = files.get(key);
  if (!f) files.set(key, (f = { staff: new Map(), students: new Map() }));
  return f;
};

const newEntry = (userId, now) => ({
  userId,
  groups: null, // batches they teach; null = all (an admin)
  openedAt: now,
  on: true, // as Course Setup says, until the switch in the viewer is used
  switchedAt: 0, // …when that was (0 = never)
  position: null, // slide / page / second on show now; null = not open
  since: now, // …since when (a video: since when it plays on without a jump)
  reportedAt: now,
  playing: false,
  reached: 0, // the furthest place the class stayed at
  movedAt: 0, // last move (0 = only opened)
  activeAt: now, // last opened, moved or switched
  tabs: new Map(), // viewer id -> last seen
  places: new Map(), // viewer id -> the place on show in it
  lead: "", // …the one the class follows: the last that moved
  closedAt: 0,
});

// How far the class has been, the place on show aside.
const reachedOf = (e, now) =>
  e.position !== null && e.position <= 1 && now - e.since >= START_OVER_MS ? 0 : e.reached;

// The place being left counts as reached when the class stayed there.
const settle = (e, now) => {
  e.reached = reachedOf(e, now);
  if (e.position !== null && now - e.since >= STAY_MS) e.reached = Math.max(e.reached, e.position);
};

const move = (e, position, playing, now) => {
  if (e.position === null) {
    e.since = now;
    e.activeAt = now;
  } else if (position !== e.position) {
    // A video that plays on (up to 2×) is one stay; a jump, like any other
    // slide, ends the stay at the last place.
    const playedOn = e.playing && position > e.position && position - e.position <= ((now - e.reportedAt) / 1000) * 2 + 3;
    if (!playedOn) {
      settle(e, now);
      e.since = now;
    }
    e.movedAt = now;
    e.activeAt = now;
  }
  e.position = position;
  e.playing = playing;
  e.reportedAt = now;
};

const close = (e, at) => {
  settle(e, at);
  e.position = null;
  e.playing = false;
  e.closedAt = at;
};

// The slide the class is on. Opening the file a second time (another window or
// computer) doesn't move the class; moving in that one does.
const placeOf = (e) => e.places.get(e.tabs.has(e.lead) ? e.lead : [...e.tabs.keys()].pop()) ?? e.position;

// A trainer's viewer says where it is.
//   who = { userId, groups }   groups: ids of the batches they teach in the
//                              course; none = not on a batch (an admin): all
//   r   = { tab, position, playing, beat, on, was }
//         beat = nothing new, only "still open"; on = the switch was used;
//         was = { on, limit } as this viewer last heard it, for a class this
//         server no longer knows (restarted while the viewer stayed open)
function report(fileId, who, r, now = Date.now()) {
  const { staff } = fileOf(fileId);
  const id = String(who.userId);
  let e = staff.get(id);
  if (!e || (!e.tabs.size && now - e.closedAt > KEEP_MS)) {
    staff.set(id, (e = newEntry(id, now)));
    if (r.was) {
      e.reached = Math.max(0, Number(r.was.limit) || 0);
      if (r.was.on === false) {
        e.on = false;
        e.switchedAt = now;
      }
    }
  }
  e.groups = who.groups && who.groups.length ? who.groups.map(String) : null;
  const tab = String(r.tab);
  const before = e.places.get(tab);
  if (!e.tabs.has(e.lead) || (before !== undefined && before !== r.position) || typeof r.on === "boolean") e.lead = tab;
  e.tabs.set(tab, now);
  e.places.set(tab, r.position);
  if (!r.beat || e.position === null) move(e, r.position, !!r.playing, now);
  if (typeof r.on === "boolean") {
    // Switched on again: the class starts from the slide on show
    if (r.on) {
      e.reached = 0;
      e.since = now;
    }
    e.on = r.on;
    e.switchedAt = now;
    e.activeAt = now;
  }
}

// A trainer's viewer was closed. With the last one the file is free.
function leave(fileId, userId, tab, now = Date.now()) {
  const e = files.get(String(fileId))?.staff.get(String(userId));
  e?.places.delete(String(tab));
  if (e && e.tabs.delete(String(tab)) && !e.tabs.size) close(e, now);
}

// The class of the students on `groups` (batch ids; none = any batch): null when
// no trainer has the file open.
function classOf(fileId, groups, now) {
  const f = files.get(String(fileId));
  if (!f) return null;
  const mine = (e) => !e.groups || !groups || !groups.length || e.groups.some((g) => groups.includes(g));
  const here = [...f.staff.values()].filter((e) => e.tabs.size && mine(e));
  if (!here.length) return null;
  // The trainers of these batches lead; without one, whoever else has it open.
  const trainers = here.filter((e) => e.groups);
  const leading = trainers.length ? trainers : here;
  // One switch for the class: the last one to use it decides, also an admin who
  // comes in later. Untouched it is on.
  const began = Math.min(...leading.map((e) => e.openedAt));
  const used = here.filter((e) => e.switchedAt >= began).sort((a, b) => b.switchedAt - a.switchedAt)[0];
  const lastMove = Math.max(...leading.map((e) => e.movedAt));
  const counted = leading.filter((e) => lastMove - e.movedAt < IDLE_MS);
  const limit = Math.max(...counted.map((e) => Math.max(e.position, reachedOf(e, now))));
  // Two trainers in the file: the class stays with the one who opened it first,
  // until the other uses the switch.
  const leader = [...counted].sort((a, b) => b.switchedAt - a.switchedAt || a.openedAt - b.openedAt)[0];
  return {
    on: used ? used.on : true,
    limit,
    place: placeOf(leader),
    playing: counted.some((e) => e.playing && e.position >= limit),
    over: now - Math.max(...here.map((e) => e.activeAt)) > OVER_MS,
  };
}

// What a student's viewer needs: the slide the class is on (a video: how far
// they may go), or that they are free.
function forStudent(fileId, groups, now = Date.now()) {
  const c = classOf(fileId, groups, now);
  if (!c || !c.on || c.over) return { held: false, at: now };
  return { held: true, limit: c.limit, place: c.place, playing: c.playing, at: now };
}

// What a trainer's viewer shows: the class's switch and how far its students may go.
function forTrainer(fileId, userId, now = Date.now()) {
  const e = files.get(String(fileId))?.staff.get(String(userId));
  const c = e && classOf(fileId, e.groups, now);
  return c ? { on: c.on, limit: c.limit, place: c.place, at: now } : null;
}

// A student's viewer has the file open.
function watch(fileId, userId, groups, now = Date.now()) {
  fileOf(fileId).students.set(String(userId), { groups: groups || [], seen: now });
}

// Everyone with the file open, each with what their viewer should show now; the
// controller pushes it to them.
function everyone(fileId, now = Date.now()) {
  const f = files.get(String(fileId));
  if (!f) return { students: [], trainers: [] };
  return {
    students: [...f.students].map(([userId, s]) => ({ userId, state: forStudent(fileId, s.groups, now) })),
    trainers: [...f.staff.values()]
      .filter((e) => e.tabs.size)
      .map((e) => ({ userId: e.userId, state: forTrainer(fileId, e.userId, now) })),
  };
}

// Viewers that went silent (browser closed, laptop asleep) are closed, and what
// nobody looks at any more is forgotten.
function sweep(now = Date.now()) {
  for (const [fileId, f] of files) {
    for (const [id, e] of f.staff) {
      const lastSeen = Math.max(0, ...e.tabs.values());
      for (const [tab, seen] of e.tabs) if (now - seen > TAB_GONE_MS) { e.tabs.delete(tab); e.places.delete(tab); }
      if (lastSeen && !e.tabs.size) close(e, lastSeen);
      if (!e.tabs.size && now - e.closedAt > KEEP_MS) f.staff.delete(id);
    }
    for (const [id, s] of f.students) if (now - s.seen > STUDENT_GONE_MS) f.students.delete(id);
    if (!f.staff.size && !f.students.size) files.delete(fileId);
  }
}

module.exports = { report, leave, watch, forStudent, forTrainer, everyone, sweep, files };
