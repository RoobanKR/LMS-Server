const express = require("express");
const router = express.Router();
const { userAuth, userAuthOptional } = require("../middlewares/userAuth");
const { 
    getAllFeedback, 
    createFeedback, 
    getFeedbackById, 
    getFeedbackByCourse, 
    updateFeedback, 
    deleteFeedback, 
    toggleFeedbackStatus, 
    getAllStudentResponses, 
    getFeedbackStatistics, 
    getQuestionResponses, 
    getCourseFeedbackStatistics, 
    submitStudentResponse,
    getStudentResponses,
    getAllStudentResponsesByCourse,
    syncAllFeedbackStatus,
    remindFeedbackStudents
} = require("../controllers/feedback");

// ==================== ADMIN/INSTRUCTOR ROUTES ====================


// Create feedback. The identity (when sent) is who submits it for approval.
router.post("/create/feedback",   userAuthOptional, createFeedback);

// Get all feedback.
//
// `userAuthOptional`, not `userAuth`: this route has always been open, and
// making it a gate now would 401 callers that work today. The identity is used
// only to NARROW the result — a student gets their own batch's forms, anyone
// unidentified gets exactly what they got before.
router.get("/getAll/feedback",   userAuthOptional, getAllFeedback);

// Get feedback by Object ID
router.get("/getByid/feedback/:id",   userAuthOptional, getFeedbackById);

// Get feedback by course
router.get("/getByCourse/feedback/course/:courseId",   userAuthOptional, getFeedbackByCourse);

// Update feedback by Object ID
router.put("/update/feedback/:id",   userAuthOptional, updateFeedback);

// Delete feedback by Object ID
router.delete("/feedback/delete/:id",   deleteFeedback);

// Toggle feedback status by Object ID
router.patch("/toggle/feedback/:id",   toggleFeedbackStatus);

// Get all student responses for a feedback by Object ID
router.get("/getAll/student/responses/:id",   getAllStudentResponses);

// Get all student responses by course
router.get("/getAll/student/responses/course/:courseId",   getAllStudentResponsesByCourse);

// Get feedback statistics by Object ID
router.get("/getAll/feedback/statistics/:id",   getFeedbackStatistics);

// Get question responses by Object ID
router.get("/getAll/feedback/questions/:id/responses",   getQuestionResponses);

// Get course feedback statistics
router.get("/getAll/feedback/statistics/course/:courseId",   getCourseFeedbackStatistics);

// Remind chosen students who haven't answered ("feedback pending" bell + live push)
router.post("/remind/feedback/:id", userAuth, remindFeedbackStudents);
// Channel-aware clients use this endpoint so an old dashboard-only server cannot deliver the wrong channel.
router.post("/remind/feedback/:id/deliver", userAuth, remindFeedbackStudents);

// ==================== STUDENT ROUTES ====================

// Submit student response by Object ID
router.post("/student/submit/feedback/:id", userAuth,   submitStudentResponse);

// Get student's own responses by Object ID
router.get("/student/:id/my-responses",   getStudentResponses);


router.post("/feedback/sync-status",  syncAllFeedbackStatus);

module.exports = router;