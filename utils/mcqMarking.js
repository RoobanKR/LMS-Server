// Marks an MCQ answer of a We Do / You Do exercise against the stored question.
//
// The browser used to mark it and send the score. A student's page no longer
// has the correct answers (utils/studentQuestions.js), and a score it sends is
// not used. The answer arrives as `code`, as components/YouDo/mcq.tsx sends it:
// the option's text (several joined with " || "), "true" / "false", the text or
// number typed, or JSON for matching [{left,right}] and ordering
// [{itemId,order}]. The rules are the ones that page marked by.

const list = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (v == null ? "" : String(v));
const parse = (v) => { try { return list(JSON.parse(v)); } catch { return []; } };

const STOPWORDS = new Set("the a an is are was were be been being and or of to in on at for with it its this that as by from will can has have had not but they their there then than these those which what when where who how also into about over after before between out up down off again more most some such only own same so too very just should now do does did you your we our he she his her them if because while during each few both any all no nor other here why am i me my".split(" "));
// Letters and digits of any language: with a-z only, a Tamil answer never matched.
const words = (s) => (str(s).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []);
const keyWords = (s) => new Set(words(s).filter((w) => w.length > 2 && !STOPWORDS.has(w)));
const tight = (s) => str(s).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/** The expected answer itself, or at least 70 % of its key words. */
function textRight(said, expected) {
  if (!tight(expected) || !tight(said)) return false;
  if (tight(said) === tight(expected)) return true;
  const want = keyWords(expected);
  if (!want.size) return false;
  const has = new Set(words(said));
  return [...want].filter((w) => has.has(w)).length / want.size >= 0.7;
}

const isMcqQuestion = (q) =>
  !!q && (str(q.questionType).toLowerCase() === "mcq" || (!q.questionType && !!q.mcqQuestionType));

function isRight(q, code) {
  const type = str(q.mcqQuestionType) || "multiple_choice";
  const said = str(code);
  const options = list(q.mcqQuestionOptions);
  const right = new Set(options.filter((o) => o && o.isCorrect === true).map((o) => str(o.text)));
  switch (type) {
    case "multiple_select":
    case "checkboxes": {
      const picks = new Set(said.split(" || "));
      return right.size > 0 && picks.size === right.size && [...picks].every((p) => right.has(p));
    }
    case "true_false":
      return typeof q.trueFalseAnswer === "boolean" && said === String(q.trueFalseAnswer);
    case "short_answer":
      return textRight(said, q.shortAnswer);
    case "essay":
      return textRight(said, q.essayAnswer || q.shortAnswer);
    case "numeric": {
      const n = Number(said), want = Number(q.numericAnswer || 0);
      return Number.isFinite(n) && Math.abs(n - want) <= Math.abs(Number(q.numericTolerance) || 0) + 1e-9 * Math.max(1, Math.abs(want));
    }
    case "matching": {
      const given = parse(said), pairs = list(q.matchingPairs);
      return pairs.length > 0 && given.length === pairs.length &&
        pairs.every((p) => given.find((g) => str(g?.left) === str(p.left))?.right === p.right);
    }
    case "ordering": {
      const given = parse(said), items = list(q.orderingItems);
      return items.length > 0 && given.length === items.length && new Set(given.map((g) => str(g?.itemId))).size === items.length &&
        given.every((g) => { const it = items.find((i) => str(i._id) === str(g?.itemId)); return !!it && Number(it.order) === Number(g.order); });
    }
    default:
      return right.has(said);
  }
}

/** The question's marks: its section's, else the exercise's, else its own. */
function marksOf(exercise, q) {
  const positive = (...values) => values.map(Number).find((n) => Number.isFinite(n) && n > 0);
  const sid = str(q.sectionId);
  if (sid) {
    const entriesOf = (raw) => (raw instanceof Map ? [...raw.entries()] : Array.isArray(raw) ? raw.map((s) => [null, s]) : Object.entries(raw || {}));
    const hit = [...entriesOf(exercise?.sectionConfigs), ...entriesOf(exercise?.sections)].find(([key, s]) => [key, s?.name, s?.sectionName, s?.id, s?.sectionId].some((k) => k != null && String(k) === sid));
    if (hit) return positive(hit[1]?.mcqConfig?.scoreSettings?.equalDistribution, hit[1]?.marksPerQuestion) || 10;
  }
  const cfg = exercise?.questionConfiguration?.mcqQuestionConfiguration;
  return positive(cfg?.marksPerQuestion, q.mcqQuestionScore, cfg?.scoreSettings?.equalDistribution) || 10;
}

/** → { score, status } for an answer to an MCQ question. */
function markMcq({ exercise, question, code, status }) {
  if (!str(code).trim()) return { score: 0, status: status === "solved" ? "attempted" : status };
  const ok = isRight(question, code);
  return { score: ok ? marksOf(exercise, question) : 0, status: ok ? "solved" : "attempted" };
}

module.exports = { markMcq, isMcqQuestion, isRight, marksOf, textRight };
