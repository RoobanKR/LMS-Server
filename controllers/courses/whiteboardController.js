const User = require("../../models/UserModel");
const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const wb = require("../../utils/whiteboard");
const { courseOf } = require("./strictModeController");

// Whiteboard (see utils/whiteboard.js) on the existing socket connection:
//   trainer   board:open  { courseId, fileId, kind, have }  -> { ok, state }
//             board:op    { courseId, fileId, op }
//             board:leave { courseId, fileId, forget }    forget: the drawing is done with
//   student   board:watch { courseId, fileId, kind }        -> { ok, state | null }
//             board:unwatch { courseId, fileId }
//   from here board:state { fileId, state | null }          whose board, all of it
//             board:op    { fileId, op }                    one change
//             board:notes { fileId }                        the saved notes changed
// Only trainers and admins get a board of their own: board:op from a socket
// that was not let in by board:open is ignored.

const KINDS = ["ppt", "pdf"];
// A trainer whose connection dropped: the students keep the drawing this long.
const GRACE_MS = 20 * 1000;

const keyOf = (d) => {
  const courseId = String(d?.courseId || ""), fileId = String(d?.fileId || "");
  return /^[a-f\d]{24}$/i.test(courseId) && fileId && fileId.length <= 100 ? `${courseId}:${fileId}` : null;
};
const fileOf = (key) => key.slice(key.indexOf(":") + 1);
const roomOf = (key, b) => `board-${key}-${b.userId}`;

// Students looking at a file: key -> Map<socket, { groups, board }>
const watchers = new Map();

// Whose board does each of them see now? Sent when it is another one.
const choose = (key, socket, w) => {
  const b = wb.boardFor(key, w.groups, GRACE_MS);
  if (b === w.board) return false;
  if (w.board) socket.leave(roomOf(key, w.board));
  if (b) socket.join(roomOf(key, b));
  w.board = b;
  return true;
};
const chooseAll = (key) => {
  for (const [socket, w] of watchers.get(key) || []) {
    if (choose(key, socket, w)) socket.emit("board:state", { fileId: fileOf(key), state: w.board && wb.stateOf(w.board) });
  }
};

setInterval(() => {
  wb.sweep();
  for (const key of watchers.keys()) chooseAll(key);
}, 10 * 1000).unref();

// A teacher note was saved, renamed or deleted: the open viewers read them again
exports.tellNotes = (courseId, fileId) => {
  for (const socket of (watchers.get(`${courseId}:${fileId}`) || new Map()).keys()) socket.emit("board:notes", { fileId });
};

const reply = (ack, data) => { if (typeof ack === "function") ack(data); };

exports.registerWhiteboardSocket = (socket) => {
  const mine = new Map(); // key -> the board this trainer's socket draws on
  const asked = new Map(); // key -> the newest open / watch, so one left meanwhile stays left

  const leave = (key) => {
    const b = mine.get(key);
    mine.delete(key);
    if (!b) return;
    socket.leave(roomOf(key, b));
    wb.close(b, socket.id);
  };
  const unwatch = (key) => {
    const list = watchers.get(key);
    const w = list?.get(socket);
    if (!w) return;
    if (w.board) socket.leave(roomOf(key, w.board));
    list.delete(socket);
    if (!list.size) watchers.delete(key);
  };

  const enter = (work) => async (d, ack) => {
    const key = keyOf(d);
    if (!key || !socket.userId || !KINDS.includes(d.kind)) return reply(ack, { ok: false });
    const turn = {};
    asked.set(key, turn);
    try {
      const user = await User.findById(socket.userId);
      const course = user && (await courseOf(d.courseId, d.kind, "whiteboard"));
      if (!course?.board[d.kind]) return reply(ack, { ok: false });
      const answer = await work(key, d, user, course, () => asked.get(key) === turn && socket.connected);
      return reply(ack, answer);
    } catch (err) {
      console.error("whiteboard:", err);
      return reply(ack, { ok: false, again: true });
    }
  };

  socket.on("board:open", enter(async (key, d, user, course, still) => {
    const [staff, poc] = await Promise.all([isStaffUser(user), isPocUser(user)]);
    if (!staff || poc || !still()) return { ok: false };
    const b = wb.open(key, user._id, course.batchesOf(user._id), socket.id);
    mine.set(key, b);
    socket.join(roomOf(key, b));
    chooseAll(key);
    // After a dropped connection the viewer usually has everything already
    const same = d.have && d.have.epoch === b.epoch && d.have.rev === b.rev;
    return { ok: true, same: !!same, state: same ? null : wb.stateOf(b) };
  }));

  socket.on("board:op", (d) => {
    const key = keyOf(d);
    const b = key && mine.get(key);
    if (!b) return;
    const op = wb.apply(b, d.op);
    // The trainer's other tabs count the changes too, so they hear every one
    socket.to(roomOf(key, b)).emit("board:op", { fileId: fileOf(key), op: op || { a: "none" } });
    if (op?.a === "view") chooseAll(key);
  });

  socket.on("board:leave", (d) => {
    const key = keyOf(d);
    if (!key) return;
    asked.delete(key);
    const b = mine.get(key);
    leave(key);
    // Closed on purpose: the students' view goes back to the file right away
    if (b && !b.sockets.size) b.shown = false;
    if (b && d.forget === true) wb.forget(key, b);
    chooseAll(key);
  });

  socket.on("board:watch", enter(async (key, d, user, course, still) => {
    if (!still()) return { ok: false };
    unwatch(key);
    const w = { groups: course.batchesOf(user._id), board: null };
    if (!watchers.has(key)) watchers.set(key, new Map());
    watchers.get(key).set(socket, w);
    choose(key, socket, w);
    return { ok: true, state: w.board && wb.stateOf(w.board) };
  }));

  socket.on("board:unwatch", (d) => {
    const key = keyOf(d);
    if (!key) return;
    asked.delete(key);
    unwatch(key);
  });

  socket.on("disconnect", () => {
    asked.clear();
    for (const key of [...mine.keys()]) leave(key);
    for (const key of [...watchers.keys()]) unwatch(key);
  });
};
