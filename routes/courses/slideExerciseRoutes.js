const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const {
  listSlideExercises,
  saveSlideExercise,
  deleteSlideExercise,
  listAttempts,
  judgeSlideQuestion,
  recordAttempt,
  courseReport,
} = require("../../controllers/courses/slideExerciseController");

// Slide exercises — programming questions on a PPT slide / PDF page
// (controllers/courses/slideExerciseController.js).
router.get("/slide-exercises/:entityType/:entityId", userAuth, listSlideExercises);
router.put("/slide-exercises/:entityType/:entityId", userAuth, saveSlideExercise);
router.delete("/slide-exercises/item/:id", userAuth, deleteSlideExercise);
router.get("/slide-exercises/item/:id/attempts", userAuth, listAttempts);
router.post("/slide-exercises/item/:id/judge", userAuth, judgeSlideQuestion);
router.post("/slide-exercises/item/:id/attempt", userAuth, recordAttempt);
// Daily Report: a course's slide exercises + attempts (trainers / admins)
router.get("/slide-exercises/course/:courseId/report", userAuth, courseReport);

module.exports = router;
