const mongoose = require("mongoose");
const Feedback = require("../models/FeedbackModal");
const CourseStructure = require("../models/Courses/courseStructureModal");
const { isStudentUser } = require("../utils/batchResources");
const { trialIdsByCourse } = require("../utils/trialUsers");

// Trial participants (utils/trialUsers) answer feedback like anyone else, but
// their responses stay out of every feedback report, export, print and average.
// Takes the loaded feedback documents (one or a list) and, IN MEMORY only,
// drops those responses and recounts the statistics — read paths never save,
// so nothing stored changes. `viewerId`'s own response is always kept, so a
// trial learner still sees that they have answered.
async function hideTrialResponses(feedbacks, viewerId) {
    const list = (Array.isArray(feedbacks) ? feedbacks : [feedbacks]).filter(Boolean);
    const withResponses = list.filter((f) => Array.isArray(f.studentResponses) && f.studentResponses.length);
    if (!withResponses.length) return;
    const byCourse = await trialIdsByCourse(withResponses.map((f) => String(f.courseId || '')));
    if (!byCourse.size) return;
    const viewer = String(viewerId || '');
    for (const f of withResponses) {
        const trial = byCourse.get(String(f.courseId || ''));
        if (!trial) continue;
        const kept = f.studentResponses.filter((r) => {
            const sid = String((r && r.studentId) || '');
            return !trial.has(sid) || sid === viewer;
        });
        if (kept.length === f.studentResponses.length) continue;
        f.studentResponses = kept;
        const stats = Feedback.computeStatistics(kept, f.questions);
        if (!f.statistics) f.statistics = {};
        f.statistics.totalStudents = stats.totalStudents;
        f.statistics.averageRating = stats.averageRating === null ? 0 : stats.averageRating;
        f.statistics.questionStats = stats.questionStats;
    }
}

// One cohort key: the (phase, batch) pair a feedback form belongs to. The pair,
// not the batch alone — a phased course repeats its batch names, so "Batch 1"
// exists under Phase I and Phase II as two different cohorts.
const cohortKey = (phase, batchName) =>
    `${String(phase || "").trim().toLowerCase()}::${String(batchName || "").trim().toLowerCase()}`;

/**
 * The forms of `feedbacks` that belong to THIS student's cohorts on the course.
 *
 * A student can sit in more than one — Phase I now, Phase II in six months —
 * so every enrolment counts, not just the first.
 *
 * A form with NO batch at all is course-wide and stays visible to everyone: it
 * predates batch selection becoming mandatory, and hiding it would silently
 * retire forms that are live today. Only a form that names a cohort is scoped
 * to it.
 *
 * On a lookup failure the list is returned unchanged rather than emptied —
 * losing the course document must not look to the student like "no feedback".
 */
const scopeFeedbackToStudent = async (feedbacks, courseId, userId) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(courseId)) return feedbacks;
        const course = await CourseStructure.findById(courseId)
            .select("batchAndParticipants")
            .lean();
        if (!course) return feedbacks;

        const target = String(userId || "");
        const mine = new Set();
        (course.batchAndParticipants || []).forEach((batch) => {
            const enrolled = (batch.users || []).some((entry) => {
                // Unpopulated here, so `user` is a bare ObjectId — but read the
                // populated shape too, in case a caller ever hands one in.
                const uid = entry?.user?._id || entry?.user;
                return uid && String(uid) === target;
            });
            if (enrolled) mine.add(cohortKey(batch?.phase, batch?.batchName));
        });

        return feedbacks.filter((fb) => {
            if (!String(fb?.batchName || "").trim()) return true;
            return mine.has(cohortKey(fb?.phase, fb?.batchName));
        });
    } catch (error) {
        console.error("Error scoping feedback to student:", error);
        return feedbacks;
    }
};

// A form can be about several trainers of its batch. `trainers` is that list
// (deduplicated, ids only that parse); the single trainerId / trainerName /
// trainerEmail fields every existing reader uses are derived from it — the
// first trainer's id and email, and every name joined.
const normalizeTrainers = (list) => {
    if (!Array.isArray(list)) return null;
    const seen = new Set();
    const out = [];
    for (const t of list) {
        const id = t?.trainerId || t?._id;
        if (!id || !mongoose.Types.ObjectId.isValid(id) || seen.has(String(id))) continue;
        seen.add(String(id));
        out.push({
            trainerId: id,
            trainerName: String(t.trainerName || '').trim(),
            trainerEmail: String(t.trainerEmail || '').trim()
        });
    }
    return out;
};
const singleTrainerFields = (trainers) => ({
    trainerId: trainers[0]?.trainerId || null,
    trainerName: trainers.map((t) => t.trainerName).filter(Boolean).join(', '),
    trainerEmail: trainers[0]?.trainerEmail || ''
});

// ==================== CREATE FEEDBACK ====================
exports.createFeedback = async (req, res) => {
    try {
        const {
            courseId,
            feedbackTitle,
            feedbackDescription,
            questions,
            ratingScale,
            isPublished,
            isDraft,
            startDate,
            endDate,
            isAnonymousAllowed,
            maxAttempts,
            phase,
            batchId,
            batchName,
            trainerId,
            trainerName,
            trainerEmail,
            trainers
        } = req.body;

        const createdBy = req?.user?.email || req?.user?.id || 'system';

        // Several trainers when the client sends the list; otherwise the one
        // trainer of the single fields (an older client), kept as a list of one.
        const trainerList = normalizeTrainers(trainers)
            ?? (mongoose.Types.ObjectId.isValid(trainerId)
                ? [{ trainerId, trainerName: trainerName || '', trainerEmail: trainerEmail || '' }]
                : []);
        const trainerFields = Array.isArray(trainers)
            ? singleTrainerFields(trainerList)
            : { trainerId: trainerId || null, trainerName: trainerName || '', trainerEmail: trainerEmail || '' };

        // Validate required fields
        if (!courseId) {
            return res.status(400).json({
                message: [{ key: "error", value: "Course ID is required" }]
            });
        }

        if (!feedbackTitle) {
            return res.status(400).json({
                message: [{ key: "error", value: "Feedback title is required" }]
            });
        }

        // Every new feedback form belongs to a batch of the course.
        if (!batchName || !String(batchName).trim()) {
            return res.status(400).json({
                message: [{ key: "error", value: "Batch is required — select the batch this feedback is for" }]
            });
        }

        // Questions are optional at creation — they are added afterwards on
        // the Manage Questions page. When provided they must be an array.
        const questionList = Array.isArray(questions) ? questions : [];

        // Create new feedback with auto-computed status
        const newFeedback = new Feedback({
            courseId,
            feedbackTitle,
            feedbackDescription: feedbackDescription || '',
            ratingScale: ratingScale || undefined,
            questions: questionList.map((q, index) => ({
                questionText: q.questionText,
                questionType: q.questionType,
                isRequired: q.isRequired !== undefined ? q.isRequired : true,
                order: q.order || index + 1,
                ratingConfig: q.ratingConfig || { minRating: 1, maxRating: 5 },
                ratingStyle: q.ratingStyle || 'number',
                placeholder: q.placeholder || (q.questionType === 'text' ? 'Enter your answer here...' : 'Select a rating'),
                maxLength: q.maxLength || 500,
                category: q.category || ''
            })),
            // Don't set isPublished/isActive manually - they'll be auto-set
            isDraft: isDraft === true,
            startDate: startDate || new Date(),
            endDate: endDate || null,
            isAnonymousAllowed: isAnonymousAllowed !== undefined ? isAnonymousAllowed : true,
            maxAttempts: maxAttempts || 1,
            // "" for an unphased course. Deliberately not validated as
            // required: only the client knows whether THIS course's mapping
            // configures phases, and a course with none must still be able to
            // create a form.
            phase: String(phase || '').trim(),
            batchId: mongoose.Types.ObjectId.isValid(batchId) ? batchId : null,
            batchName: String(batchName).trim(),
            ...trainerFields,
            trainers: trainerList,
            createdBy,
            updatedBy: createdBy
        });

        // Automatically set status based on dates before saving
        newFeedback.applyAutoStatus();

        await newFeedback.save();

        return res.status(201).json({
            message: [{ key: "success", value: "Feedback created successfully" }],
            data: newFeedback
        });
    } catch (error) {
        console.error("Error creating feedback:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: error.message || "Internal server error" }] 
        });
    }
};

// ==================== UPDATE FEEDBACK ====================
exports.updateFeedback = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            feedbackTitle,
            feedbackDescription,
            questions,
            ratingScale,
            isPublished,  // Can still manually set if needed
            isActive,     // Can still manually set if needed
            isDraft,      // false finishes a form saved half way
            startDate,
            endDate,
            isAnonymousAllowed,
            maxAttempts,
            phase,
            batchId,
            batchName,
            trainerId,
            trainerName,
            trainerEmail,
            trainers
        } = req.body;

        const updatedBy = req?.user?.email || req?.user?.id || 'system';

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }

        // Update fields
        feedback.feedbackTitle = feedbackTitle || feedback.feedbackTitle;
        feedback.feedbackDescription = feedbackDescription !== undefined ? feedbackDescription : feedback.feedbackDescription;
        
        // Only update dates if provided
        if (startDate) feedback.startDate = startDate;
        if (endDate !== undefined) feedback.endDate = endDate;
        
        feedback.isAnonymousAllowed = isAnonymousAllowed !== undefined ? isAnonymousAllowed : feedback.isAnonymousAllowed;
        feedback.maxAttempts = maxAttempts || feedback.maxAttempts;
        feedback.updatedBy = updatedBy;

        // The phase, unlike the batch name below, IS cleared by an empty
        // string: moving a form to an unphased course's batch, or a mapping
        // that stopped configuring phases, has to be able to say "no phase".
        // Omitting the field still leaves the stored value alone.
        if (phase !== undefined) {
            feedback.phase = String(phase || '').trim();
        }

        // Batch fields — a form always keeps a batch once set; an empty
        // batchName in the payload is ignored rather than clearing it.
        if (batchId !== undefined) {
            feedback.batchId = mongoose.Types.ObjectId.isValid(batchId) ? batchId : null;
        }
        if (batchName !== undefined && String(batchName).trim()) {
            feedback.batchName = String(batchName).trim();
        }

        // Trainer fields — accept null to explicitly clear, otherwise keep
        // the previous value when the client omits the field.
        if (trainerId !== undefined) feedback.trainerId = trainerId || null;
        if (trainerName !== undefined) feedback.trainerName = trainerName || '';
        if (trainerEmail !== undefined) feedback.trainerEmail = trainerEmail || '';

        // The trainer list, when sent, is the source of truth and rewrites the
        // single fields. An older client sending only trainerId gets a list of
        // that one trainer, so the two never disagree.
        const trainerList = normalizeTrainers(trainers);
        if (trainerList) {
            feedback.trainers = trainerList;
            Object.assign(feedback, singleTrainerFields(trainerList));
        } else if (trainerId !== undefined) {
            feedback.trainers = mongoose.Types.ObjectId.isValid(trainerId)
                ? [{ trainerId, trainerName: feedback.trainerName, trainerEmail: feedback.trainerEmail }]
                : [];
        }

        // Handle manual status overrides (if provided)
        if (isPublished !== undefined) {
            feedback.isPublished = isPublished;
        }
        if (isActive !== undefined) {
            feedback.isActive = isActive;
        }

        if (isDraft !== undefined) {
            feedback.isDraft = isDraft === true;
        }

        // Auto-apply status based on dates (this will override manual if dates dictate)
        // This ensures date-based rules always apply
        const statusChanged = feedback.applyAutoStatus();

        // Form-level rating scale — only overwritten when explicitly sent.
        if (ratingScale !== undefined && ratingScale !== null) {
            feedback.ratingScale = ratingScale;
        }

        // Update questions if provided — replaces the whole array, mirroring
        // the createFeedback mapper so client-supplied fields (including
        // category) actually persist on edit. An empty array is valid: the
        // Manage Questions page uses it to remove the last question.
        if (Array.isArray(questions)) {
            feedback.questions = questions.map((q, index) => ({
                questionText: q.questionText,
                questionType: q.questionType,
                isRequired: q.isRequired !== undefined ? q.isRequired : true,
                order: q.order || index + 1,
                ratingConfig: q.ratingConfig || { minRating: 1, maxRating: 5 },
                ratingStyle: q.ratingStyle || 'number',
                placeholder: q.placeholder || (q.questionType === 'text' ? 'Enter your answer here...' : 'Select a rating'),
                maxLength: q.maxLength || 500,
                category: q.category || ''
            }));
        }

        await feedback.save();

        return res.status(200).json({
            message: [{ key: "success", value: "Feedback updated successfully" }],
            updated_feedback: feedback,
            statusAutoUpdated: statusChanged
        });
    } catch (error) {
        console.error("Error updating feedback:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET ALL FEEDBACK ====================
exports.getAllFeedback = async (req, res) => {
    try {
        const { courseId } = req.query;
        let filter = {};

        if (courseId) {
            filter.courseId = courseId;
        }

        // ?summary=1 → drop the three heavy fields. The student course list
        // calls this once PER COURSE purely to answer "does this course have a
        // published, active feedback form?" — a boolean — and was pulling the
        // full documents to do it, `studentResponses` included (71,668 bytes
        // for one course here). Additive: without the flag the response is
        // unchanged for the feedback module, which needs questions and
        // responses.
        const summary = req.query.summary === '1' || req.query.summary === 'true';

        const query = Feedback.find(filter).sort({ createdAt: -1 });
        if (summary) query.select('-studentResponses -questions -statistics');
        const feedbacks = await query;
        if (!summary) await hideTrialResponses(feedbacks, req.user?._id);

        // A STUDENT sees only the forms written for their own cohort.
        //
        // A form belongs to one (phase, batch) of the course, and a course has
        // several — so without this, a student in Phase I · Batch 2 was offered
        // Phase I · Batch 1's form. This endpoint feeds BOTH the Feedback
        // button on the student's course card and the page that button opens,
        // so scoping it here fixes the button and the list together; narrowing
        // only the button would have left the student one click from a form
        // that was never theirs.
        //
        // Staff are untouched: managing feedback means seeing every batch's.
        const visible = (courseId && isStudentUser(req.user))
            ? await scopeFeedbackToStudent(feedbacks, courseId, req.user._id)
            : feedbacks;

        // NB: this used to `console.log` the whole result — every student's
        // feedback answers, serialised to stdout on every single request.
        return res.status(200).json({
            message: [{ key: "success", value: "Feedback retrieved successfully" }],
            getAllFeedback: visible
        });
    } catch (error) {
        console.error("Error getting all feedback:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET FEEDBACK BY OBJECT ID ====================
exports.getFeedbackById = async (req, res) => {
    try {
        const { id } = req.params;

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }
        await hideTrialResponses(feedback, req.user?._id);

        return res.status(200).json({
            message: [{ key: "success", value: "Feedback retrieved successfully" }],
            feedbackById: feedback
        });
    } catch (error) {
        console.error("Error getting feedback by ID:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET FEEDBACK BY COURSE ====================
exports.getFeedbackByCourse = async (req, res) => {
    try {
        const { courseId } = req.params;

        const feedbacks = await Feedback.find({ 
            courseId, 
            isActive: true 
        }).sort({ createdAt: -1 });
        await hideTrialResponses(feedbacks, req.user?._id);

        return res.status(200).json({
            message: [{ key: "success", value: "Course feedback retrieved successfully" }],
            courseFeedback: feedbacks
        });
    } catch (error) {
        console.error("Error getting course feedback:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};



// ==================== DELETE FEEDBACK BY OBJECT ID ====================
exports.deleteFeedback = async (req, res) => {
    try {
        const { id } = req.params;

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }

        await Feedback.findByIdAndDelete(id);

        return res.status(200).json({ 
            message: [{ key: "success", value: "Feedback deleted successfully" }] 
        });
    } catch (error) {
        console.error("Error deleting feedback:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== TOGGLE FEEDBACK STATUS BY OBJECT ID ====================
exports.toggleFeedbackStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { isActive, isPublished } = req.body;

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }

        if (isActive !== undefined) {
            feedback.isActive = isActive;
        }
        if (isPublished !== undefined) {
            feedback.isPublished = isPublished;
        }

        feedback.updatedBy = req?.user?.email || req?.user?.id || 'system';
        await feedback.save();

        return res.status(200).json({
            message: [{ key: "success", value: "Feedback status updated successfully" }],
            updated_feedback: feedback
        });
    } catch (error) {
        console.error("Error toggling feedback status:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== STUDENT SUBMIT FEEDBACK BY OBJECT ID ====================
exports.submitStudentResponse = async (req, res) => {
    try {
        const { id } = req.params;
        const { answers, isAnonymous, overallReason } = req.body; // ← Added overallReason here
        
        const studentId = req?.user?.id || req?.user?._id;
        const studentName = req?.user?.firstName;
        const studentEmail = req?.user?.email || 'anonymous@example.com';

        // Validate required fields
        if (!id) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback ID is required" }] 
            });
        }

        if (!answers || !Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "At least one answer is required" }] 
            });
        }

        if (!studentId) {
            return res.status(401).json({ 
                message: [{ key: "error", value: "User not authenticated" }] 
            });
        }

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        // Find feedback by Object ID
        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }

        // Check if feedback is active and published
        if (!feedback.isActive) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "This feedback is not active" }] 
            });
        }

        if (!feedback.isPublished) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "This feedback is not published yet" }] 
            });
        }

        // Check if feedback is within date range
        const now = new Date();
        if (feedback.startDate && now < feedback.startDate) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback has not started yet" }] 
            });
        }
        if (feedback.endDate && now > feedback.endDate) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback has ended" }] 
            });
        }

        // Attempts: the form's Max Attempts (1 unless set) is how many times a
        // student may submit. They keep ONE response — a repeat attempt
        // replaces their previous answers, so reports and response rates
        // still count each student once — and attemptCount says how many
        // times they have submitted.
        const maxAttempts = Math.max(1, Number(feedback.maxAttempts) || 1);
        const existing = feedback.studentResponses.find(
            (r) => String(r.studentId) === String(studentId)
        );
        const used = existing ? Math.max(1, Number(existing.attemptCount) || 1) : 0;
        if (used >= maxAttempts) {
            return res.status(400).json({
                message: [{
                    key: "error",
                    value: maxAttempts === 1
                        ? "You have already submitted feedback for this"
                        : `You have used all ${maxAttempts} attempts for this feedback`
                }],
                attemptsUsed: used,
                maxAttempts
            });
        }

        let studentResponse;
        if (existing) {
            const next = feedback.buildStudentResponse(
                studentId, studentName, studentEmail, answers, isAnonymous || false, overallReason || ''
            );
            existing.set({ ...next, attemptCount: used + 1 });
            studentResponse = existing;
        } else {
            studentResponse = feedback.addStudentResponse(
                studentId,
                studentName,
                studentEmail,
                answers,
                isAnonymous || false,
                overallReason || ''
            );
        }

        await feedback.save();

        return res.status(201).json({
            message: [{ key: "success", value: "Feedback submitted successfully" }],
            data: studentResponse,
            attemptsUsed: used + 1,
            maxAttempts
        });
    } catch (error) {
        console.error("Error submitting student response:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: error.message || "Internal server error" }] 
        });
    }
};

// ==================== STAFF PREVIEW RESPONSES ====================
exports.submitPreviewResponse = async (req, res) => {
    try {
        const { id } = req.params;
        const { answers, overallReason } = req.body;
        if (!mongoose.Types.ObjectId.isValid(id) || !Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({ message: [{ key: "error", value: "A feedback ID and at least one answer are required" }] });
        }

        const feedback = await Feedback.findById(id).select('questions');
        if (!feedback) {
            return res.status(404).json({ message: [{ key: "error", value: "Feedback not found" }] });
        }

        const questionTexts = new Set(feedback.questions.map((q) => q.questionText));
        const answered = new Set();
        for (const answer of answers) {
            if (!answer || !questionTexts.has(answer.questionText) || answered.has(answer.questionText)) {
                return res.status(400).json({ message: [{ key: "error", value: "Invalid or duplicate feedback question" }] });
            }
            answered.add(answer.questionText);
        }

        let response;
        try {
            const name = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ') || req.user.email || 'Staff';
            response = feedback.buildStudentResponse(
                req.user._id, name, req.user.email || '—', answers, false,
                typeof overallReason === 'string' ? overallReason : '',
                { requireAll: false }
            );
        } catch (error) {
            return res.status(400).json({ message: [{ key: "error", value: error.message }] });
        }

        // Append atomically, including for repeated previews of a draft form.
        // The student response array, statistics and publish notifications are
        // deliberately outside this update.
        response._id = new mongoose.Types.ObjectId();
        const result = await Feedback.updateOne({ _id: id }, {
            $push: { previewResponses: response },
        }, { runValidators: true });
        if (!result.matchedCount) {
            return res.status(404).json({ message: [{ key: "error", value: "Feedback not found" }] });
        }
        return res.status(201).json({
            message: [{ key: "success", value: "Preview feedback saved" }],
            data: response,
        });
    } catch (error) {
        console.error("Error saving preview feedback:", error);
        return res.status(500).json({ message: [{ key: "error", value: "Could not save preview feedback" }] });
    }
};

exports.getPreviewResponses = async (req, res) => {
    try {
        const { courseId } = req.query;
        if (!mongoose.Types.ObjectId.isValid(courseId)) {
            return res.status(400).json({ message: [{ key: "error", value: "Valid course ID is required" }] });
        }
        const forms = await Feedback.find({ courseId, 'previewResponses.0': { $exists: true } })
            .select({ _id: 1, previewResponses: 1 })
            .lean();
        return res.status(200).json({
            data: forms.map((form) => ({
                feedbackId: String(form._id),
                responses: form.previewResponses || [],
            })),
        });
    } catch (error) {
        console.error("Error retrieving preview feedback:", error);
        return res.status(500).json({ message: [{ key: "error", value: "Could not load preview feedback" }] });
    }
};

// ==================== GET STUDENT RESPONSES BY OBJECT ID ====================
exports.getStudentResponses = async (req, res) => {
    try {
        const { id } = req.params;
        const studentId = req?.user?.id || req?.user?._id;

        if (!id) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback ID is required" }] 
            });
        }

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }

        // Find student response
        const studentResponse = feedback.studentResponses.find(
            response => response.studentId.toString() === studentId.toString()
        );

        return res.status(200).json({
            message: [{ key: "success", value: "Student responses retrieved successfully" }],
            data: studentResponse || null,
            hasSubmitted: !!studentResponse
        });
    } catch (error) {
        console.error("Error getting student responses:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET ALL STUDENT RESPONSES FOR A FEEDBACK BY OBJECT ID ====================
exports.getAllStudentResponses = async (req, res) => {
    try {
        const { id } = req.params;

        if (!id) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback ID is required" }] 
            });
        }

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }
        await hideTrialResponses(feedback, req.user?._id);

        return res.status(200).json({
            message: [{ key: "success", value: "All student responses retrieved successfully" }],
            totalResponses: feedback.studentResponses.length,
            studentResponses: feedback.studentResponses,
            statistics: feedback.statistics
        });
    } catch (error) {
        console.error("Error getting all student responses:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET FEEDBACK STATISTICS BY OBJECT ID ====================
exports.getFeedbackStatistics = async (req, res) => {
    try {
        const { id } = req.params;

        if (!id) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback ID is required" }] 
            });
        }

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }
        await hideTrialResponses(feedback, req.user?._id);

        // Get detailed statistics
        const statistics = {
            _id: feedback._id,
            feedback_id: feedback.feedback_id,
            feedbackTitle: feedback.feedbackTitle,
            totalStudents: feedback.statistics.totalStudents,
            averageRating: feedback.statistics.averageRating,
            responseRate: feedback.statistics.responseRate,
            questionStats: feedback.statistics.questionStats,
            summary: feedback.getSummary()
        };

        return res.status(200).json({
            message: [{ key: "success", value: "Feedback statistics retrieved successfully" }],
            statistics
        });
    } catch (error) {
        console.error("Error getting feedback statistics:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET QUESTION RESPONSES BY OBJECT ID ====================
exports.getQuestionResponses = async (req, res) => {
    try {
        const { id } = req.params;
        const { questionText } = req.query;

        if (!id || !questionText) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Feedback ID and Question Text are required" }] 
            });
        }

        // Validate ObjectId
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Invalid feedback ID format" }] 
            });
        }

        const feedback = await Feedback.findById(id);
        if (!feedback) {
            return res.status(404).json({ 
                message: [{ key: "error", value: "Feedback not found" }] 
            });
        }
        await hideTrialResponses(feedback, req.user?._id);

        const responses = feedback.getQuestionResponses(questionText);

        return res.status(200).json({
            message: [{ key: "success", value: "Question responses retrieved successfully" }],
            questionText,
            totalResponses: responses.length,
            responses
        });
    } catch (error) {
        console.error("Error getting question responses:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET COURSE FEEDBACK STATISTICS ====================
exports.getCourseFeedbackStatistics = async (req, res) => {
    try {
        const { courseId } = req.params;

        if (!courseId) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Course ID is required" }] 
            });
        }

        const statistics = await Feedback.getStatistics(courseId);

        return res.status(200).json({
            message: [{ key: "success", value: "Course feedback statistics retrieved successfully" }],
            statistics
        });
    } catch (error) {
        console.error("Error getting course feedback statistics:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== GET ALL STUDENT RESPONSES BY COURSE ====================
exports.getAllStudentResponsesByCourse = async (req, res) => {
    try {
        const { courseId } = req.params;

        if (!courseId) {
            return res.status(400).json({ 
                message: [{ key: "error", value: "Course ID is required" }] 
            });
        }

        const feedbacks = await Feedback.find({ 
            courseId, 
            isActive: true 
        });
        await hideTrialResponses(feedbacks, req.user?._id);

        let allResponses = [];
        let totalResponses = 0;

        feedbacks.forEach(feedback => {
            allResponses = allResponses.concat(feedback.studentResponses);
            totalResponses += feedback.studentResponses.length;
        });

        return res.status(200).json({
            message: [{ key: "success", value: "All student responses by course retrieved successfully" }],
            courseId,
            totalFeedbacks: feedbacks.length,
            totalResponses,
            studentResponses: allResponses
        });
    } catch (error) {
        console.error("Error getting all student responses by course:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};

// ==================== REMIND STUDENTS (feedback pending) ====================
// POST /remind/feedback/:id  { studentIds: [...] } — from Student Responses.
// Staff only. Who can get it, and the two-minute repeat guard, are in
// utils/feedbackStudentNotify.js (remindFeedbackStudents).
exports.remindFeedbackStudents = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                message: [{ key: "error", value: "Invalid feedback ID format" }]
            });
        }
        const studentIds = Array.isArray(req.body?.studentIds) ? req.body.studentIds : [];
        if (studentIds.length === 0) {
            return res.status(400).json({
                message: [{ key: "error", value: "Pick at least one student to remind" }]
            });
        }

        // userAuth leaves `role` an id; a student must not message classmates.
        const User = require("../models/UserModel");
        const me = await User.findById(req.user?._id)
            .select("role")
            .populate({ path: "role", select: "originalRole renameRole roleName roleValue" })
            .lean();
        if (!me || isStudentUser(me)) {
            return res.status(403).json({
                message: [{ key: "error", value: "Only staff can send feedback reminders" }]
            });
        }

        // Old clients send only studentIds and retain dashboard-only behavior.
        const requested = req.body?.channels;
        if (requested !== undefined && (requested === null || typeof requested !== "object" ||
            typeof requested.dashboard !== "boolean" || typeof requested.email !== "boolean")) {
            return res.status(400).json({ message: [{ key: "error", value: "Choose valid delivery methods" }] });
        }
        const channels = requested ? { dashboard: requested.dashboard, email: requested.email } : { dashboard: true, email: false };
        if (!channels.dashboard && !channels.email) {
            return res.status(400).json({ message: [{ key: "error", value: "Choose at least one delivery method" }] });
        }
        const title = typeof req.body?.title === "string" ? req.body.title.trim().replace(/[\r\n]+/g, " ") : undefined;
        const message = typeof req.body?.message === "string" ? req.body.message.trim() : undefined;
        if ((req.body?.title !== undefined && (!title || title.length > 160)) ||
            (req.body?.message !== undefined && (!message || message.length > 2000))) {
            return res.status(400).json({ message: [{ key: "error", value: "Enter a title and message within the length limits" }] });
        }

        const { remindFeedbackStudents } = require("../utils/feedbackStudentNotify");
        const out = await remindFeedbackStudents(id, studentIds, { channels, title, message });
        if (out.error) {
            return res.status(out.status || 400).json({
                message: [{ key: "error", value: out.error }]
            });
        }
        return res.status(200).json({
            message: [{
                key: "success",
                value: out.sent > 0
                    ? `Reminder sent to ${out.sent} student${out.sent === 1 ? "" : "s"}`
                    : "No reminder sent"
            }],
            data: out
        });
    } catch (error) {
        console.error("Error sending feedback reminders:", error);
        return res.status(500).json({
            message: [{ key: "error", value: "Internal server error" }]
        });
    }
};

exports.syncAllFeedbackStatus = async (req, res) => {
    try {
        const result = await Feedback.syncAllStatuses();
        
        return res.status(200).json({
            message: [{ key: "success", value: "Feedback statuses synced successfully" }],
            data: result,
            syncedAt: new Date()
        });
    } catch (error) {
        console.error("Error syncing feedback status:", error);
        return res.status(500).json({ 
            message: [{ key: "error", value: "Internal server error" }] 
        });
    }
};