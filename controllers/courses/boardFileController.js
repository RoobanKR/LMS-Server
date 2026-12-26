const path = require("path");
const crypto = require("crypto");
const { storage, sanitizePath } = require("../../utils/storage");
const { FILE_TYPES, MAX_FILE_BYTES } = require("../../utils/shareableFiles");
const { byTrainer, msg } = require("./boardNoteController");

// A photo or a file the trainer puts on the whiteboard ("Add photo", "Attach file"):
//
//   POST /board-files/:fileId?courseId=&kind=&as=photo|file   (multipart "file")
//     -> { data: { u, name } }
//
// Stored with all other uploads (utils/storage.js). `u` is its place there, under
// /uploads/storage/; the drawing holds only that (utils/whiteboard.js, FILE_PATH), so
// it goes to the class, into a note and back without the file itself.
const PHOTO_TYPES = new Set(["jpg", "jpeg", "png", "gif", "webp"]);
const MB = 1024 * 1024;

exports.addFile = byTrainer(async (req, res, { courseId }) => {
  const photo = req.query.as === "photo";
  const file = req.files?.file;
  if (!file || Array.isArray(file) || !file.size) return res.status(400).json(msg(photo ? "Choose a photo" : "Choose a file"));
  if (file.size > MAX_FILE_BYTES) return res.status(413).json(msg(`A ${photo ? "photo" : "file"} can have up to ${MAX_FILE_BYTES / MB} MB`));
  const ext = path.extname(file.name || "").slice(1).toLowerCase();
  if (!(photo ? PHOTO_TYPES : FILE_TYPES).has(ext)) {
    return res.status(415).json(msg(photo ? "A photo is a JPG, PNG, GIF or WebP" : `.${ext || "?"} files can't be attached here`));
  }
  const stem = sanitizePath(path.basename(file.name, path.extname(file.name))).replace(/^[.]+/, "").slice(0, 100) || "file";
  const u = `board-files/${courseId}/${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}-${stem}.${ext}`;
  const { error } = await storage.from("smartlms").upload(u, file.data);
  if (error) throw error;
  return res.status(201).json({ data: { u, name: String(file.name).slice(0, 200) } });
}, "Could not upload the file");
