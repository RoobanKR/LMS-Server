// The files people hand to each other: in the chat (peopleChat.js) and on the
// whiteboard (courses/boardFileController.js).
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Files served back from the API origin: no html/svg/xml, which a browser
// would run there.
const FILE_TYPES = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "bmp",
  "pdf", "doc", "docx", "xls", "xlsx", "csv", "ppt", "pptx", "txt", "md", "rtf", "odt", "ods", "odp",
  "zip", "rar", "7z",
  "java", "py", "c", "cpp", "h", "hpp", "cs", "js", "jsx", "ts", "tsx", "json", "sql", "css", "ipynb", "go", "kt", "rb", "php",
  "mp3", "mp4", "webm",
]);

module.exports = { MAX_FILE_BYTES, FILE_TYPES };
