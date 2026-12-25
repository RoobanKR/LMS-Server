// The trainer's Live MCQ window (client file-report/LiveMcq.tsx) counts the
// answers to a file's MCQs as they come in. A saved answer only says "this file
// has a new answer"; what it was is read from GET /file-report, for staff only.
const roomOf = (fileId) => `file-answers-${fileId}`;
const isFile = (v) => typeof v === "string" && /^[a-f\d]{24}$/i.test(v);

exports.tellAnswered = (fileId) => {
  if (global.io) global.io.to(roomOf(String(fileId))).emit("file:answered", { fileId: String(fileId) });
};

exports.registerFileAnswersSocket = (socket) => {
  socket.on("file:answers", (fileId) => { if (socket.userId && isFile(fileId)) socket.join(roomOf(fileId)); });
  socket.on("file:answers:leave", (fileId) => { if (isFile(fileId)) socket.leave(roomOf(fileId)); });
};
