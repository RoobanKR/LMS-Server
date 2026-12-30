const express = require("express");
const router = express.Router();
const { userAuth } = require("../../../middlewares/userAuth");
const { requireStaff } = require("../../../middlewares/requireStaff");
// Students get exercises without the answers, and a test's questions only once it opens.
const { shieldStudentReads } = require("../../../utils/studentQuestions");
const {
  addExercise,
  updateExercise,
  deleteExercise,
  getExercises,
  addQuestion,
  getQuestions,
  getQuestionById,
  updateQuestion,
  deleteQuestion,
  reorderQuestions,
  lockExercise,
  getExerciseStatus,
  getCourseExercisesWithUserScores,
  getEnrolledStudentsForExercise,
  getStudentExerciseQuestions,
  getCourseExercisesAdminView,
  getUserExerciseGradeAnalytics,
  getExerciseById,
  addMCQQuestions,
  updateMCQQuestion,
  deleteMCQQuestion,
  uploadQuestionImage,
  uploadQuestionFile,
  addYouDoExercise,
  updateYouDoExercise,
  getYouDoExercises,
  setYouDoExerciseVisibility,
  saveAssessmentRecording,
  listPendingApprovals,
  approveExerciseStep,
  rejectExerciseStep,
  resubmitExerciseForApproval,
  getCourseApprovalsOverview,
  approveQuestion,
  approveAllQuestions,
  rejectQuestion,
  raiseQuestionQuery,
  resolveQuestionQuery,
} = require("../../../controllers/courses/moduleStructure/exerciseAndQuestion");
const {
  parseBulkDocument,
  insertBulkQuestions,
  downloadTemplate,
} = require("../../../controllers/courses/moduleStructure/Bulkmcqcontroller");

// We Do Routes can be added here in future

router.put("/exercise/add/:type/:id", userAuth, requireStaff, addExercise);

// Update a specific exercise by ID
router.put("/exercise/update/:type/:id/:exerciseId", userAuth, requireStaff, updateExercise);

// Delete a specific exercise by ID
router.delete(
  "/exercise/delete/:type/:id/:exerciseId",
  userAuth, requireStaff,
  deleteExercise,
);

// Get exercises by subcategory
router.get("/exercise/get/:type/:id", userAuth, shieldStudentReads, getExercises);

router.post(
  "/question-add/:type/:id/exercise/:exerciseId",
  userAuth, requireStaff,
  addQuestion,
);

// Get all questions for an exercise
router.get("/questions-get/:type/:id/:exerciseId", userAuth, shieldStudentReads, getQuestions);

// Get single question by ID
router.get(
  "/exercise/:exerciseId/question/:questionId/question-getByid",
  userAuth, shieldStudentReads,
  getQuestionById,
);

// Update question
router.put(
  "/question-update/:type/:id/:exerciseId/:questionId",
  userAuth, requireStaff,
  updateQuestion,
);

// Delete question
router.delete(
  "/question-delete/:type/:id/:exerciseId/:questionId",
  userAuth, requireStaff,
  deleteQuestion,
);

// Reorder questions (Question view ↑ / ↓) — the order students get
router.put(
  "/questions-reorder/:type/:id/:exerciseId",
  userAuth, requireStaff,
  reorderQuestions,
);


// Route for getting all exercises with user scores
router.get(
  '/course/:courseId/exercises-with-scores',
  userAuth, shieldStudentReads,
  getCourseExercisesWithUserScores
);


router.get('/course/:courseId/exercises', userAuth, shieldStudentReads, getCourseExercisesAdminView); // NEW ROUTE
router.get('/exercises/:courseId/:exerciseId/students', userAuth, shieldStudentReads, getEnrolledStudentsForExercise); // NEW ROUTE


router.get(
  '/course/:courseId/student/:studentId/exercise/:exerciseId/questions',
  userAuth, shieldStudentReads,
  getStudentExerciseQuestions
);

router.get(
  '/analytics/exercise/:exerciseId',
  userAuth, shieldStudentReads,
  getUserExerciseGradeAnalytics
);
 

router.post("/exercise/lock", userAuth, lockExercise);
// 2. Check Exercise Status
router.get("/exercise/status", userAuth, getExerciseStatus);
// 3. Save proctoring screen-recording URL (client uploads to VPS storage, sends URL here)
router.post("/assessment/recording", userAuth, saveAssessmentRecording);

router.get("/exercise/:exerciseId", userAuth, shieldStudentReads, getExerciseById);


router.post(
  "/mcq-question-add/:type/:id/exercise/:exerciseId",
  userAuth, requireStaff,
  addMCQQuestions,
);


router.post("/bulk-upload/parse/:type/:id/exercise/:exerciseId", userAuth, requireStaff, parseBulkDocument);
router.post("/bulk-upload/insert/:type/:id/exercise/:exerciseId", userAuth, requireStaff, insertBulkQuestions);
router.get("/bulk-upload/template/:format", downloadTemplate);
router.put(
  '/:type/:id/exercise/:exerciseId/mcq/question/:questionId',
  userAuth, requireStaff,
  updateMCQQuestion
);  

router.delete(
  '/:type/:id/exercise/:exerciseId/mcq/question/:questionId',
  userAuth, requireStaff,
  deleteMCQQuestion
);

router.post('/upload/question-image', userAuth, uploadQuestionImage);
router.post('/upload/question-file', userAuth, uploadQuestionFile);


//  You Do Routes can be added here in future
router.put("/you-do/exercise/add/:type/:id", userAuth, requireStaff, addYouDoExercise);

router.put("/you-do/exercise/update/:type/:id/:exerciseId", userAuth, requireStaff, updateYouDoExercise);

router.get("/you-do/exercise/getAll/:type/:id", userAuth, shieldStudentReads, getYouDoExercises);

// Assessment card ⋮ Hide from students / Show to students — body { subcategory, show }
router.put("/you-do/exercise/visibility/:type/:id/:exerciseId", userAuth, requireStaff, setYouDoExerciseVisibility);

// Approval workflow
router.get("/approvals/pending", userAuth, listPendingApprovals);
router.get("/courses/:courseId/approvals/overview", userAuth, getCourseApprovalsOverview);
router.post("/exercise/approve", userAuth, approveExerciseStep);
router.post("/exercise/reject", userAuth, rejectExerciseStep);
router.post("/exercise/resubmit", userAuth, resubmitExerciseForApproval);
router.post("/exercise/question/approve", userAuth, approveQuestion);
router.post("/exercise/question/approve-all", userAuth, approveAllQuestions);
router.post("/exercise/question/reject", userAuth, rejectQuestion);
router.post("/exercise/question/query", userAuth, raiseQuestionQuery);
router.post("/exercise/question/resolve-query", userAuth, resolveQuestionQuery);

module.exports = router;
