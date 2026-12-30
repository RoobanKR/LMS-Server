const express = require("express");
const { userAuth, refuseStudents } = require("../../middlewares/userAuth");
const { attachPocScope, guardCourseWrite } = require("../../middlewares/pocScope");
const {
  getStructureApproval, finishCourseStructure,
  listPendingRequests, listRequestHistory, getRequest, approveRequest, rejectRequest, resubmitRequest,
} = require("../../controllers/courses/approvalRequests");

const router = express.Router();
const staff = [userAuth, refuseStudents];

router.get("/approval-requests/pending", staff, listPendingRequests);
router.get("/approval-requests/history", staff, listRequestHistory);
router.get("/approval-requests/:id", staff, getRequest);
router.post("/approval-requests/:id/approve", staff, approveRequest);
router.post("/approval-requests/:id/reject", staff, rejectRequest);
router.post("/approval-requests/:id/resubmit", staff, resubmitRequest);

const courseStaff = [userAuth, attachPocScope, refuseStudents, guardCourseWrite()];
router.get("/courses/:courseId/structure-approval", courseStaff, getStructureApproval);
router.post("/courses/:courseId/structure-approval/finish", courseStaff, finishCourseStructure);

module.exports = router;
