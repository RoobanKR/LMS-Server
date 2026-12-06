// ─── How many times a student may take a test ──────────────────────────────
// Exercise Settings → Attempt limit. OFF (the default) → once. ON → its
// "Attempts allowed". The same rule as the student's cards
// (client cardFormat.attemptsAllowedOf): the config of the test's own type is
// read first, since an MCQ test also carries a default programming config.
// A Mock test's Retest starts a fresh attempt, so its cap is checked when the
// Retest is asked for (attemptController.restartMockAttempt).

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const firstValue = (v) => {
  if (!v || typeof v !== 'object') return null;
  if (v instanceof Map) return v.values().next().value || null;
  if (Array.isArray(v)) return v[0] || null;
  return Object.values(v)[0] || null;
};

function attemptsAllowedOf(exercise) {
  if (!exercise) return 1;
  const qc = exercise.questionConfiguration || {};
  const type = String(exercise.exerciseType || (exercise.exerciseInformation && exercise.exerciseInformation.exerciseType) || '');
  const prog = qc.programmingQuestionConfiguration;
  const mcq = qc.mcqQuestionConfiguration;
  const other = qc.othersQuestionConfiguration;
  const order = type === 'MCQ' ? [mcq, prog, other] : type === 'Other' ? [other, prog, mcq] : [prog, mcq, other];
  const section = firstValue(exercise.sectionConfigs);
  const cfg = section
    || order.find((c) => c && (c.attemptLimitEnabled != null || num(c.submissionAttempts) > 0))
    || {};
  if (!cfg.attemptLimitEnabled) return 1;
  return Math.max(1, Math.floor(num(cfg.submissionAttempts) || num(qc.submissionAttempts) || 1));
}

module.exports = { attemptsAllowedOf };
