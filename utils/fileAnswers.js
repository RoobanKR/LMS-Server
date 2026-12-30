// The trainer's Live MCQ window (client file-report/LiveMcq.tsx) counts the
// answers to a file's MCQs as they come in. A saved answer only says "this file
// has a new answer"; what it was is read from GET /file-report, for staff only.
const roomOf = (fileId) => `file-answers-${fileId}`;
// …and the other way round: a student's viewer hears that the trainer added or
// changed an MCQ of the file it has open, and asks for the questions again.
const quizRoomOf = (fileId) => `file-mcqs-${fileId}`;
const isFile = (v) => typeof v === "string" && /^[a-f\d]{24}$/i.test(v);

exports.tellAnswered = (fileId) => {
  if (global.io) global.io.to(roomOf(String(fileId))).emit("file:answered", { fileId: String(fileId) });
};

exports.tellMcqsChanged = (fileId) => {
  if (global.io) global.io.to(quizRoomOf(String(fileId))).emit("file:mcqs", { fileId: String(fileId) });
};

exports.registerFileAnswersSocket = (socket) => {
  socket.on("file:answers", (fileId) => { if (socket.userId && isFile(fileId)) socket.join(roomOf(fileId)); });
  socket.on("file:answers:leave", (fileId) => { if (isFile(fileId)) socket.leave(roomOf(fileId)); });
  socket.on("file:mcqs", (fileId) => { if (socket.userId && isFile(fileId)) socket.join(quizRoomOf(fileId)); });
  socket.on("file:mcqs:leave", (fileId) => { if (isFile(fileId)) socket.leave(quizRoomOf(fileId)); });
};
