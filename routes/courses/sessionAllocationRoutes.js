const express = require("express");
const { getSessionAllocation, saveSessionAllocation } = require("../../controllers/courses/sessionAllocation");
const { userAuth, refuseStudents } = require("../../middlewares/userAuth");

const router = express.Router();

// Course Structure › Allocate session hours. Staff only: no student screen uses it.
router.get("/session-allocation/:courseId", userAuth, refuseStudents, getSessionAllocation);
router.post("/session-allocation/save", userAuth, refuseStudents, saveSessionAllocation);

module.exports = router;
