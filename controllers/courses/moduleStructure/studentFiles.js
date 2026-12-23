// "Download files" in an Other exercise's ⋮ menu (We Do, You Do): every
// student's uploaded files in one ZIP.
//
//   <exercise>.zip
//     ├── Asha K.zip            one per student who uploaded
//     │     ├── report.pdf      … or, when the exercise has several upload
//     │     └── slides.pptx         questions, a folder for each question
//     └── Missing files.txt     only when a file could not be read
//
//   GET /api/assessment/student-files           → counts, for the dialog
//   GET /api/assessment/student-files/download  → the ZIP, streamed
//   both: ?courseId&exerciseId&nodeId&nodeType&category
//
// Which files: the ones saved on the student's answer record (`othersFiles`),
// the same ones the Review page shows. A question holds only its latest
// answer, so a repeat attempt replaces the earlier files. Whatever is saved
// counts, also when the attempt is still open or was terminated.

const fs = require("fs");
const os = require("os");
const path = require("path");
const mongoose = require("mongoose");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");

const CourseStructure = require("../../../models/Courses/courseStructureModal");
const User = require("../../../models/UserModel");
const { resolveExercise, isStudentParticipant, plainText } = require("./liveDashboard");
const { isStaffUser } = require("../../../utils/staffAccess");
const { roleNamesOf, normalizeRoleName } = require("../../../utils/pocScope");
const { trialIdsOf } = require("../../../utils/trialUsers");
const { diskPathFor, isLocalStorageUrl, storagePathFromUrl } = require("../../../utils/storage");
const { bufferEntry, fileEntry, zipEntry, zipSize, zipChunks } = require("../../../utils/zipStream");
const { safeSegment, safeFileName, uniqueNames, studentZipNames } = require("../../../utils/studentFileNames");

const fail = (status, message) => Object.assign(new Error(message), { status });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ""));

// ── Who may download, and whose files ───────────────────────────────────────

/** The course's students this member of staff may see: the Live Dashboard's
 *  rule (a trainer sees the batches they teach, everyone else the whole
 *  course; trial participants are left out, as in its exports). */
async function studentsFor(user, courseId) {
  const course = await CourseStructure.findById(courseId)
    .select("institution batchAndParticipants")
    .populate({
      path: "batchAndParticipants.users.user",
      model: "LMS-User",
      select: "_id email firstName lastName rollNumber userId role",
      populate: { path: "role", model: "Role", select: "originalRole renameRole roleValue" },
    })
    .lean();
  if (!course) throw fail(404, "Course not found");
  if (course.institution && String(course.institution) !== String(user.institution || "")) {
    throw fail(403, "This course belongs to another institution");
  }

  const batches = course.batchAndParticipants || [];
  const isTrainer = (await roleNamesOf(user)).map(normalizeRoleName).some((n) => n.includes("trainer"));
  const own = isTrainer
    ? batches.filter((b) => (b.users || []).some((e) => String(e?.user?._id || e?.user || "") === String(user._id)))
    : [];
  const trial = trialIdsOf(course);
  const students = new Map();
  for (const batch of own.length ? own : batches) {
    for (const { user: u } of batch.users || []) {
      if (u?._id && !trial.has(String(u._id)) && isStudentParticipant(u)) students.set(String(u._id), u);
    }
  }
  return [...students.values()];
}

const isUploadQuestion = (q) =>
  q?.questionType === "others" && (q.othersQuestionType || "file-upload") !== "notion";

/** questionId → that question's saved files, from every record the student has
 *  for this exercise. Two records can exist (one filed under the tab's label,
 *  one under its key); the later answer with files wins. */
function savedFiles(user, courseId, exerciseId, category) {
  const byQuestion = new Map();
  const course = (user.courses || []).find((c) => String(c?.courseId || "") === String(courseId));
  for (const bucket of Object.values(course?.answers?.[category] || {})) {
    if (!Array.isArray(bucket)) continue;
    for (const entry of bucket) {
      if (String(entry?.exerciseId || "") !== String(exerciseId)) continue;
      for (const q of entry.questions || []) {
        const files = (Array.isArray(q?.othersFiles) ? q.othersFiles : []).filter((f) => f && (f.url || f.name));
        if (!files.length) continue;
        const at = new Date(q.submittedAt || 0).getTime() || 0;
        const id = String(q.questionId || "");
        if (!byQuestion.has(id) || at >= byQuestion.get(id).at) byQuestion.set(id, { at, files });
      }
    }
  }
  return byQuestion;
}

// ── Where a file is ─────────────────────────────────────────────────────────
// The address on an answer was sent by the student's browser, so it is never
// simply fetched. It is read from STORAGE_DIR by its path (whatever host it
// names), or — files from before the move to the VPS — from this app's own
// old Cloudinary account. Anything else is reported as missing.

const OLD_CLOUD = String(process.env.LEGACY_CLOUDINARY_CLOUD_NAME || "dusxfgvhi");
const OLD_FILE_MAX_BYTES = 100 * 1024 * 1024;
const OLD_FILE_TIMEOUT_MS = 20_000;
const OLD_FILES_TOTAL_MS = 45_000; // nginx gives up on a silent request at 60 s

const isOldCloudUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === "res.cloudinary.com" && !u.username
      && u.pathname.split("/")[1] === OLD_CLOUD;
  } catch { return false; }
};

/** { path, size } of a readable file in storage, or null. */
async function onDisk(filePath) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, "r");
    const stat = await handle.stat();
    return stat.isFile() ? { path: filePath, size: stat.size } : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function locate(url) {
  const value = String(url || "");
  if (isLocalStorageUrl(value)) {
    try { return await onDisk(diskPathFor(storagePathFromUrl(value))); } catch { return null; }
  }
  return isOldCloudUrl(value) ? { remote: value, size: 0 } : null;
}

/** Brings the old-account files of a download into a temporary folder. A file
 *  that does not arrive in time loses its `found`. Returns the folder. */
async function fetchOldFiles(files) {
  const wanted = files.filter((f) => f.found?.remote);
  if (!wanted.length) return null;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "student-files-"));
  const stopAt = Date.now() + OLD_FILES_TOTAL_MS;
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const index = next++;
      const file = wanted[index];
      const target = path.join(dir, String(index));
      try {
        const ms = Math.min(OLD_FILE_TIMEOUT_MS, stopAt - Date.now());
        if (ms <= 0) throw new Error("out of time");
        const reply = await fetch(file.found.remote, { redirect: "error", signal: AbortSignal.timeout(ms) });
        if (!reply.ok || !reply.body) throw new Error(`HTTP ${reply.status}`);
        let seen = 0;
        await pipeline(Readable.fromWeb(reply.body), new Transform({
          transform(chunk, _enc, done) {
            seen += chunk.length;
            done(seen > OLD_FILE_MAX_BYTES ? new Error("too large") : null, chunk);
          },
        }), fs.createWriteStream(target));
        file.found = await onDisk(target);
      } catch (e) {
        console.warn("[studentFiles] old file not fetched:", e.message);
        file.found = null;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return dir;
}

// ── What goes in the ZIP ────────────────────────────────────────────────────

/** Checks the caller and gathers the uploads: { name, uploadQuestions,
 *  totalStudents, students: [{ name, regNo, files: [{ name, question, at,
 *  found }] }] }. Throws an error with a `status` when it may not be done. */
async function gather(req) {
  const { courseId, exerciseId, nodeId, nodeType, category } = req.query;
  if (!isId(courseId) || !isId(exerciseId)) throw fail(400, "courseId and exerciseId are required");
  if (!(await isStaffUser(req.user))) throw fail(403, "Only staff can download students' files");
  const people = await studentsFor(req.user, courseId);

  const hit = await resolveExercise(exerciseId, nodeType, isId(nodeId) ? nodeId : null, category);
  if (!hit) throw fail(404, "Exercise not found");
  if (hit.exercise.exerciseType !== "Other") throw fail(400, "Only exercises of type Other have uploaded files");

  const questions = Array.isArray(hit.exercise.questions) ? hit.exercise.questions : [];
  const uploadQuestions = questions.filter(isUploadQuestion).length;
  const labels = new Map(questions.map((q, i) =>
    [String(q?._id || ""), [`Question ${i + 1}`, plainText(q?.title)].filter(Boolean).join(" - ")]));

  // Only this course's answers are read: a student's other courses can be large.
  const users = await User.find(
    { _id: { $in: people.map((p) => p._id) } },
    { courses: { $elemMatch: { courseId: new mongoose.Types.ObjectId(String(courseId)) } } },
  ).lean();
  const answersOf = new Map(users.map((u) => [String(u._id), u]));

  const students = [];
  for (const person of people) {
    const saved = savedFiles(answersOf.get(String(person._id)) || {}, courseId, exerciseId, hit.category);
    if (!saved.size) continue;
    // In the exercise's question order; a question deleted since comes last.
    const order = [...labels.keys()].filter((id) => saved.has(id));
    const ids = [...order, ...[...saved.keys()].filter((id) => !labels.has(id))];
    const files = [];
    for (const id of ids) {
      const { at, files: list } = saved.get(id);
      const found = await Promise.all(list.map((f) => locate(f.url)));
      list.forEach((f, i) => files.push({
        name: String(f.name || path.posix.basename(storagePathFromUrl(f.url)) || "file"),
        question: labels.get(id) || "Removed question",
        at,
        found: found[i],
      }));
    }
    students.push({
      name: `${person.firstName || ""} ${person.lastName || ""}`.trim() || person.email || "Student",
      regNo: person.rollNumber || person.userId || "",
      files,
    });
  }
  students.sort((a, b) => a.name.localeCompare(b.name) || String(a.regNo).localeCompare(String(b.regNo)));

  return {
    name: plainText(hit.exercise.exerciseInformation?.exerciseName) || "Student files",
    uploadQuestions,
    totalStudents: people.length,
    students,
  };
}

const missingOf = (students) => students.flatMap((s) =>
  s.files.filter((f) => !f.found).map((f) => ({ student: s.name, regNo: s.regNo, question: f.question, file: f.name })));

/** The outer ZIP's entries. */
function zipPlan({ uploadQuestions, students }) {
  const withFiles = students.filter((s) => s.files.some((f) => f.found));
  const zipNames = studentZipNames(withFiles);
  const entries = withFiles.map((s, i) => {
    const files = s.files.filter((f) => f.found);
    const byQuestion = uploadQuestions > 1 || new Set(s.files.map((f) => f.question)).size > 1;
    const folders = new Map();
    const inner = files.map((f) => {
      const folder = byQuestion ? safeSegment(f.question, "Question", 60) : "";
      if (!folders.has(folder)) folders.set(folder, uniqueNames());
      const name = folders.get(folder)(safeFileName(f.name, "file"));
      return fileEntry(folder ? `${folder}/${name}` : name, f.found.path, f.found.size, f.at);
    });
    return zipEntry(zipNames[i], inner, Math.max(...files.map((f) => f.at)));
  });
  const missing = missingOf(students);
  if (missing.length) {
    const lines = missing.map((m) => `${m.student}${m.regNo ? ` (${m.regNo})` : ""} | ${m.question} | ${m.file}`);
    entries.push(bufferEntry("Missing files.txt", Buffer.from(
      `\ufeffThese files could not be read from the server, so they are not in this ZIP:\r\n\r\n${lines.join("\r\n")}\r\n`,
    )));
  }
  return { entries, missing };
}

const sendError = (res, error) => {
  if (!error.status) console.error("studentFiles error:", error);
  res.status(error.status || 500).json({
    message: [{ key: "error", value: error.status ? error.message : "Could not prepare the students' files" }],
  });
};

// ── GET /api/assessment/student-files ───────────────────────────────────────
exports.getStudentFilesSummary = async (req, res) => {
  try {
    const data = await gather(req);
    const found = data.students.flatMap((s) => s.files).filter((f) => f.found);
    res.status(200).json({
      exerciseName: data.name,
      uploadQuestions: data.uploadQuestions,
      totalStudents: data.totalStudents,
      studentsWithFiles: data.students.length,
      studentsInZip: data.students.filter((s) => s.files.some((f) => f.found)).length,
      files: found.length,
      bytes: found.reduce((sum, f) => sum + f.found.size, 0),
      missing: missingOf(data.students),
    });
  } catch (error) {
    sendError(res, error);
  }
};

// ── GET /api/assessment/student-files/download ──────────────────────────────
exports.downloadStudentFiles = async (req, res) => {
  let tempDir = null;
  try {
    const data = await gather(req);
    if (!data.students.length) throw fail(404, "No student has uploaded a file yet");
    tempDir = await fetchOldFiles(data.students.flatMap((s) => s.files));
    const { entries, missing } = zipPlan(data);
    if (missing.length && entries.length === 1) {
      throw fail(404, "The uploaded files could not be found on the server");
    }

    // The page names the saved file itself (the name typed in the dialog).
    res.set({
      "Content-Type": "application/zip",
      "Content-Length": String(zipSize(entries)),
      "Content-Disposition": 'attachment; filename="student-files.zip"',
      "Cache-Control": "no-store, no-transform",
      "X-Missing-Files": String(missing.length),
      "Access-Control-Expose-Headers": "Content-Length, X-Missing-Files",
    });
    await pipeline(Readable.from(zipChunks(entries), { objectMode: false }), res);
  } catch (error) {
    if (!res.headersSent) sendError(res, error);
    else {
      // Part of the ZIP is out: cut the connection, so the browser reports a
      // failed download instead of saving a broken file.
      if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("studentFiles download stopped:", error.message);
      res.destroy();
    }
  } finally {
    if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
};
