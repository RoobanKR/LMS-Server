const express = require("express");
const connectDB = require("./config/db");
// Before the routes: it guards the storage and mail modules they load.
const studentView = require("./utils/studentView");
const cors = require("cors");
const compression = require("compression");
const app = express();
const path = require("path");
const cookieParser = require("cookie-parser");
const http = require('http');
const socketIO = require('./utils/socket');   // ← shared utility only; NO second socketIo import
const jwt = require('jsonwebtoken');
const config = require('config');
// Socket auth MUST use the same secret that signs tokens (config/secretToken.js
// + middlewares/userAuth.js both use JWT_TOKEN_KEY). process.env.JWT_SECRET was
// a different/undefined value, so every socket was unauthenticated.
const JWT_TOKEN_KEY = config.get('JWT_TOKEN_KEY');

const fileUpload = require("express-fileupload");
const userAuth = require("./routes/userAuth");
const storageRoutes = require("./routes/storageRoutes");
const institutionRoutes = require("./routes/institutionRoutes");
const reportSettingsRoutes = require("./routes/reportSettingsRoutes");
const dynamicContentRoutes = require("./routes/dynamicContent/courseStructureDynamicRoutes");
const clientManagementRoutes = require("./routes/clientManagementRoutes");
const serviceMappingRoutes = require("./routes/serviceMappingRoutes");
const pedagogyStructureRoutes = require("./routes/dynamicContent/pedagogyStructureRoutes");
const courseStructureRoutes = require("./routes/courses/courseStructureRoutes");
const moduleStructureRoutes = require("./routes/courses/moduleStructureRoutes");
const moduleRoutes = require("./routes/courses/moduleStructure/moduleRoutes");
const topicRoutes = require("./routes/courses/moduleStructure/topicRoutes");
const subTopicRoutes = require("./routes/courses/moduleStructure/subTopicRoutes");
const subModuleRoutes = require("./routes/courses/moduleStructure/subModuleRoutes");
const pedagogViewyRoutes = require("./routes/courses/moduleStructure/pedagogyViewRoutes");
const CalendarScheduleRoutes = require("./routes/courses/calendarScheduleRoutes");
const levelRoutes = require("./routes/courses/moduleStructure/levelsRoutes");
const printSettingRoutes = require("./routes/dynamicContent/printSettingRoutes");
const compilerRoutes = require("./routes/compilerRoutes");
const studentWorkspaceRoutes = require("./routes/studentWorkspaceRoutes");
const questionDraftRoutes = require("./routes/questionDraftRoutes");
const documentExtractionRoutes = require("./routes/documentExtractionRoutes");
const videoTranscriptionRoutes = require("./routes/videoTranscriptionRoutes");
const roleRoutes = require("./routes/roleRoutes");
const NoteRoutes = require("./routes/noteRoutes");
const chatHistoryRoutes = require('./routes/chatHistoryRoutes');
const GroupParticipantsRoutes = require("./routes/courses/groupParticipantsRoutes");
const AnswerRoutes = require("./routes/courses/moduleStructure/answerRoutes");
const notificationRoutes = require('./routes/notificationRoutes');
const exceriseandQuestionRoutes = require('./routes/courses/moduleStructure/exerciseAndQuestionRoutes');
const QuestionbankRoutes = require('./routes/courses/questionBankRoutes');
const liveQuestionRoutes = require('./routes/courses/moduleStructure/liveQuestionRoutes');
const liveDashboardRoutes = require('./routes/courses/moduleStructure/liveDashboardRoutes');
const liveScreensRoutes = require('./routes/courses/moduleStructure/liveScreensRoutes');
const { registerLiveDashboardHandlers } = require('./utils/liveDashboardSocket');
const { registerLiveScreenHandlers } = require('./utils/liveScreenSocket');
const { registerMessagingHandlers } = require('./utils/messagingSocket');
// Live interactive compiler (Java/C/C++/C#): gateway to the self-hosted
// compiler service. Stays off until COMPILER_REDIS_URL is set.
const { initCompiler, registerCompilerSocket, compilerRouter } = require('./compiler');
// Import progress routes
const progressRoutes = require('./routes/progressRoutes')
const activityLogRoutes = require('./routes/activityLogRoutes')
const pptConversionRoutes = require('./routes/courses/pptConversionRoutes');
const slideExerciseRoutes = require('./routes/courses/slideExerciseRoutes');
const strictModeRoutes = require('./routes/courses/strictModeRoutes');
const livePollRoutes = require('./routes/courses/livePollRoutes');
const slideToolRoutes = require('./routes/courses/slideToolRoutes');
const { registerLivePollSocket } = require('./controllers/courses/livePollController');
const { registerFileAnswersSocket } = require('./utils/fileAnswers');
const { registerWhiteboardSocket } = require('./controllers/courses/whiteboardController');
const testYourSkillsRoutes = require('./routes/courses/moduleStructure/testYourSkillsRoutes');
const retestRoutes = require('./routes/courses/moduleStructure/retestRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes');  // Import feedback routes
const peopleChatRoutes = require('./routes/peopleChatRoutes');
const { startStatusSyncCron } = require("./cron/feedbackStatusSync");
const backupRoutes = require('./routes/backupRoutes');
const { startBackupScheduler } = require("./cron/backupScheduler");
const { startCodeFilesCleanupCron } = require("./cron/codeFilesCleanup");
const { startAttendanceMissingCron } = require("./cron/attendanceMissingNotify");

const programCalendarRoutes = require("./routes/courses/programCalendarRoutes");
const sessionAllocationRoutes = require("./routes/courses/sessionAllocationRoutes");
const approvalRequestRoutes = require("./routes/courses/approvalRequestRoutes");
const moduleAssessmentRoutes = require("./routes/courses/moduleAssessmentRoutes");
const instituteHolidayCalendarRoutes = require("./routes/instituteHolidayCalendarRoutes");
const degreeAndDepartmentRoutes = require("./routes/dynamicContent/degreeAndDepartmentRoutes");
const attendanceRoutes = require("./routes/courses/attendanceRoutes");
const glossaryRoutes = require("./routes/courses/glossaryRoutes");
// Use progress routes
// Connect Database. Once connected, fill `firstLoginAt` for users who signed
// in before that field existed (utils/firstLogin) — a no-op after the first run.
connectDB()
  .then(() => require("./utils/firstLogin").backfillFirstLoginAt())
  .then((n) => { if (n) console.log(`First login recorded for ${n} existing user(s) from their sign-in history`); })
  .catch((err) => console.error("First-login backfill failed:", err.message));
app.use('/Developers Backup/LMS', express.static('\\\\192.168.1.4\\Developers Backup\\LMS'));

// A PPT slideshow's SVG is text: sent compressed it is about a sixth of its size.
app.use('/uploads/storage/ppt-shows', compression());
// User content lives at STORAGE_DIR, which can be mounted outside the deployed
// app folder so a code release cannot erase files. The same public URL prefix
// is used by utils/storage.js when saving database links.
// The browser asks first (OPTIONS) when a page reads a file with a header of its
// own. express.static answers that with 405, and the page then never gets the
// file: since 14 Dec 2026 every PDF / Word file read on a page (X-Payload-Key,
// Client lib/payloadEncryption.ts) failed that way. These files are readable
// from any page (Access-Control-Allow-Origin below), so the answer is yes.
app.options(/^\/uploads\/storage\//, (req, res) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD',
    'Access-Control-Allow-Headers': req.get('Access-Control-Request-Headers') || 'Range',
    'Access-Control-Max-Age': '86400',
    Vary: 'Access-Control-Request-Headers',
  });
  res.status(204).end();
});
app.use('/uploads/storage', express.static(require('./utils/storage').STORAGE_DIR, {
  fallthrough: false,
  dotfiles: 'deny',
  index: false,
  maxAge: 0,
  setHeaders(res, filePath) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // LibreOffice PPT slideshows load in an iframe on the client, whose pages
    // send COEP (for the Python terminal) — a cross-origin frame must opt in.
    if (/[\\/]ppt-shows[\\/]/.test(filePath)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
      // Its pictures are named by their content (utils/showPictures.js), so a
      // browser that has one never needs to ask for it again.
      if (!/\.(svg|json)$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));
// Legacy client-logo uploads remain under Server/uploads/client-logos.
app.use('/uploads', express.static(require('path').join(__dirname, 'uploads')));

// Init Middleware
// gzip every compressible response. The big JSON list endpoints (users
// directory, courses analytics) are highly repetitive and shrink ~85-90%;
// no streaming/SSE endpoints exist in this app (checked), so buffering is
// safe. Binary uploads/downloads are skipped by the default content-type
// filter.
app.use(compression());
// Saved program output files (routes/codeFileRoutes.js) can be a few MB, above
// the 100 KB default below: 5 MB of files, up to twice that as JSON (base64,
// escaped quotes). Parsing them here first makes the later json() calls skip
// the already-parsed body. A rejected body is handed to the route instead of
// failing here, before cors() — the browser could not read that.
const codeFilesJson = express.json({ limit: '12mb' });
app.use('/api/code-files', (req, res, next) => codeFilesJson(req, res, (err) => {
  if (err) { req._body = true; req.codeFilesBodyError = err; }
  next();
}));
// Question add / update: a database question carries its setup script (up to
// 64 KB, checked in exerciseAndQuestion.js) and the update call sends the
// question twice (nested and top level), which can pass the 100 KB default.
// A React question carries two projects of files (up to 200 KB each), and a
// student submits one.
app.use(['/question-add', '/question-update', '/api/db', '/courses/answers/submit-multiple-files'], express.json({ limit: '1mb' }));
// A whiteboard drawing saved as a teacher note (boardNoteController.js)
app.use('/board-notes', express.json({ limit: '16mb' }));
app.use(express.json({ extended: false }));
// Allowed browser origins. The built-in list is the Vercel deployments plus
// local dev; CORS_ORIGINS adds any others (comma-separated) so a new host does
// not need a code change — an unlisted origin has every API call blocked by the
// browser, which looks exactly like the API being down.
const CORS_ORIGINS = [
  "https://lms-client-five-theta.vercel.app",
  "http://187.126.118.102",
  "https://lms-smartcliff-71ug4ew5q-muthurajanparthsarathys-projects.vercel.app",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:3002",
  ...String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
];

app.use(cors({
  origin: CORS_ORIGINS,
  methods: ["GET", "POST", "PUT", "DELETE","PATCH"],
  credentials: true,
  exposedHeaders: ["Content-Length", "Authorization", "X-Payload-Error"],
}));
app.use(cookieParser());
// Encrypted requests and replies: the public key the browser seals with; the
// step that seals every JSON reply for the page that asked (and drops password
// hashes from all of them); and the step that opens a sealed body before any
// route reads req.body. Plain requests pass through untouched
// (middlewares/encryptResponse.js, middlewares/decryptPayload.js).
const { decryptPayload, payloadKeyRoute } = require("./middlewares/decryptPayload");
const { encryptResponse } = require("./middlewares/encryptResponse");
app.get("/api/payload-key", payloadKeyRoute);
app.use(encryptResponse);
app.use(decryptPayload);
app.use(express.json());
app.use(fileUpload({
  limits: { fileSize: 100 * 1024 * 1024 },
  abortOnLimit: true,
  createParentPath: true,
  useTempFiles: false,
  // Browsers send file names as UTF-8; busboy otherwise reads them as latin1.
  defParamCharset: "utf8",
  // Strip only what is unsafe in a file name (path separators, reserved and
  // control characters). `true` also stripped spaces, dots and every
  // non-English letter, so "பாடம் 1.pptx" was saved as "1p.pptx".
  safeFileNames: /[\\/:*?"<>|\u0000-\u001f]/g,
  // `true` keeps only 3 extension characters: .pptx became .ptx and .webm
  // became .ebm (which the recording upload then rejected).
  preserveExtension: 10,
}));
app.use(express.urlencoded({ extended: true }));

// ─── Create HTTP server ───────────────────────────────────────────────────────
const server = http.createServer(app);

// ─── Init socket utility (ONE instance, used everywhere) ─────────────────────
socketIO.init(server);

// ─── Attach auth middleware + room handlers to the SAME io instance ───────────
const io = socketIO.getIO();
// The notifiers that push live (utils/notificationRouting.js, the evaluation
// notice in answer.js) look for the server here; it was never set, so their
// bell rows only showed on the next poll.
global.io = io;
initCompiler(io);
startStatusSyncCron();
startCodeFilesCleanupCron();
// Staging runs on a copy of the live data: no scheduled backups or
// attendance alerts from it, so real people aren't messaged twice.
if (process.env.STAGING !== "true") {
  startBackupScheduler();
  startAttendanceMissingCron();
}

io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) {
    socket.userId = null;
    socket.userName = 'Anonymous';
    return next(); // allow unauthenticated (students via public link)
  }
  try {
    const decoded = jwt.verify(token, JWT_TOKEN_KEY);
    socket.userId = decoded.id;
    socket.userName = decoded.name || decoded.firstName || 'User';
    socket.userEmail = decoded.email;
    next();
  } catch {
    socket.userId = null;
    socket.userName = 'Anonymous';
    next(); // still allow, just not authenticated
  }
});

studentView.attachSocket(io);

io.on('connection', (socket) => {
  if (socket.userId) {
    console.log(`User connected: ${socket.userId}`);
    socket.join(`user-${socket.userId}`);
  }

  // ── Live Dashboard (assessment progress) — teacher rooms + student events ──
  registerLiveDashboardHandlers(io, socket);

  // ── Live Screen Monitoring — WebRTC signaling relay (proctor ↔ student) ────
  registerLiveScreenHandlers(io, socket);

  // ── Proctor ↔ Student messaging (individual + broadcast) ───────────────────
  registerMessagingHandlers(io, socket);

  // ── Live interactive compiler (compiler:start / :input / :stop) ───────────
  registerCompilerSocket(socket);

  // ── Live poll: the vote page and the trainer's poll window (poll-<code>) ──
  registerLivePollSocket(socket);

  // ── Live MCQ window: a student answered a question of this file ──────────
  registerFileAnswersSocket(socket);

  // ── Whiteboard: the trainer's drawing on a slide / page, live to the class ──
  registerWhiteboardSocket(socket);

  // ── Live MCQ room — teacher joins to receive real-time student events ──────
  socket.on('join-liveq', (liveQuestionId) => {
    if (!liveQuestionId) return;
    socket.join(`liveq-${liveQuestionId}`);
    console.log(`Socket ${socket.id} joined liveq-${liveQuestionId}`);
  });

  socket.on('leave-liveq', (liveQuestionId) => {
    if (!liveQuestionId) return;
    socket.leave(`liveq-${liveQuestionId}`);
    console.log(`Socket ${socket.id} left liveq-${liveQuestionId}`);
  });

  // ── Existing events ───────────────────────────────────────────────────────
  socket.on('join-user-room', () => {
    if (socket.userId) {
      socket.join(`user-${socket.userId}`);
      socket.emit('room-joined', { room: `user-${socket.userId}` });
    }
  });

  socket.on('user-added', (data) => {
    io.emit('user-added', {
      newUserId: data.userId,
      addedBy: { id: socket.userId, name: socket.userName, email: socket.userEmail },
      timestamp: new Date().toISOString(),
    });
  });

  socket.on('enrollment-created', (data) => {
    io.to('admin-room').emit('enrollment-created', {
      enrollmentId: data.enrollmentId,
      userId: data.userId,
      courseId: data.courseId,
      enrolledBy: { id: socket.userId, name: socket.userName, email: socket.userEmail },
      enrollmentDate: new Date().toISOString(),
    });
    io.to(`user-${data.userId}`).emit('new-notification', {
      _id: `enrollment-${data.enrollmentId}`,
      title: 'Course Enrollment',
      message: `You have been enrolled in a new course by ${socket.userName}`,
      type: 'success',
      relatedEntity: 'enrollment',
      isRead: false,
      createdAt: new Date().toISOString(),
    });
  });

  socket.on('disconnect', () => {
    console.log(`Socket disconnected: ${socket.id} (user: ${socket.userId || 'anonymous'})`);
  });
});

// ─── Routes ───────────────────────────────────────────────────────────────────
// Staff checking their work as a student: the routes run, nothing is stored.
app.use(studentView.studentViewRequests);

app.get("/", (req, res) => res.send("API Running"));

app.use("/", institutionRoutes);
app.use("/", reportSettingsRoutes);
app.use('/', backupRoutes);
app.use("/", userAuth);
app.use("/", storageRoutes);
app.use("/", dynamicContentRoutes);
app.use("/", clientManagementRoutes);
app.use("/", serviceMappingRoutes);
app.use("/", pedagogyStructureRoutes);
app.use("/", courseStructureRoutes);
app.use("/", moduleStructureRoutes);
app.use("/", moduleRoutes);
app.use("/", topicRoutes);
app.use("/", subTopicRoutes);
app.use("/", subModuleRoutes);
app.use("/", pedagogViewyRoutes);
app.use("/", CalendarScheduleRoutes);
app.use("/", levelRoutes);
app.use("/", printSettingRoutes);
app.use("/", compilerRoutes);
app.use("/", studentWorkspaceRoutes);
app.use("/", questionDraftRoutes);
app.use("/", roleRoutes);
app.use('/', NoteRoutes);
app.use('/', GroupParticipantsRoutes);
app.use('/', AnswerRoutes);
app.use('/', notificationRoutes);
app.use('/', exceriseandQuestionRoutes);
app.use('/', QuestionbankRoutes);
app.use('/', liveQuestionRoutes);
app.use('/', liveDashboardRoutes);
app.use('/', liveScreensRoutes);
app.use('/', retestRoutes);

app.use("/api/chat", chatHistoryRoutes);
app.use("/api/extract-doc", documentExtractionRoutes)
app.use('/', pptConversionRoutes);
app.use('/', slideExerciseRoutes);
app.use('/', strictModeRoutes);
app.use('/', livePollRoutes);
app.use('/', slideToolRoutes);
app.use("/api/video", videoTranscriptionRoutes);
app.use('/', progressRoutes);
app.use('/', activityLogRoutes);
app.use('/you-do', testYourSkillsRoutes);
app.use('/', feedbackRoutes);
app.use('/', peopleChatRoutes);
app.use("/", programCalendarRoutes);
app.use("/", sessionAllocationRoutes);
app.use("/", approvalRequestRoutes);
app.use("/", moduleAssessmentRoutes);
app.use("/", instituteHolidayCalendarRoutes);
app.use("/", degreeAndDepartmentRoutes);
app.use("/", attendanceRoutes);
app.use("/", glossaryRoutes);
// Read-only proxies over public coding-platform profile data (LeetCode,
// CodeChef, HackerRank, AtCoder) for the Coding Analytics dashboard.
app.use("/", require("./routes/codingAnalyticsRoutes"));
// AI code review a student can ask for when submitting a programming answer.
app.use("/", require("./routes/aiCodeReviewRoutes"));

// ─── Piston proxy (auth-gated; replaces the direct browser→Piston path) ──────
app.use("/api", require("./routes/executionRoutes"));
// Database exercises on real MySQL / PostgreSQL / MongoDB (lms-dbcompiler).
app.use("/api", require("./routes/dbCompilerRoutes"));
// Files a student's program creates while running (kept for the current day).
app.use("/api", require("./routes/codeFileRoutes"));

// ─── Live interactive compiler: GET /compiler/health ─────────────────────────
app.use(compilerRouter);

// ─── Super Admin module (independent, namespaced under /superadmin) ──────────
app.use(require("./routes/superadmin"));

// ─── External Assessment module (independent; two namespaces) ────────────────
//   /api/admin/external/*  — admin CRUD, userAuth required
//   /api/external/*        — participant access by invitation token, NO auth
// External participants are not LMS users: nothing under this mount reads or
// writes the `lms-users` collection.
app.use(require("./routes/external"));


// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5533;
server.listen(PORT, () => console.log(`Server started on port ${PORT}`));
