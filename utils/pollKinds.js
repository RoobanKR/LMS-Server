// ─── The kinds of poll a course offers ──────────────────────────────────────
// Course Setup › Resource Type › Poll, for PPT, PDF, Word and Video each on its own:
// the trainer's "Create a poll" window shows the ticked kinds only. It is stored as
// the list `pollKinds`; an empty one: no polls in this type of file. A course where
// it was never set has none stored: all kinds, unless MCQ is off, as before there was
// this choice (Client: poll/pollKinds.ts).
const picked = require("./pollVotes");
const typed = require("./pollTexts");

const POLL_KINDS = [...picked.KINDS, ...Object.keys(typed.KINDS)];

/** From the course form, sent as text fields: key[0], key[1] … or, with none ticked,
 *  key alone and empty. Not sent: undefined, so that nothing is stored */
const pollKindsFrom = (body, key) => {
  const sent = [];
  for (let i = 0; body[`${key}[${i}]`] !== undefined; i++) sent.push(body[`${key}[${i}]`]);
  if (!sent.length && body[key] === undefined) return undefined;
  return POLL_KINDS.filter((k) => sent.includes(k));
};

module.exports = { POLL_KINDS, pollKindsFrom };
