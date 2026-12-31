const express = require("express");
const router = express.Router();
const { userAuth } = require("../../middlewares/userAuth");
const { present, answers, read, vote, word, like } = require("../../controllers/courses/livePollController");

// Live poll — a slide's poll questions voted on from phones in class
// (controllers/courses/livePollController.js). The trainer's window signs in;
// the vote page is open to anyone with the code.
router.put("/live-poll", userAuth, present);
router.get("/live-poll", userAuth, answers);
router.get("/live-poll/:code", read);
router.post("/live-poll/:code/vote", vote);
router.post("/live-poll/:code/word", word);
router.post("/live-poll/:code/like", like);

module.exports = router;
