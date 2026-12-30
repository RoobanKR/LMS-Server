const express = require('express');
const router = express.Router();
const { userAuth } = require('../../../middlewares/userAuth');
const { trackStructureChange, fromNode } = require('../../../utils/structureChanges');
const SubTopic1 = require('../../../models/Courses/moduleStructure/subTopicModal');
const { createSubTopic, getAllSubTopics, getSubTopicById, updateSubTopic, deleteSubTopic } = require('../../../controllers/courses/moduleStructure/subTopic');

// Routes
router.post('/sub-topic/create',userAuth, createSubTopic);
router.get('/sub-topic/getAll',userAuth, getAllSubTopics);
router.get('/sub-topic/getByid/:id',userAuth, getSubTopicById);
router.put('/sub-topic/update/:id',userAuth, trackStructureChange(fromNode(SubTopic1)), updateSubTopic);
router.delete('/sub-topic/delete',userAuth, deleteSubTopic);

module.exports = router;
