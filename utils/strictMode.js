// ─── Strict mode: how far the class is in a file ────────────────────────────
// Course Setup › Resource Type › PPT / PDF / Word / Video › Strict mode. While a
// trainer or admin has such a file open, the students' slides and pages are the
// trainer's own (`place`: forward and back with them), and a video can't be
// played past the second the class has reached (`limit`). Slides can also be held
// "up to" the trainer's (see WAYS). The viewers report here
// through controllers/courses/strictModeController.js; this file only keeps who
// has which file open where, and answers how far a student may go.
//
// Closed, a video is free again; slides and pages stay open up to where the
// trainer closed them, which the controller keeps in the database.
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

// How a class is held on slides, as chosen in the ⋮ beside the switch:
//   same  the students are on the trainer's slide, forward and back with them
//   upto  they may look back at earlier slides too, but not ahead of the trainer
const WAYS = ["same", "upto"];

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
  way: "same", // how the class is held (WAYS)
  wayAt: 0, // …when another one was picked during the class (0 = never)
  position: null, // slide / page / second on show now; null = not open
  since: now, // …since when (a video: since when it plays on without a jump)
  reportedAt: now,
  playing: false,
  paged: false, // slides or pages, not a video
  reached: 0, // the furthest place the class stayed at
  movedAt: 0, // last move (0 = only opened)
  activeAt: now, // last opened, moved or switched
  tabs: new Map(), // viewer id -> last seen
  places: new Map(), // viewer id -> the place on show in it
  lead: "", // …the one the class follows: the last that moved
  quiz: 0, // the slide whose Live MCQ window is open in it: its students get the questions now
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
//   r   = { tab, position, paged, playing, beat, on, way, was, quiz }
//         quiz = the Live MCQ window of this slide is open
//         beat = nothing new, only "still open"; on = the switch was used;
//         way = one of WAYS was picked;
//         was = { on, limit, way } as this viewer last heard it, for a class this
//         server doesn't know: just opened (the way this trainer picked last
//         time), or the server restarted while the viewer stayed open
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
      if (WAYS.includes(r.was.way)) e.way = r.was.way;
    }
  }
  e.groups = who.groups && who.groups.length ? who.groups.map(String) : null;
  e.paged = !!r.paged;
  const tab = String(r.tab);
  const before = e.places.get(tab);
  if (!e.tabs.has(e.lead) || (before !== undefined && before !== r.position) || typeof r.on === "boolean") e.lead = tab;
  e.tabs.set(tab, now);
  e.places.set(tab, r.position);
  if (e.lead === tab) e.quiz = r.paged && r.quiz ? r.position : 0;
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
  if (WAYS.includes(r.way)) {
    e.way = r.way;
    e.wayAt = now;
    e.activeAt = now;
  }
}

// Where to keep the class of a trainer whose viewer went away without the
// question ("Close at slide 30?"): a closed browser tab, a laptop asleep. Null
// when there is nothing to keep: a video, strict mode switched off, another
// trainer leads, an admin only looking, or a file that was just opened.
const placeToKeep = (fileId, e, now) => {
  if (!e.paged || !e.groups || !e.movedAt) return null;
  const c = classOf(fileId, e.groups, now);
  return c && c.on && c.leader === e.userId ? { userId: e.userId, groups: e.groups, place: c.place } : null;
};

// A trainer's viewer was closed. Returns the place to keep for its class, if any.
function leave(fileId, userId, tab, now = Date.now()) {
  const e = files.get(String(fileId))?.staff.get(String(userId));
  if (!e || !e.tabs.has(String(tab))) return null;
  const keep = e.tabs.size === 1 ? placeToKeep(fileId, e, now) : null;
  if (e.lead === String(tab)) e.quiz = 0;
  e.places.delete(String(tab));
  e.tabs.delete(String(tab));
  if (!e.tabs.size) close(e, now);
  return keep;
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
  const last = (at) => here.filter((e) => e[at] >= began).sort((a, b) => b[at] - a[at])[0];
  const used = last("switchedAt");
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
    way: (last("wayAt") || leader).way,
    leader: leader.userId,
    quiz: leader.quiz && leader.quiz === placeOf(leader) ? leader.quiz : 0,
    paged: leader.paged,
    playing: counted.some((e) => e.playing && e.position >= limit),
    over: now - Math.max(...here.map((e) => e.activeAt)) > OVER_MS,
  };
}

// What a student's viewer needs: the slide the class is on (a video: how far
// they may go) and whether they may look back from it, or that they are free.
function forStudent(fileId, groups, now = Date.now()) {
  const c = classOf(fileId, groups, now);
  if (!c || !c.on || (c.over && !c.paged)) return { held: false, at: now };
  // Left open for an hour: as if closed there
  if (c.over) return { held: true, closed: true, limit: c.place, at: now };
  return { held: true, limit: c.limit, place: c.place, playing: c.playing, ...(c.paged && c.way === "upto" ? { way: c.way } : {}), ...(c.quiz ? { quiz: c.quiz } : {}), at: now };
}

// What a trainer's viewer shows: the class's switch, how it is held and how far its students may go.
function forTrainer(fileId, userId, now = Date.now()) {
  const e = files.get(String(fileId))?.staff.get(String(userId));
  const c = e && classOf(fileId, e.groups, now);
  return c ? { on: c.on, limit: c.limit, place: c.place, way: c.way, at: now } : null;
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
    students: [...f.students].map(([userId, s]) => ({ userId, groups: s.groups, state: forStudent(fileId, s.groups, now) })),
    trainers: [...f.staff.values()]
      .filter((e) => e.tabs.size)
      .map((e) => ({ userId: e.userId, groups: e.groups, state: forTrainer(fileId, e.userId, now) })),
  };
}

// Viewers that went silent (browser closed, laptop asleep) are closed, and what
// nobody looks at any more is forgotten. Returns the places to keep.
function sweep(now = Date.now()) {
  const keep = [];
  for (const [fileId, f] of files) {
    for (const [id, e] of f.staff) {
      const lastSeen = Math.max(0, ...e.tabs.values());
      if (lastSeen && now - lastSeen > TAB_GONE_MS) {
        const k = placeToKeep(fileId, e, now);
        if (k) keep.push({ fileId, ...k });
      }
      for (const [tab, seen] of e.tabs) if (now - seen > TAB_GONE_MS) { e.tabs.delete(tab); e.places.delete(tab); }
      if (lastSeen && !e.tabs.size) close(e, lastSeen);
      if (!e.tabs.size && now - e.closedAt > KEEP_MS) f.staff.delete(id);
    }
    for (const [id, s] of f.students) if (now - s.seen > STUDENT_GONE_MS) f.students.delete(id);
    if (!f.staff.size && !f.students.size) files.delete(fileId);
  }
  return keep;
}

module.exports = { report, leave, watch, forStudent, forTrainer, everyone, sweep, files };
