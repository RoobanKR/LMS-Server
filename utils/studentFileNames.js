// Names inside the "Download files" ZIP (controllers/courses/moduleStructure/
// studentFiles.js). They come from students and trainers, so each one is made
// a single safe path segment: no folders, no "..", nothing Windows refuses.

// Path separators, what Windows does not allow, control characters, and the
// marks that make "cod.exe" read as "exe.doc". Letters of every language stay.
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]+/g;
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** `value` cut to `max` characters, never through the middle of one. */
const cut = (value, max) => Array.from(value).slice(0, max).join("");

const splitExt = (name) => {
  const m = /^(.+)(\.[A-Za-z0-9]{1,10})$/.exec(name);
  return m ? [m[1], m[2]] : [name, ""];
};

/** One safe path segment, or `fallback` when nothing is left. */
function safeSegment(value, fallback, max = 100) {
  const clean = String(value ?? "")
    .normalize("NFC")
    .replace(DIRECTION_MARKS, "")
    .replace(UNSAFE, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "") // "..", hidden files
    .replace(/[. ]+$/, "");
  if (!clean) return fallback;
  const name = cut(clean, max).replace(/[. ]+$/, "");
  return RESERVED.test(name) ? `_${name}` : name;
}

/** The same for a file: a long name is cut before its extension. */
function safeFileName(value, fallback, max = 100) {
  const [stem, ext] = splitExt(safeSegment(value, fallback, 1000));
  return `${safeSegment(stem, "file", max - ext.length)}${ext}`;
}

/** Gives each name once per folder: "a.pdf", then "a (2).pdf". Upper and lower
 *  case count as the same name, as they do on Windows and macOS. */
function uniqueNames() {
  const used = new Set();
  return (name) => {
    const [stem, ext] = splitExt(name);
    let out = name;
    for (let n = 2; used.has(out.toLowerCase()); n++) out = `${stem} (${n})${ext}`;
    used.add(out.toLowerCase());
    return out;
  };
}

/** One ZIP name per student: the student's name, plus the register number for
 *  every student who shares that name. people: [{ name, regNo }] → [string] */
function studentZipNames(people) {
  const base = people.map((p) => safeSegment(p.name, "Student", 80));
  const count = new Map();
  for (const b of base) count.set(b.toLowerCase(), (count.get(b.toLowerCase()) || 0) + 1);
  const unique = uniqueNames();
  // The names nobody shares are taken first, so a suffixed one never pushes
  // them aside.
  const out = new Array(people.length);
  const shared = (i) => count.get(base[i].toLowerCase()) > 1;
  people.forEach((_, i) => { if (!shared(i)) out[i] = unique(`${base[i]}.zip`); });
  people.forEach((p, i) => {
    if (!shared(i)) return;
    const reg = safeSegment(p.regNo, "", 40);
    out[i] = unique(`${base[i]}${reg ? ` - ${reg}` : ""}.zip`);
  });
  return out;
}

module.exports = { safeSegment, safeFileName, uniqueNames, studentZipNames };
