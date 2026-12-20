const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const { reportClass, readClass } = require("../../controllers/courses/strictModeController");

// Strict mode — in class, students can't go past the slide / page / second of a
// video the trainer has reached (controllers/courses/strictModeController.js).
router.put("/strict-mode/:fileId", userAuth, reportClass);
router.get("/strict-mode/:fileId", userAuth, readClass);

module.exports = router;
