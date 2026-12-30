const express = require("express");
const { getAssessmentGroups } = require("../../controllers/courses/moduleAssessments");
const { userAuth } = require("../../middlewares/userAuth");

const router = express.Router();

// Where the course sidebar shows module-level "Assessment" items: Course
// Structure's You Do assessment hours merged across several rows (a whole
// module or sub-module, topics, sub-topics). Returns { success, groups: [{ key, moduleId, topicIds, topics,
// anchorId, hours, wholeModule }], serverNow } in course order.
router.get("/module-assessments/groups/:courseId", userAuth, getAssessmentGroups);

module.exports = router;
