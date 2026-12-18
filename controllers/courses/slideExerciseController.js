const mongoose = require("mongoose");
const { SlideExercise, SlideExerciseAttempt } = require("../../models/Courses/SlideExerciseModel");
const { roleNamesOf } = require("../../utils/pocScope");

// Slide exercises (see models/Courses/SlideExerciseModel.js). Trainers attach
// N programming questions to a slide of a PPT / page of a PDF or Word document
// / moment of a video; students open them in a small pop-up there, write code
// and press Run. Nothing is judged or handed in: what is kept is that the
// student ran the question ("attended"), for the trainer's count and the reports.

const msg = (value, key = "error") => ({ message: [{ key, value }] });

const isStudent = async (user) => {
  try {
    const names = await roleNamesOf(user);
    return names.some((n) => String(n).toLowerCase().includes("student"));
  } catch {
    return false;
  }
};

const str = (v) => (v == null ? "" : String(v));

// Where an exercise sits: slide n (PPT), page n (PDF / Word) or m:ss (video).
const FILE_TYPES = ["ppt", "pdf", "video", "word"];
const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
};
const placeOf = (fileType, position) =>
  fileType === "video" ? clock(position) : `${fileType === "ppt" ? "Slide" : "Page"} ${position}`;
const newId = () => new mongoose.Types.ObjectId().toString();

const parseFolderPath = (raw) => {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string" && raw.trim()) {
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
};

// Test cases a question carries, whatever the form named them.
const testCasesOf = (q) => {
  for (const key of ["testCases", "testcases", "test_cases"]) {
    if (Array.isArray(q?.[key])) return { key, list: q[key] };
  }
  return { key: "testCases", list: [] };
};
const isHidden = (tc) => !!(tc?.isHidden ?? tc?.hidden ?? tc?.is_hidden ?? (tc?.isSample === false && tc?.visible === false));

// A question as a student may see it: hidden test cases keep their place but
// not their data, and the trainer's solution is left out.
const forStudent = (q) => {
  const out = { ...q };
  const { key, list } = testCasesOf(q);
  out[key] = list.map((tc, i) => (isHidden(tc) ? { _id: tc?._id, id: tc?.id, isHidden: true, hidden: true, index: i } : tc));
  for (const k of ["solution", "solutions", "solutionCode", "referenceSolution", "answer", "answers", "correctCode"]) delete out[k];
  return out;
};

// Give every question a stable string _id (attempts point at it).
const withIds = (questions) =>
  (Array.isArray(questions) ? questions : [])
    .filter((q) => q && typeof q === "object")
    .map((q) => ({ ...q, _id: str(q._id || q.id) || newId() }));

// Sets `attended: { students, byQuestion: { <question id>: students } }` on each
// exercise — different students, over the questions it has now.
const addAttended = async (exercises) => {
  const rows = await SlideExerciseAttempt.aggregate([
    { $match: { exerciseId: { $in: exercises.map((e) => e._id) } } },
    { $group: { _id: { exerciseId: "$exerciseId", questionId: "$questionId", userId: "$userId" } } },
  ]);
  for (const e of exercises) {
    const all = new Set();
    const byQuestion = {};
    for (const q of e.questions) byQuestion[str(q?._id)] = 0;
    for (const { _id: r } of rows) {
      if (String(r.exerciseId) !== String(e._id) || !(r.questionId in byQuestion)) continue;
      byQuestion[r.questionId] += 1;
      all.add(String(r.userId));
    }
    e.attended = { students: all.size, byQuestion };
  }
};

// GET /slide-exercises/:entityType/:entityId?fileId=&tabType=&subcategory=&folderPath=
exports.listSlideExercises = async (req, res) => {
  try {
    const { entityType, entityId } = req.params;
    const fileId = str(req.query.fileId);
    if (!fileId) return res.status(400).json(msg("fileId is required"));
    // entityId + fileId pin the file (the trainer and student pages spell the
    // node type differently: "topics" / "topic"), so the type is not matched.
    const filter = { entityId, fileId, isActive: { $ne: false } };
    const docs = await SlideExercise.find(filter).sort({ position: 1 }).lean();
    const student = await isStudent(req.user);
    const exercises = docs.map((d) => ({
      _id: d._id,
      position: d.position,
      title: d.title,
      fileType: d.fileType,
      module: d.module || "Core Programming",
      languages: d.languages || [],
      updatedAt: d.updatedAt,
      questions: student ? (d.questions || []).map(forStudent) : d.questions || [],
    }));

    // The student's own work, so the pop-up can tick what they have attended.
    if (student && exercises.length) {
      const mine = await SlideExerciseAttempt.find({ userId: req.user._id, exerciseId: { $in: exercises.map((e) => e._id) } })
        .select("exerciseId questionId attemptNo status passed total submittedAt")
        .sort({ submittedAt: -1 })
        .lean();
      const byEx = new Map();
      for (const a of mine) {
        const k = String(a.exerciseId);
        if (!byEx.has(k)) byEx.set(k, {});
        const per = byEx.get(k);
        if (!per[a.questionId]) per[a.questionId] = { attempts: 0, best: null, last: a };
        const p = per[a.questionId];
        p.attempts += 1;
        if (!p.best || (a.passed || 0) > (p.best.passed || 0)) p.best = a;
      }
      for (const e of exercises) e.myAttempts = byEx.get(String(e._id)) || {};
    }
    // The trainer: how many students have attended each exercise and question.
    if (!student && exercises.length) await addAttended(exercises);
    return res.json({ data: { exercises } });
  } catch (err) {
    console.error("listSlideExercises:", err);
    return res.status(500).json(msg("Could not load the slide exercises"));
  }
};

// PUT /slide-exercises/:entityType/:entityId — create or replace the exercise
// of one slide: { fileId, position, title, questions, tabType, subcategory,
// folderPath, fileName, fileType, courseId }. An empty question list removes it.
exports.saveSlideExercise = async (req, res) => {
  try {
    if (await isStudent(req.user)) return res.status(403).json(msg("Only trainers can change slide exercises"));
    const { entityType, entityId } = req.params;
    const b = req.body || {};
    const fileId = str(b.fileId);
    const fileType = FILE_TYPES.includes(b.fileType) ? b.fileType : "ppt";
    // A video's exercise sits at a whole second (0 is the start); a slide or
    // page number starts at 1.
    const position = fileType === "video" ? Math.floor(Number(b.position)) : Number(b.position);
    if (!fileId || !Number.isInteger(position) || position < (fileType === "video" ? 0 : 1)) {
      return res.status(400).json(msg(fileType === "video" ? "fileId and a time in the video are required" : "fileId and a slide number are required"));
    }
    const questions = withIds(b.questions);
    const key = { entityId, fileId, position };
    if (!questions.length) {
      await SlideExercise.deleteOne(key);
      return res.json({ data: { exercise: null }, ...msg("Exercise removed", "success") });
    }
    const exercise = await SlideExercise.findOneAndUpdate(
      key,
      {
        $set: {
          entityType,
          tabType: str(b.tabType),
          subcategory: str(b.subcategory),
          folderPath: parseFolderPath(b.folderPath),
          fileName: str(b.fileName),
          fileType,
          courseId: str(b.courseId),
          title: str(b.title).trim() || `Exercise · ${placeOf(fileType, position)}`,
          module: ["Frontend", "Database"].includes(b.module) ? b.module : "Core Programming",
          languages: Array.isArray(b.languages) ? b.languages.map(str).filter(Boolean).slice(0, 20) : [],
          questions,
          isActive: true,
          updatedBy: req.user._id,
        },
        $setOnInsert: { createdBy: req.user._id },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    return res.json({ data: { exercise }, ...msg("Exercise saved", "success") });
  } catch (err) {
    console.error("saveSlideExercise:", err);
    return res.status(500).json(msg("Could not save the exercise"));
  }
};

// DELETE /slide-exercises/item/:id
exports.deleteSlideExercise = async (req, res) => {
  try {
    if (await isStudent(req.user)) return res.status(403).json(msg("Only trainers can change slide exercises"));
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json(msg("Bad exercise id"));
    await SlideExercise.deleteOne({ _id: req.params.id });
    return res.json(msg("Exercise removed", "success"));
  } catch (err) {
    console.error("deleteSlideExercise:", err);
    return res.status(500).json(msg("Could not remove the exercise"));
  }
};

// GET /slide-exercises/item/:id/attempts — trainers: every student's attempts;
// students: their own.
exports.listAttempts = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json(msg("Bad exercise id"));
    const filter = { exerciseId: req.params.id };
    if (await isStudent(req.user)) filter.userId = req.user._id;
    if (req.query.questionId) filter.questionId = str(req.query.questionId);
    const attempts = await SlideExerciseAttempt.find(filter)
      .sort({ submittedAt: -1 })
      .limit(500)
      .populate("userId", "firstName lastName email")
      .lean();
    return res.json({ data: { attempts } });
  } catch (err) {
    console.error("listAttempts:", err);
    return res.status(500).json(msg("Could not load the attempts"));
  }
};

// ── Running a question ──────────────────────────────────────────────────────
// The stored test cases are judged here (services/codeJudge, as /api/run/judge
// does), so hidden cases stay on the server: a student gets pass / fail only.
const inflight = new Set();

const findQuestion = async (exerciseId, questionId) => {
  if (!mongoose.Types.ObjectId.isValid(exerciseId)) return { error: [400, "Bad exercise id"] };
  const exercise = await SlideExercise.findById(exerciseId).lean();
  if (!exercise || exercise.isActive === false) return { error: [404, "This exercise is no longer on the slide"] };
  const question = (exercise.questions || []).find((q) => str(q._id) === str(questionId));
  if (!question) return { error: [404, "This question is no longer in the exercise"] };
  return { exercise, question };
};

const nextAttemptNo = async (exerciseId, userId, questionId) =>
  (await SlideExerciseAttempt.countDocuments({ exerciseId, userId, questionId })) + 1;

const statusOf = (passed, total) => (total > 0 && passed === total ? "passed" : passed > 0 ? "partial" : "failed");

// POST /slide-exercises/item/:id/judge
//   { questionId, language, files:[{path,content,isEntryPoint}], version?, queue_token?, submit? }
// Runs the code against the question's test cases. submit=true stores the
// attempt. The pop-up no longer tests or submits: this stays for pages opened
// before it became Run only.
exports.judgeSlideQuestion = async (req, res) => {
  const userId = str(req.user?._id);
  if (inflight.has(userId)) return res.status(429).json({ error: "A previous run is still in progress." });
  inflight.add(userId);
  try {
    const { questionId, language, files = [], version, queue_token, submit } = req.body || {};
    if (!language || !Array.isArray(files) || !files.length) return res.status(400).json({ error: "language and files[] are required." });
    const totalBytes = files.reduce((n, f) => n + (f?.content?.length || 0), 0);
    if (totalBytes > 200_000) return res.status(413).json({ error: "Total code exceeds 200KB limit." });
    const found = await findQuestion(req.params.id, questionId);
    if (found.error) return res.status(found.error[0]).json({ error: found.error[1] });
    const { exercise, question } = found;
    const testCases = testCasesOf(question).list.filter((tc) => tc && (tc.input != null || tc.expectedOutput != null));
    if (!testCases.length) return res.status(400).json({ error: "This question has no test cases to run." });

    const { judge } = require("../../services/codeJudge");
    const maxMarks = Number(question.score ?? question.points ?? 10) || 10;
    const result = await judge({
      language,
      files,
      testCases,
      maxMarks,
      functionName: question?.solutions?.functionName || null,
      executionType: question?.executionType || null,
      functionContract: question?.functionContract || null,
      runTimeoutMs: 8000,
      version: version || null,
      queueToken: typeof queue_token === "string" ? queue_token : null,
    });

    const student = await isStudent(req.user);
    const perCase = (result.perCase || []).map((c) =>
      student && c.hidden ? { index: c.index, passed: c.passed, hidden: true, verdict: c.verdict, timeMs: c.timeMs } : c
    );
    const out = { ...result, perCase };
    if (student) out.log = (result.log || []).filter((l) => l.type !== "debug");

    if (submit) {
      const attemptNo = await nextAttemptNo(exercise._id, req.user._id, str(questionId));
      const attempt = await SlideExerciseAttempt.create({
        exerciseId: exercise._id,
        questionId: str(questionId),
        userId: req.user._id,
        courseId: exercise.courseId,
        fileId: exercise.fileId,
        position: exercise.position,
        attemptNo,
        language: str(language),
        code: files.map((f) => (files.length > 1 ? `// ${f.path}\n${f.content || ""}` : f.content || "")).join("\n\n"),
        passed: result.passed || 0,
        total: result.total || testCases.length,
        status: result.perCase?.some((c) => c.verdict === "JE") ? "error" : statusOf(result.passed || 0, result.total || 0),
        results: perCase.map((c) => ({ index: c.index, passed: !!c.passed, hidden: !!c.hidden, verdict: c.verdict })),
      });
      out.attempt = { _id: attempt._id, attemptNo, status: attempt.status };
    }
    return res.json(out);
  } catch (err) {
    console.error("judgeSlideQuestion:", err);
    return res.status(500).json({ error: err?.message || "Judge error." });
  } finally {
    inflight.delete(userId);
  }
};

// The start of today in India, where the courses run.
const IST_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const startOfToday = () => new Date(Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS - IST_MS);

// The student pressed Run: they attended this question today. Later runs of
// the day only count up `runs`; the code never reaches the server. A day's own
// record keeps the Daily Report on the day the work was done.
const recordRun = async (user, exercise, questionId, language) => {
  if (!(await isStudent(user))) return null; // a trainer trying the student view is not attendance
  const key = { exerciseId: exercise._id, userId: user._id, questionId };
  const again = await SlideExerciseAttempt.findOneAndUpdate(
    { ...key, status: "ran", submittedAt: { $gte: startOfToday() } },
    { $inc: { runs: 1 } },
    { new: true },
  ).lean();
  return again || SlideExerciseAttempt.create({
    ...key,
    courseId: exercise.courseId,
    fileId: exercise.fileId,
    position: exercise.position,
    attemptNo: await nextAttemptNo(exercise._id, user._id, questionId),
    language,
    status: "ran",
    runs: 1,
  });
};

// POST /slide-exercises/item/:id/attempt
//   { questionId, language, status: "ran" }  — the student pressed Run (above)
//   { questionId, language, code | files, passed?, total?, status? }
//     — a submit from a page opened before the pop-up became Run only
exports.recordAttempt = async (req, res) => {
  try {
    const b = req.body || {};
    const found = await findQuestion(req.params.id, b.questionId);
    if (found.error) return res.status(found.error[0]).json(msg(found.error[1]));
    const { exercise } = found;
    if (b.status === "ran") {
      const ran = await recordRun(req.user, exercise, str(b.questionId), str(b.language));
      return res.json({ data: { attempt: ran && { _id: ran._id, attemptNo: ran.attemptNo, status: "ran", runs: ran.runs } } });
    }
    const code = typeof b.code === "string"
      ? b.code
      : Array.isArray(b.files)
        ? b.files.map((f) => `/* ${str(f?.path || f?.name)} */\n${str(f?.content)}`).join("\n\n")
        : "";
    if (code.length > 300_000) return res.status(413).json(msg("The answer is too large"));
    const passed = Math.max(0, Number(b.passed) || 0);
    const total = Math.max(0, Number(b.total) || 0);
    const status = ["passed", "partial", "failed", "error", "submitted"].includes(b.status) ? b.status : statusOf(passed, total);
    const attemptNo = await nextAttemptNo(exercise._id, req.user._id, str(b.questionId));
    const attempt = await SlideExerciseAttempt.create({
      exerciseId: exercise._id,
      questionId: str(b.questionId),
      userId: req.user._id,
      courseId: exercise.courseId,
      fileId: exercise.fileId,
      position: exercise.position,
      attemptNo,
      language: str(b.language),
      code,
      passed,
      total,
      status,
      results: Array.isArray(b.results) ? b.results.slice(0, 200) : [],
    });
    return res.json({ data: { attempt: { _id: attempt._id, attemptNo, status } } });
  } catch (err) {
    console.error("recordAttempt:", err);
    return res.status(500).json(msg("Could not save the attempt"));
  }
};

// GET /slide-exercises/course/:courseId/report
// The Daily Report's "I Do Exercises": every live slide exercise of a course
// (questions cut to id + title) and every stored attempt on them (no code, no
// test output). Read-only; trainers and admins only.
const asText = (v) => {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join(" ");
  if (typeof v === "object") return asText(v.value ?? v.text ?? "");
  return String(v);
};
exports.courseReport = async (req, res) => {
  try {
    const courseId = str(req.params.courseId);
    if (!mongoose.Types.ObjectId.isValid(courseId)) return res.status(400).json(msg("Bad course id"));
    if (await isStudent(req.user)) return res.status(403).json(msg("Only trainers and admins can see this report"));
    const cid = new mongoose.Types.ObjectId(courseId);
    // The course's nodes: an exercise saved without a course id still counts
    // when its slide sits in this course.
    const nodeModels = [
      require("../../models/Courses/moduleStructure/moduleModal"),
      require("../../models/Courses/moduleStructure/subModuleModal"),
      require("../../models/Courses/moduleStructure/topicModal"),
      require("../../models/Courses/moduleStructure/subTopicModal"),
    ];
    const nodeIds = (await Promise.all(nodeModels.map((M) => M.find({ courses: cid }, { _id: 1 }).lean())))
      .flat()
      .map((d) => str(d._id));
    const exercises = await SlideExercise.find({
      isActive: { $ne: false },
      $or: [{ courseId }, { entityId: { $in: nodeIds } }],
    }).lean();
    const attempts = exercises.length
      ? await SlideExerciseAttempt.find(
          { exerciseId: { $in: exercises.map((e) => e._id) } },
          { exerciseId: 1, questionId: 1, userId: 1, status: 1, passed: 1, total: 1, attemptNo: 1, submittedAt: 1 },
        ).lean()
      : [];
    return res.json({
      data: {
        exercises: exercises.map((e) => ({
          _id: str(e._id),
          entityType: e.entityType,
          entityId: str(e.entityId),
          tabType: e.tabType || "",
          subcategory: e.subcategory || "",
          fileId: str(e.fileId),
          fileName: e.fileName || "",
          fileType: e.fileType || "ppt",
          position: Number(e.position) || 0,
          place: placeOf(e.fileType, Number(e.position) || 0),
          title: e.title || "",
          module: e.module || "",
          questions: (e.questions || [])
            .filter((q) => q && typeof q === "object")
            .map((q, i) => ({ _id: str(q._id || q.id), title: asText(q.title ?? q.questionTitle ?? q.name) || `Question ${i + 1}` })),
          createdAt: e.createdAt || null,
        })),
        attempts: attempts.map((a) => ({
          exerciseId: str(a.exerciseId),
          questionId: str(a.questionId),
          userId: str(a.userId),
          status: a.status || "",
          passed: Number(a.passed) || 0,
          total: Number(a.total) || 0,
          attemptNo: Number(a.attemptNo) || 1,
          submittedAt: a.submittedAt || null,
        })),
      },
    });
  } catch (err) {
    console.error("slide exercise courseReport:", err);
    return res.status(500).json(msg("Could not load the slide exercises"));
  }
};

module.exports.helpers = { forStudent, testCasesOf, isHidden, isStudent, msg, str };
