const express = require('express');
const router = express.Router();
const { createlevelView, getAlllevelsViews, getLevelViewById, updateLevelView, deleteLevelFromView, deleteLevelView } = require('../../../controllers/courses/moduleStructure/level');
const { userAuth } = require('../../../middlewares/userAuth');
const { trackStructureChange, fromBody, fromLevelView, fromLevel } = require('../../../utils/structureChanges');

// LevelView Routes
router.post('/create/levels',userAuth, trackStructureChange(fromBody), createlevelView);
router.get('/getAll/levels', userAuth,getAlllevelsViews);
router.get('/getByid/levels/:id', userAuth,getLevelViewById);
router.put('/update/levels/:documentId', userAuth, trackStructureChange(fromLevelView), updateLevelView);
router.delete('/delete/levels/ById/:id', userAuth, trackStructureChange(fromLevel), deleteLevelView);

module.exports = router;