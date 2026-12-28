const express = require("express");
const { userAuth, refuseStudents } = require("../../middlewares/userAuth");
const { attachPocScope, guardCourseWrite, guardClientWrite } = require("../../middlewares/pocScope");
const {
  createCourseStructure,
  getCourseStructure,
  getCourseStructureById,
  updateCourseStructure,
  deleteCourseStructure,
  batchAddParticipants,
  deleteAddParticipants,
  deleteMultipleParticipants,
  updateParticipantEnrollment,
  setTrialParticipants,
  getCourseBatches,
  updateBatch,
  deleteBatch,
  getApprovalHierarchy,
  getApproverOptions,
  updateApprovalHierarchy,
} = require("../../controllers/courses/courseStructure");
const { messageParticipants, setParticipantsStatus, getCourseAccess, setCourseAccess } = require("../../controllers/courses/courseParticipantTools");
const router = express.Router();

// Per-route, not `router.use`, because this router owns several path prefixes
// and its `/courses/...` overlap with answerRoutes and exerciseAndQuestionRoutes.
const scoped = [userAuth, attachPocScope];

// Create: gated on `req.body.clientId` so a POC can only stand up a new course
// under a client of its own institution.
router.post("/courses-structure/create", scoped, guardClientWrite(), createCourseStructure);
router.get("/courses-structure/getAll", scoped, getCourseStructure);
router.get("/courses-structure/getById/:id", scoped, getCourseStructureById);
router.put("/courses-structure/update/:courseId", scoped, guardCourseWrite(), updateCourseStructure);
router.delete("/courses-structure/delete/:id", scoped, guardCourseWrite("id"), deleteCourseStructure);

router.post("/add-participants/:courseId", scoped, guardCourseWrite(), batchAddParticipants);
router.delete("/delete/participant/:courseId/:userId", scoped, guardCourseWrite(), deleteAddParticipants);
router.delete("/delete-participants/multiple/:courseId", scoped, guardCourseWrite(), deleteMultipleParticipants);
router.put('/update-enrollment/:courseId/:participantId', scoped, guardCourseWrite(), updateParticipantEnrollment);
router.put('/courses/:courseId/trial-participants', scoped, guardCourseWrite(), setTrialParticipants);
// Participants page: mail the selected people, and who may open the course when.
router.post('/courses/:courseId/participants/message', scoped, refuseStudents, guardCourseWrite(), messageParticipants);
router.put('/courses/:courseId/participants/status', scoped, refuseStudents, guardCourseWrite(), setParticipantsStatus);
router.get('/courses/:courseId/access', scoped, refuseStudents, guardCourseWrite(), getCourseAccess);
router.put('/courses/:courseId/access', scoped, refuseStudents, guardCourseWrite(), setCourseAccess);

router.get("/courses/:courseId/batches", scoped, getCourseBatches);
router.put("/courses/:courseId/batches/:batchId", scoped, guardCourseWrite(), updateBatch);
router.delete("/courses/:courseId/batches/:batchId", scoped, guardCourseWrite(), deleteBatch);

router.get('/approval-hierarchy/options', scoped, refuseStudents, getApproverOptions);
router.get('/courses/:courseId/approval-hierarchy', scoped, getApprovalHierarchy);
router.put('/courses/:courseId/approval-hierarchy', scoped, guardCourseWrite(), updateApprovalHierarchy);

module.exports = router;
