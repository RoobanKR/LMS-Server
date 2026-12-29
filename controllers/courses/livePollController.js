const { isStaffUser } = require("../../utils/staffAccess");
const { isPocUser } = require("../../utils/pocScope");
const poll = require("../../utils/livePoll");

// Live poll (see utils/livePoll.js). The trainer's poll window says what it
// shows (PUT, signed in); phones read and answer without signing in (GET / POST
// /live-poll/:code) and hear every change on the socket room poll-<code>.

const msg = (value, key = "error") => ({ message: [{ key, value }] });

// Everyone on the poll's page hears a change; with many votes coming in, at
// most every 300 ms. Ideas and questions go to every phone whole: once a second.
const SEND_GAP_MS = 300;
const LIST_GAP_MS = 1000;
const LISTS = new Set(["ideas", "qna"]);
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
  const wait = (LISTS.has(poll.kindOn(poll.get(code))) ? LIST_GAP_MS : SEND_GAP_MS) - (Date.now() - (sentAt.get(code) || 0));
  if (wait <= 0) send();
  else waiting.set(code, setTimeout(send, wait));
}

// "2 people typing" goes away again when they stop.
const typing = new Map(); // code -> timer
function watchTyping(code) {
  const left = typing.has(code) ? 0 : poll.typingLeft(poll.get(code));
  if (!left) return;
  const look = () => {
    typing.delete(code);
    broadcast(code);
    watchTyping(code);
  };
  typing.set(code, setTimeout(look, left + 20));
}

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
    if (before !== undefined && before !== short) broadcast(code);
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

const mayRun = async (user) => {
  const [staff, poc] = await Promise.all([isStaffUser(user), isPocUser(user)]);
  return staff && !poc;
};

// PUT /live-poll  { code, question | null, open, reveal, hide: { word, off } }
// The trainer's poll window: the question it shows (null: only the QR code),
// whether its voting is open and its answer shown, and a typed answer to take off
// the screen (off: false puts it back).
exports.present = async (req, res) => {
  try {
    if (!(await mayRun(req.user))) return res.status(403).json(msg("Only trainers and admins can run a poll"));
    const b = req.body || {};
    const s = poll.claim(req.user._id, b.code);
    if (b.question !== undefined) poll.show(s, b.question);
    poll.setFlags(s, { open: b.open, reveal: b.reveal });
    if (b.hide) poll.hide(s, b.hide);
    broadcast(s.code);
    return res.json({ data: { ...poll.stateOf(s), tallies: poll.tallies(s) } });
  } catch (err) {
    if (err.status === 400) return res.status(400).json(msg(err.message));
    console.error("live poll:", err);
    return res.status(500).json(msg("Could not update the poll"));
  }
};

// GET /live-poll — the trainer's own: every typed answer to the question on show, with
// the names that were given and the ones taken off the screen.
exports.answers = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (!(await mayRun(req.user))) return res.status(403).json(msg("Only trainers and admins can see the answers"));
    return res.json({ data: { words: poll.answersOf(poll.ownedBy(req.user._id)) } });
  } catch (err) {
    console.error("live poll answers:", err);
    return res.status(500).json(msg("Could not load the answers"));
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

// `whyNot`: what the phone says when it didn't go through, by the kind of question
const fromPhone = (take, whyNot) => (req, res) => {
  res.set("Cache-Control", "no-store");
  if (tooMany(req)) return res.status(429).json(msg("Too many requests, try again in a moment"));
  const code = String(req.params.code || "");
  const b = req.body || {};
  const r = poll.CODE_RE.test(code) ? take(code, b) : { error: "gone" };
  if (r.error === "gone") return res.status(404).json(msg("No live poll has this code"));
  const data = poll.stateOf(r.s, String(b.device || ""));
  if (r.error) {
    const why = { device: "Open the poll page again", moved: "That question is over. Here is the one on screen now", ...whyNot(poll.kindOn(r.s)) };
    return res.status(409).json({ ...msg(why[r.error]), data });
  }
  broadcast(code);
  return res.json({ data });
};

// POST /live-poll/:code/vote  { device, key, option: i | [i] }  (no sign-in)
// What was picked: an option, or a list of them (utils/pollVotes.js).
exports.vote = fromPhone((code, b) => poll.vote(code, b.device, b.key, b.option), (kind) => ({
  closed: "Voting is closed",
  option: { multiple_select: "Pick at least one option", ordering: "Put all of them in order first", matching: "Match all of them first" }[kind] || "Pick one of the options",
  full: "This poll has no room for more votes",
}));

// POST /live-poll/:code/word  { device, key, text, name }  (no sign-in)
// What was typed (utils/pollTexts.js).
exports.word = fromPhone((code, b) => poll.say(code, b.device, b.key, { text: b.text, name: b.name }), (kind) => ({
  closed: "Answers are closed",
  number: "Type a number",
  ...(kind === "cloud"
    ? {
        empty: "Type a word first",
        removed: "Your trainer took this word off the screen. Try another one",
        enough: "This phone has sent all the words it can",
        full: "This word cloud has no room for more words",
      }
    : {
        empty: "Type your answer first",
        removed: "Your trainer took this one off the screen. Try another one",
        enough: `This phone has sent all the ${kind === "qna" ? "questions" : "ideas"} it can`,
        full: "This poll has no room for more answers",
      }),
}));

// POST /live-poll/:code/like  { device, key, id, on }  (no sign-in)
// An idea or a question of the others.
exports.like = fromPhone((code, b) => poll.like(code, b.device, b.key, b.id, b.on !== false), () => ({
  closed: "Answers are closed",
  own: "This one is yours",
  removed: "Your trainer took this one off the screen",
  full: "This one can't get more likes",
}));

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
  socket.on("poll:typing", (d) => {
    const code = String((d && d.code) || "");
    if (!poll.CODE_RE.test(code) || !poll.type(code, d.device)) return;
    broadcast(code);
    watchTyping(code);
  });
  socket.on("poll:leave", (code) => {
    if (poll.CODE_RE.test(String(code || ""))) socket.leave(`poll-${code}`);
  });
};
