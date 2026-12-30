 
 
 
 
const Topic = require('../../../models/Courses/moduleStructure/topicModal');
const { saveWithApproval, forgetRefs } = require('../../../utils/courseApproval');
 
// Create Topic
exports.createTopic = async (req, res) => {
  try {
    const {
      courses,
      subModuleId,
      moduleId,
      index,
      title,
      description,
      duration,
      createdBy,
      level,
      testConfiguration,
      isAssessment
    } = req.body;
 
    // Validation
    if (  !courses || !moduleId || !title) {
      return res.status(400).json({
        message: [{ key: 'error', value: 'Required fields are missing (institution, courses, moduleId, title)' }]
      });
    }
 
    const newTopic = new Topic({
      institution:req.user.institution,
      courses,
      moduleId,
      subModuleId,
      index,
      title,
      description,
      duration,
      level,
      // Course Structure's "Assessment" box.
      isAssessment: isAssessment === true || isAssessment === "true",
      testConfiguration: testConfiguration || { coreProgram: [], frontend: [], database: [] },
      createdBy: createdBy || req.user.email
    });
 
    const savedTopic = await saveWithApproval({
      courseId: newTopic.courses,
      kind: 'structure',
      title: 'Course structure',
      refs: [{ refId: String(newTopic._id), nodeType: 'topic', title: newTopic.title }],
      user: req.user,
    }, () => newTopic.save());
 
    return res.status(201).json({
      message: [{ key: 'success', value: 'Topic created successfully' }],
      topic: savedTopic
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: [{ key: 'error', value: err.message }] });
    }
    console.error("Error creating topic:", err);
    return res.status(500).json({ message: [{ key: 'error', value: 'Internal server error' }] });
  }
};
 
// Get All Topics
//
// The list leaves out each topic's stored content (`pedagogy` and its per-batch
// copy `batchPedagogy`). Its callers — Course Structure and Program Calendar —
// only use a topic's title, parent ids, order and description. With the content
// the list was 3.45 MB and took ~40 s, past the browser's 10 s limit, so those
// pages got no topics at all ("-" rows, "No calendar generated yet"); without it
// it is ~0.2 MB. Content still loads through the course-content endpoints, and a
// topic moved on Course Structure now saves only the fields it changes, instead
// of writing back the page's copy of its content.
exports.getAllTopics = async (req, res) => {
  try {
    const topics = await Topic.find({ institution: req.user.institution }).select("-pedagogy -batchPedagogy");

    return res.status(200).json({
      message: [{ key: 'success', value: 'Topics retrieved successfully' }],
      topics
    });
  } catch (err) {
    console.error("Error fetching topics:", err);
    return res.status(500).json({ message: [{ key: 'error', value: 'Internal server error' }] });
  }
};
 
// Get Topic by ID
exports.getTopicById = async (req, res) => {
  try {
    const topic = await Topic.findById(req.params.id)
 
    if (!topic) {
      return res.status(404).json({ message: [{ key: 'error', value: 'Topic not found' }] });
    }
 
    return res.status(200).json({
      message: [{ key: 'success', value: 'Topic retrieved successfully' }],
      topic
    });
  } catch (err) {
    console.error("Error fetching topic by ID:", err);
    return res.status(500).json({ message: [{ key: 'error', value: 'Internal server error' }] });
  }
};
 
// Update Topic
exports.updateTopic = async (req, res) => {
  try {
    const updatedTopic = await Topic.findByIdAndUpdate(
      req.params.id,
      {
        ...req.body,
        updatedBy: req.user.email,
        updatedAt: Date.now()
      },
      { new: true }
    );
 
    if (!updatedTopic) {
      return res.status(404).json({ message: [{ key: 'error', value: 'Topic not found' }] });
    }
 
    return res.status(200).json({
      message: [{ key: 'success', value: 'Topic updated successfully' }],
      updatedTopic
    });
  } catch (err) {
    console.error("Error updating topic:", err);
    return res.status(500).json({ message: [{ key: 'error', value: 'Internal server error' }] });
  }
};
 
// Delete Topic
exports.deleteTopic = async (req, res) => {
  try {
    const deletedTopic = await Topic.findByIdAndDelete(req.params.id);
    await forgetRefs([req.params.id]);
 
    if (!deletedTopic) {
      return res.status(404).json({ message: [{ key: 'error', value: 'Topic not found' }] });
    }
 
    return res.status(200).json({
      message: [{ key: 'success', value: 'Topic deleted successfully' }]
    });
  } catch (err) {
    console.error("Error deleting topic:", err);
    return res.status(500).json({ message: [{ key: 'error', value: 'Internal server error' }] });
  }
};
 
 