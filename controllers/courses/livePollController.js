const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const poll = require("../../utils/livePoll");
const strictClass = require("./strictModeController");

// Live poll (see utils/livePoll.js). The trainer's poll window says what it
// shows (PUT, signed in); phones read and vote without signing in (GET / POST
// /live-poll/:code) and hear every change on the socket room poll-<code>.

const msg = (value, key = "error") => ({ message: [{ key, value }] });

// Everyone on the poll's page hears a change; with many votes coming in, at
// most every 300 ms.
const SEND_GAP_MS = 300;
const sentAt = new Map();
const waiting = new Map();
function broadcast(code) {
  if (!global.io || waiting.has(code)) return;
  const send = () => {
    waiting.delete(code);
    sentAt.set(code, Date.now());
    const s = poll.get(code);
    if (s) global.io.to(`poll-${code}`).emit("poll:state", poll.stateOf(s));
  };
  const wait = SEND_GAP_MS - (Date.now() - (sentAt.get(code) || 0));
  if (wait <= 0) send();
  else waiting.set(code, setTimeout(send, wait));
}

// A question from a strict-mode file came or went: its students' viewers hear it.
const tellFiles = (...fileIds) => {
  for (const f of new Set(fileIds.filter(Boolean))) strictClass.tellEveryone(f);
};

// Phones that left are no longer counted; a trainer's window that went away
// leaves nothing live. Whoever this concerns hears it.
const SWEEP_MS = 15 * 1000;
const lastSeen = new Map(); // code -> what was last sent, in short
setInterval(() => {
  const now = Date.now();
  poll.sweep(now);
  for (const [code, s] of poll.sessions) {
    const st = poll.stateOf(s, undefined, now);
    const short = `${st.here}|${st.question ? st.question.key : ""}`;
    const before = lastSeen.get(code);
    if (before !== undefined && before !== short) {
      broadcast(code);
      // The trainer's window went away: its question is over for the students too
      const keyBefore = before.split("|")[1];
      if (keyBefore && !st.question) tellFiles((s.questions.get(keyBefore) || {}).fileId);
    }
    lastSeen.set(code, short);
  }
  for (const code of lastSeen.keys()) if (!poll.sessions.has(code)) lastSeen.delete(code);
  for (const code of sentAt.keys()) if (!poll.sessions.has(code)) sentAt.delete(code);
}, SWEEP_MS).unref();

// Phones vote without signing in: a cap per network address, high enough for a
// classroom behind one address, against a script flooding the server.
const WINDOW_MS = 10 * 1000;
const MAX_PER_WINDOW = 600;
const hits = new Map();
const tooMany = (req) => {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip || "";
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now - h.since > WINDOW_MS) hits.set(ip, (h = { since: now, n: 0 }));
  h.n += 1;
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.since > WINDOW_MS) hits.delete(k);
  return h.n > MAX_PER_WINDOW;
};

// PUT /live-poll  { code, question | null, open, reveal }
// The trainer's poll window: the question it shows (null: only the QR code),
// and whether its voting is open and its answer shown.
exports.present = async (req, res) => {
  try {
    const [staff, poc] = await Promise.all([isStaffUser(req.user), isPocUser(req.user)]);
    if (!staff || poc) return res.status(403).json(msg("Only trainers and admins can run a poll"));
    const b = req.body || {};
    const s = poll.claim(req.user._id, b.code);
    const before = poll.liveFileOf(s);
    if (b.question !== undefined) poll.show(s, b.question);
    poll.setFlags(s, { open: b.open, reveal: b.reveal });
    broadcast(s.code);
    tellFiles(before, poll.liveFileOf(s));
    return res.json({ data: { ...poll.stateOf(s), tallies: poll.tallies(s) } });
  } catch (err) {
    if (err.status === 400) return res.status(400).json(msg(err.message));
    console.error("live poll:", err);
    return res.status(500).json(msg("Could not update the poll"));
  }
};

// GET /live-poll/:code?device=  (no sign-in) — the vote page.
exports.read = (req, res) => {
  res.set("Cache-Control", "no-store");
  if (tooMany(req)) return res.status(429).json(msg("Too many requests, try again in a moment"));
  const code = String(req.params.code || "");
  const r = poll.CODE_RE.test(code) ? poll.join(code, req.query.device) : null;
  if (!r) return res.status(404).json(msg("No live poll has this code"));
  if (r.fresh) broadcast(code);
  return res.json({ data: poll.stateOf(r.s, String(req.query.device || "")) });
};

// POST /live-poll/:code/vote  { device, key, option }  (no sign-in)
exports.vote = (req, res) => {
  res.set("Cache-Control", "no-store");
  if (tooMany(req)) return res.status(429).json(msg("Too many requests, try again in a moment"));
  const code = String(req.params.code || "");
  const { device, key, option } = req.body || {};
  const r = poll.CODE_RE.test(code) ? poll.vote(code, device, key, option) : { error: "gone" };
  if (r.error === "gone") return res.status(404).json(msg("No live poll has this code"));
  const data = poll.stateOf(r.s, String(device || ""));
  if (r.error) {
    const why = {
      device: "Open the poll page again",
      moved: "That question is over. Here is the one on screen now",
      closed: "Voting is closed",
      option: "Pick one of the options",
      full: "This poll has no room for more votes",
    }[r.error];
    return res.status(409).json({ ...msg(why), data });
  }
  broadcast(code);
  return res.json({ data });
};

// Socket: a phone (or the trainer's window) on the poll's page joins its room.
// Phones say so again every 30 s to stay counted.
exports.registerLivePollSocket = (socket) => {
  socket.on("poll:join", (d) => {
    const code = String((d && d.code) || "");
    if (!poll.CODE_RE.test(code)) return;
    const r = poll.join(code, d && d.device);
    if (!r) return socket.emit("poll:state", { code, gone: true });
    socket.join(`poll-${code}`);
    socket.emit("poll:state", poll.stateOf(r.s, d && d.device !== undefined ? String(d.device) : undefined));
    if (r.fresh) broadcast(code);
  });
  socket.on("poll:leave", (code) => {
    if (poll.CODE_RE.test(String(code || ""))) socket.leave(`poll-${code}`);
  });
};
