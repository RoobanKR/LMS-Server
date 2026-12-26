const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const { listSlidePolls, saveSlidePoll } = require("../../controllers/courses/slidePollController");
const { listNotes, addNote, changeNote, deleteNote } = require("../../controllers/courses/boardNoteController");
const { addFile } = require("../../controllers/courses/boardFileController");
const { fileReport } = require("../../controllers/courses/fileReportController");
const { listHands, myHand, raiseHand, lowerHand } = require("../../controllers/courses/raisedHandController");

// The trainer's tools in a PPT / PDF / Word / video viewer:
// the poll questions of a slide, the report on the file's MCQs and coding, and
// the whiteboard drawings saved as teacher notes (read by the students too).
router.get("/slide-polls/:entityType/:entityId", userAuth, listSlidePolls);
router.put("/slide-polls/:entityType/:entityId", userAuth, saveSlidePoll);
router.get("/file-report/:nodeId", userAuth, fileReport);
router.get("/board-notes/:fileId", userAuth, listNotes);
router.post("/board-notes/:fileId", userAuth, addNote);
router.put("/board-notes/:fileId/:noteId", userAuth, changeNote);
router.delete("/board-notes/:fileId/:noteId", userAuth, deleteNote);
// A photo or file for the whiteboard
router.post("/board-files/:fileId", userAuth, addFile);

// Private help: a student's raised hand, and the trainers' list of them
router.get("/raised-hands/:courseId", userAuth, listHands);
router.get("/raised-hands/:courseId/:fileId", userAuth, myHand);
router.put("/raised-hands/:courseId/:fileId", userAuth, raiseHand);
router.delete("/raised-hands/:courseId/:fileId", userAuth, lowerHand);

module.exports = router;
