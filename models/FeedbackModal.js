const mongoose = require("mongoose");

// Student Response Schema - Each student's response to a feedback
const studentResponseSchema = new mongoose.Schema({
    studentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LMS-User",
        required: [true, "studentId is required"]
    },
    studentName: {
        type: String,
        required: [true, "studentName is required"]
    },
    studentEmail: {
        type: String,
        required: [true, "studentEmail is required"]
    },
    answers: [{
        questionText: {
            type: String,
            required: [true, "questionText is required"]
        },
        questionType: {
            type: String,
            enum: ['text', 'rating'],
            default: 'text'
        },
        answer: {
            type: mongoose.Schema.Types.Mixed,
            required: [true, "answer is required"]
        },
        // Per-question reason (optional)
        reason: {
            type: String,
            default: ''
        }
    }],
    // Overall reason for the entire feedback (optional)
    overallReason: {
        type: String,
        default: ''
    },
    overallRating: {
        type: Number,
        min: 1,
        max: 10
    },
    isAnonymous: {
        type: Boolean,
        default: false
    },
    submittedAt: {
        type: Date,
        default: Date.now
    },
    // How many times this student has submitted. A form allows `maxAttempts`
    // submissions; a repeat attempt replaces the answers above (one response
    // per student, so reports count each student once) and bumps this.
    attemptCount: {
        type: Number,
        default: 1
    },
    ipAddress: String,
    userAgent: String
});

// Feedback Questions Schema
const feedbackQuestionSchema = new mongoose.Schema({
    questionText: {
        type: String,
        required: [true, "questionText is required"],
        unique: false
    },
    questionType: {
        type: String,
        enum: ['text', 'rating'],
        default: 'text',
        required: [true, "questionType is required"]
    },
    isRequired: {
        type: Boolean,
        default: true
    },
    order: {
        type: Number,
        required: [true, "order is required"]
    },
    // For rating questions
    ratingConfig: {
        minRating: {
            type: Number,
            default: 1
        },
        maxRating: {
            type: Number,
            default: 5
        },
        ratingLabels: {
            type: [String],
            default: ['Poor', 'Fair', 'Good', 'Very Good', 'Excellent']
        }
    },
    // Visual style for rating questions — what the student sees. Default is
    // 'number' to preserve current behaviour for existing documents.
    ratingStyle: {
        type: String,
        enum: ['number', 'star', 'emoji', 'slider'],
        default: 'number'
    },
    // For text questions
    placeholder: {
        type: String,
        default: 'Enter your answer here...'
    },
    maxLength: {
        type: Number,
        default: 500
    },
    // Optional grouping label — questions sharing the same category render
    // under one section in the student modal.
    category: {
        type: String,
        default: ''
    }
});

// Main Feedback Schema
const feedbackSchema = new mongoose.Schema({
    feedback_id: {
        type: String,
        unique: true,
        default: function() {
            return `FEED-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
        }
    },
    courseId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Course-Structure",
        required: true,
    },
    feedbackTitle: {
        type: String,
        required: [true, "feedbackTitle is required"]
    },
    feedbackDescription: {
        type: String,
        default: ''
    },
  
    questions: [feedbackQuestionSchema],
    // Form-level rating scale defined at creation. Every rating question on
    // this form inherits this scale (copied into each question's ratingConfig
    // when the question is added on the Manage Questions page).
    ratingScale: {
        minRating: {
            type: Number,
            default: 1
        },
        maxRating: {
            type: Number,
            default: 5
        },
        ratingLabels: {
            type: [String],
            default: ['Poor', 'Fair', 'Good', 'Very Good', 'Excellent']
        },
        // Form-level rating type — how the scale is presented (number / star /
        // emoji / slider). Rating questions added later default to this style.
        ratingStyle: {
            type: String,
            enum: ['number', 'star', 'emoji', 'slider'],
            default: 'number'
        },
        // 'single': every rating question uses ratingStyle. 'custom': each
        // question picks its style from allowedRatingStyles.
        ratingMode: {
            type: String,
            enum: ['single', 'custom'],
            default: 'single'
        },
        allowedRatingStyles: {
            type: [{ type: String, enum: ['number', 'star', 'emoji', 'slider'] }],
            default: ['number']
        }
    },
    studentResponses: [studentResponseSchema],
    // Staff trial submissions are selected only by the authenticated preview
    // report endpoint. Student statistics and submission limits remain real.
    previewResponses: { type: [studentResponseSchema], select: false, default: [] },
    statistics: {
        totalStudents: {
            type: Number,
            default: 0
        },
        averageRating: {
            type: Number,
            default: 0
        },
        responseRate: {
            type: Number,
            default: 0
        },
        questionStats: [{
            questionText: {
                type: String,
                required: true
            },
            questionType: {
                type: String,
                enum: ['text', 'rating'],
                default: 'text'
            },
            totalResponses: {
                type: Number,
                default: 0
            },
            responses: [mongoose.Schema.Types.Mixed],
            // For rating questions
            averageRating: {
                type: Number,
                default: null
            },
            ratingDistribution: {
                type: Map,
                of: Number,
                default: new Map()
            },
            // For text questions
            wordCount: {
                type: Number,
                default: 0
            },
            averageWordCount: {
                type: Number,
                default: 0
            }
        }]
    },
    isActive: {
        type: Boolean,
        default: true
    },
    isPublished: {
        type: Boolean,
        default: false
    },
    // Saved half way: the form's "Save & Next" stores it step by step, and it
    // stays a draft until "Create Feedback". A draft is never published or
    // announced, whatever its dates say. Older forms have no field: not drafts.
    isDraft: {
        type: Boolean,
        default: false
    },
    startDate: {
        type: Date,
        default: Date.now
    },
    endDate: {
        type: Date
    },
    isAnonymousAllowed: {
        type: Boolean,
        default: true
    },
    maxAttempts: {
        type: Number,
        default: 1
    },
    // The batch this feedback belongs to. Every course splits into batches
    // (batchAndParticipants on the course) and a feedback form is created FOR
    // one batch — the list page groups forms under their batch. Older
    // documents predate this field, so it stays optional at the schema level;
    // the create endpoint enforces it for new forms.
    // The phase that batch belongs to, by NAME — "" for a course that runs in
    // no phases, which is every course except Placement Training.
    //
    // It is stored beside the batch rather than derived from it because batch
    // NAMES repeat across phases: a phased course's `batchAndParticipants`
    // holds one entry per (phase, batch), and "Batch A" exists under Phase I
    // and Phase II as two different cohorts. Without the phase here, the two
    // are one batch as far as this collection can tell, and the list page
    // would file both phases' forms under a single heading.
    //
    // By name, not by id, for the same reason the Program Calendar stores it
    // that way: a phase id is minted fresh on every read for mappings that
    // predate course configurations, so it points at nothing by the next page
    // load. The name is the only durable handle.
    phase: {
        type: String,
        default: '',
        trim: true
    },
    batchId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    batchName: {
        type: String,
        default: ''
    },
    // Optional: the specific trainer this feedback is about. A course can have
    // multiple trainers — when set, this feedback is collected about THAT
    // trainer's teaching, not the course in aggregate.
    trainerId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    trainerName: {
        type: String,
        default: ''
    },
    trainerEmail: {
        type: String,
        default: ''
    },
    // Every trainer the form is about — a batch can be taught by several.
    // The three single fields above stay what existing readers use: the first
    // trainer's id and email, and all the names joined ("Asha K, Ravi M").
    // Older forms have an empty list and only the single fields.
    trainers: {
        type: [{
            _id: false,
            trainerId: { type: mongoose.Schema.Types.ObjectId, default: null },
            trainerName: { type: String, default: '' },
            trainerEmail: { type: String, default: '' }
        }],
        default: []
    },
    createdAt: {
        type: Date,
        default: Date.now
    },
    createdBy: {
        type: String,
        required: [true, "createdBy is required"]
    },
    updatedAt: {
        type: Date,
        default: Date.now
    },
    updatedBy: {
        type: String,
        default: 'self'
    },
    // The one-time "feedback form open" notification to the form's batch
    // (utils/feedbackStudentNotify.js). `sentAt` is the claim: null until the
    // form is first open with questions, then never null again.
    studentNotification: {
        sentAt: { type: Date, default: null },
        recipients: { type: Number, default: 0 },
        delivered: { type: Number, default: 0 }
    },
    // "Feedback pending" reminders sent from Student Responses
    // (utils/feedbackStudentNotify.js remindFeedbackStudents): per student,
    // when the last one went and how many have gone.
    studentReminders: [{
        _id: false,
        studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        lastAt: { type: Date },
        count: { type: Number, default: 0 },
        claimToken: { type: String },
        claimedAt: { type: Date }
    }]
});

// Indexes
feedbackSchema.index({ courseId: 1, isActive: 1 });
feedbackSchema.index({ courseId: 1, isPublished: 1 });
feedbackSchema.index({ 'studentResponses.studentId': 1, courseId: 1 });

// The statistics a set of responses gives: response count, overall average
// rating and per-question stats. Used when saving, and by the feedback reports
// to recount without trial participants (controllers/feedback.js).
// `averageRating` is null when no response carries an overall rating.
function computeFeedbackStatistics(studentResponses, questions) {
    const responsesList = studentResponses || [];
    const questionList = questions || [];
    const ratings = responsesList
        .map(r => r.overallRating)
        .filter(r => r !== undefined && r !== null);
    const averageRating = ratings.length > 0
        ? Number((ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1))
        : null;

    // Calculate question statistics
    const questionStatsMap = new Map();

    responsesList.forEach(response => {
        (response.answers || []).forEach(answer => {
            if (!questionStatsMap.has(answer.questionText)) {
                const question = questionList.find(q => q.questionText === answer.questionText);
                questionStatsMap.set(answer.questionText, {
                    questionText: answer.questionText,
                    questionType: answer.questionType || question?.questionType || 'text',
                    totalResponses: 0,
                    responses: [],
                    averageRating: null,
                    ratingDistribution: new Map(),
                    wordCount: 0,
                    averageWordCount: 0
                });
            }

            const stats = questionStatsMap.get(answer.questionText);
            stats.totalResponses++;
            stats.responses.push(answer.answer);

            // Handle rating questions
            if (answer.questionType === 'rating' || stats.questionType === 'rating') {
                const rating = parseFloat(answer.answer);
                if (!isNaN(rating)) {
                    const count = stats.ratingDistribution.get(rating.toString()) || 0;
                    stats.ratingDistribution.set(rating.toString(), count + 1);

                    const sum = stats.responses.reduce((acc, val) => acc + parseFloat(val), 0);
                    stats.averageRating = Number((sum / stats.responses.length).toFixed(1));
                }
            }

            // Handle text questions
            if (answer.questionType === 'text' || stats.questionType === 'text') {
                if (typeof answer.answer === 'string') {
                    const words = answer.answer.trim().split(/\s+/).length;
                    stats.wordCount += words;
                    stats.averageWordCount = Math.round(stats.wordCount / stats.totalResponses);
                }
            }
        });
    });

    const questionStats = Array.from(questionStatsMap.values()).map(stats => ({
        questionText: stats.questionText,
        questionType: stats.questionType,
        totalResponses: stats.totalResponses,
        responses: stats.responses,
        averageRating: stats.averageRating,
        ratingDistribution: Object.fromEntries(stats.ratingDistribution),
        wordCount: stats.wordCount,
        averageWordCount: stats.averageWordCount
    }));

    return { totalStudents: responsesList.length, averageRating, questionStats };
}
feedbackSchema.statics.computeStatistics = computeFeedbackStatistics;

// Pre-save middleware to update statistics
feedbackSchema.pre('save', function(next) {
    this.updatedAt = Date.now();

    if (this.studentResponses && this.studentResponses.length > 0) {
        const computed = computeFeedbackStatistics(this.studentResponses, this.questions);
        this.statistics.totalStudents = computed.totalStudents;
        // As before: an average is only written when some response rated.
        if (computed.averageRating !== null) {
            this.statistics.averageRating = computed.averageRating;
        }
        this.statistics.questionStats = computed.questionStats;
    }

    next();
});

// A save that leaves the form open to students — created live, its questions
// saved, switched back on — tells its batch, once. A form starting within the
// next minute gets a timer for its exact start instead. Fire-and-forget: the
// notifier never throws, and the save has already succeeded.
feedbackSchema.post('save', function(doc) {
    const notify = require('../utils/feedbackStudentNotify');
    notify.scheduleFeedbackStart(doc);
    notify.notifyFeedbackOpen(doc);
});

// Method to check if student has already responded
feedbackSchema.methods.hasStudentResponded = function(studentId) {
    return this.studentResponses.some(
        response => response.studentId.toString() === studentId.toString()
    );
};

// Validate a submission and build the response to store — without storing
// it. addStudentResponse pushes a first one; a repeat attempt (see
// submitStudentResponse) writes it over the student's previous response.
feedbackSchema.methods.buildStudentResponse = function(studentId, studentName, studentEmail, answers, isAnonymous = false, overallReason = '', { requireAll = true } = {}) {
    // Validate required questions (a staff preview may answer only a few)
    const requiredQuestions = requireAll ? this.questions.filter(q => q.isRequired) : [];
    const answeredQuestionTexts = new Set(answers.map(a => a.questionText));
    
    for (const question of requiredQuestions) {
        if (!answeredQuestionTexts.has(question.questionText)) {
            throw new Error(`Required question "${question.questionText}" is missing`);
        }
    }
    
    // Validate answers based on question type
    for (const answer of answers) {
        const question = this.questions.find(q => q.questionText === answer.questionText);
        if (question) {
            switch (question.questionType) {
                case 'rating':
                    const rating = parseFloat(answer.answer);
                    const minRating = question.ratingConfig?.minRating || 1;
                    const maxRating = question.ratingConfig?.maxRating || 5;
                    if (isNaN(rating) || rating < minRating || rating > maxRating) {
                        throw new Error(`Rating for "${answer.questionText}" must be between ${minRating} and ${maxRating}`);
                    }
                    break;
                case 'text':
                    if (typeof answer.answer !== 'string' || answer.answer.trim().length === 0) {
                        throw new Error(`Text answer for "${answer.questionText}" cannot be empty`);
                    }
                    if (question.maxLength && answer.answer.length > question.maxLength) {
                        throw new Error(`Text answer for "${answer.questionText}" exceeds maximum length of ${question.maxLength} characters`);
                    }
                    break;
            }
        }
    }
    
    // Calculate overall rating from rating questions
    let overallRating = null;
    const ratingAnswers = answers.filter(a => {
        const question = this.questions.find(q => q.questionText === a.questionText);
        return question && question.questionType === 'rating' && !isNaN(parseFloat(a.answer));
    });
    
    if (ratingAnswers.length > 0) {
        const sum = ratingAnswers.reduce((acc, curr) => acc + parseFloat(curr.answer), 0);
        overallRating = Number((sum / ratingAnswers.length).toFixed(1));
    }
    
    const studentResponse = {
        studentId,
        studentName: isAnonymous ? 'Anonymous' : studentName,
        studentEmail: isAnonymous ? 'anonymous@example.com' : studentEmail,
        answers: answers.map(a => {
            const question = this.questions.find(q => q.questionText === a.questionText);
            return {
                ...a,
                questionType: question?.questionType || 'text'
            };
        }),
        overallReason: overallReason || '',
        overallRating,
        isAnonymous,
        submittedAt: new Date()
    };
    return studentResponse;
};

// Method to add student response with validation
feedbackSchema.methods.addStudentResponse = function(studentId, studentName, studentEmail, answers, isAnonymous = false, overallReason = '') {
    if (this.hasStudentResponded(studentId)) {
        throw new Error('Student has already submitted feedback for this course');
    }
    const studentResponse = this.buildStudentResponse(studentId, studentName, studentEmail, answers, isAnonymous, overallReason);
    this.studentResponses.push(studentResponse);
    return studentResponse;
};

// Method to get summary
feedbackSchema.methods.getSummary = function() {
    return {
        feedbackTitle: this.feedbackTitle,
        totalStudents: this.studentResponses.length,
        totalQuestions: this.questions.length,
        averageRating: this.statistics.averageRating,
        responseRate: this.statistics.responseRate,
        questionSummary: this.questions.map(q => {
            const stats = this.statistics.questionStats.find(s => s.questionText === q.questionText);
            const summary = {
                questionText: q.questionText,
                questionType: q.questionType,
                totalResponses: stats ? stats.totalResponses : 0,
                sampleResponses: stats ? stats.responses.slice(0, 5) : []
            };
            
            if (q.questionType === 'rating' && stats) {
                summary.averageRating = stats.averageRating;
                summary.ratingDistribution = stats.ratingDistribution;
            } else if (q.questionType === 'text' && stats) {
                summary.averageWordCount = stats.averageWordCount;
                summary.totalWordCount = stats.wordCount;
            }
            
            return summary;
        })
    };
};
// Method to compute what isActive/isPublished SHOULD be right now, based on dates
feedbackSchema.methods.computeAutoStatus = function() {
    const now = new Date();
    const hasStarted = this.startDate && now >= this.startDate;
    const hasEnded = this.endDate && now > this.endDate;

    let isActive = this.isActive;
    let isPublished = this.isPublished;

    if (hasEnded) {
        isActive = false;
        isPublished = false;
    } else if (this.isDraft) {
        // not finished yet - students never see it
        isPublished = false;
    } else if (hasStarted) {
        isActive = true;
        isPublished = true;
    } else {
        // before startDate - not started yet
        isPublished = false;
    }

    return { isActive, isPublished };
};

// Method to apply the auto status to this document (does NOT save - caller decides)
feedbackSchema.methods.applyAutoStatus = function() {
    const { isActive, isPublished } = this.computeAutoStatus();
    let changed = false;

    if (this.isActive !== isActive) {
        this.isActive = isActive;
        changed = true;
    }
    if (this.isPublished !== isPublished) {
        this.isPublished = isPublished;
        changed = true;
    }

    return changed;
};

// Static method to sync ALL feedbacks' status based on current date/time
// Used by the cron job to sweep the whole collection
feedbackSchema.statics.syncAllStatuses = async function() {
    const now = new Date();

    // 1) Activate/publish feedbacks whose startDate has arrived and haven't ended.
    // Both conditions in one $and: as two `$or` keys of one object literal, the
    // second silently replaced the first, so forms that had already ended were
    // switched on here every minute (and off again by step 2).
    const activated = await this.updateMany(
        {
            startDate: { $lte: now },
            isDraft: { $ne: true },
            $and: [
                { $or: [{ endDate: null }, { endDate: { $exists: false } }, { endDate: { $gt: now } }] },
                { $or: [{ isActive: false }, { isPublished: false }] }
            ]
        },
        { $set: { isActive: true, isPublished: true, updatedAt: now, updatedBy: 'auto-scheduler' } }
    );

    // 2) Deactivate/unpublish feedbacks whose endDate has passed
    const endedResult = await this.updateMany(
        {
            endDate: { $ne: null, $lte: now },
            $or: [{ isActive: true }, { isPublished: true }]
        },
        { $set: { isActive: false, isPublished: false, updatedAt: now, updatedBy: 'auto-scheduler' } }
    );

    return {
        activatedCount: activated.modifiedCount || 0,
        endedCount: endedResult.modifiedCount || 0
    };
};
module.exports = mongoose.model("Feedback", feedbackSchema);