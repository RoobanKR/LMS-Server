const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const { present, read, vote } = require("../../controllers/courses/livePollController");

// Live poll — a slide's MCQs voted on from phones in a strict-mode class
// (controllers/courses/livePollController.js). The trainer's window signs in;
// the vote page is open to anyone with the code.
router.put("/live-poll", userAuth, present);
router.get("/live-poll/:code", read);
router.post("/live-poll/:code/vote", vote);

module.exports = router;
