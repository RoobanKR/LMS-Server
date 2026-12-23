const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const { listSlidePolls, saveSlidePoll } = require("../../controllers/courses/slidePollController");
const { fileReport } = require("../../controllers/courses/fileReportController");

// The trainer's tools in a PPT / PDF / Word / video viewer:
// the poll questions of a slide, and the report on the file's MCQs and coding.
router.get("/slide-polls/:entityType/:entityId", userAuth, listSlidePolls);
router.put("/slide-polls/:entityType/:entityId", userAuth, saveSlidePoll);
router.get("/file-report/:nodeId", userAuth, fileReport);

module.exports = router;
