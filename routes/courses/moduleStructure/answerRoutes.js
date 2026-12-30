const express = require("express");
const router = express.Router();
const {
  submitAnswer,
  getAllUsers,
  evaluateStudentAnswer,
  submitMultipleFiles,
  getPreviousSubmission,
  persistAiTestCases,
  rerunSubmissions,
  getRerunContext,
} = require("../../../controllers/courses/moduleStructure/answer");
const {
  startAttempt,
  getAttemptState,
  listOpenAttempts,
  setCurrentQuestion,
  heartbeatAttempt,
  finaliseAttempt,
  restartMockAttempt,
  requestResume,
  approveResume,
  rejectResume,
} = require("../../../controllers/courses/moduleStructure/attemptController");
const {
  claimExamDevice,
  releaseExamDevice,
  listExamDeviceLocks,
} = require("../../../controllers/courses/moduleStructure/examDeviceLockController");
const { userAuth } = require("../../../middlewares/userAuth");
const { requireStaff } = require("../../../middlewares/requireStaff");
const { refuseClosedCourse } = require("../../../utils/courseAccess");

const {
  getAnswerByQuestionId,
} = require("../../../controllers/courses/moduleStructure/answer");

router.post("/courses/answers/submit", userAuth, submitAnswer);

// ── Assessment Recovery & Resume ──────────────────────────────────────────
// Idempotent attempt lifecycle. See attemptController.js for the contract.
// A closed course starts no test. Saving and submitting stay open, so a student
// still inside a test when the course closes does not lose their work.
router.post("/courses/attempt/start", userAuth, refuseClosedCourse((req) => req.body?.courseId), startAttempt);
router.get("/courses/attempt/state", userAuth, getAttemptState);
// The caller's attempts under way, for the assessment list's "Resume".
router.get("/courses/attempt/open", userAuth, listOpenAttempts);
router.patch("/courses/attempt/current-question", userAuth, setCurrentQuestion);
// The open test page's heartbeat: the clock runs while the test is open.
router.patch("/courses/attempt/heartbeat", userAuth, heartbeatAttempt);
router.post("/courses/attempt/submit", userAuth, finaliseAttempt);
// Mock / practice "Retest" - clears the caller's own finished attempt.
router.post("/courses/attempt/restart-mock", userAuth, restartMockAttempt);
// Permission gate — student requests, trainer approves/rejects
router.post("/courses/attempt/request-resume", userAuth, requestResume);
router.post("/courses/attempt/approve-resume", userAuth, requireStaff, approveResume);
router.post("/courses/attempt/reject-resume", userAuth, requireStaff, rejectResume);
// One system per test (We Do and You Do): the open test page claims it, any
// other system the student logs in on is refused. See utils/examDeviceLock.js.
router.post("/courses/attempt/device-claim", userAuth, claimExamDevice);
router.post("/courses/attempt/device-release", userAuth, releaseExamDevice);
router.get("/courses/attempt/device-locks", userAuth, listExamDeviceLocks);

router.get("/users/answer/:courseId", userAuth, requireStaff, getAllUsers);

router.post("/users/update/submission-score", userAuth, requireStaff, evaluateStudentAnswer);

router.get("/courses/answers/single", userAuth, getAnswerByQuestionId);

router.post(
  "/courses/answers/submit-multiple-files",
  userAuth,
  submitMultipleFiles,
);
router.get(
  "/courses/answers/previous-submission",
  userAuth,
  getPreviousSubmission,
);
// Persist AI-generated test cases on the question doc (fire-and-forget from
// the first student's Submit; every subsequent student reuses these).
router.post(
  "/courses/answers/persist-ai-test-cases",
  userAuth,
  persistAiTestCases,
);

// Rerun — bulk re-score submissions against current question test cases / AI
// prompt. Actual code execution + AI eval runs in the teacher's browser; this
// endpoint just persists the batch of results and pushes previous scores to
// scoreHistory[]. See answer.js:rerunSubmissions for the full contract.
router.post("/courses/answers/rerun", userAuth, requireStaff, rerunSubmissions);

// Rerun context — questions eligible for rerun (with recently-edited flag)
// plus every student's stored code, for the client-side batch runner.
router.get(
  "/courses/exercises/:exerciseId/rerun-context",
  userAuth, requireStaff,
  getRerunContext,
);

module.exports = router;
