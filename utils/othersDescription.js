// An Others question's description, as its editor sends it.
//
// The editor (OthersAddQuestionForm) sends the description as content blocks,
// `questionContent`: text blocks holding the editor's own HTML (tables, lists,
// bold, line breaks, spacing) and image blocks. It also sends a plain-text copy
// in `description` and `othersDescription: { text, html, images, attachments }`.
//
// The student exam page (OthersExam), the submission review page and the
// editor itself all read `questionContent` first. Before this, the server kept
// neither the blocks nor the HTML: a question's first save stored only the
// plain text in `othersDescription` (students saw nothing), and an edit stored
// the plain text in `description` (students saw the text without its table).
// These helpers keep the blocks as sent, type-checked, on both paths.

const ALIGNMENTS = new Set(["left", "center", "right"]);

/** The content blocks as sent, keeping only text and image blocks of the
 *  editor's shape. `null` when the request has no block list at all. */
function cleanContentBlocks(raw) {
  if (!Array.isArray(raw)) return null;
  const blocks = [];
  for (const block of raw) {
    if (!block || typeof block !== "object") continue;
    const id = typeof block.id === "string" && block.id ? { id: block.id } : {};
    if (block.type === "text") {
      blocks.push({ ...id, type: "text", value: typeof block.value === "string" ? block.value : "" });
    } else if (block.type === "image" && typeof block.url === "string" && block.url) {
      const size = Number(block.sizePercent);
      blocks.push({
        ...id,
        type: "image",
        url: block.url,
        alignment: ALIGNMENTS.has(block.alignment) ? block.alignment : "center",
        sizePercent: Number.isFinite(size) ? Math.min(100, Math.max(5, size)) : 60,
      });
    }
  }
  return blocks;
}

/** The editor's HTML: its text blocks, in order. */
const htmlOfBlocks = (blocks) =>
  blocks.filter((b) => b.type === "text").map((b) => b.value || "").join("");

/** Plain text of some HTML, for search and the readers that want text. */
const textOfHtml = (html) =>
  String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The description images the editor lists (image blocks and pasted <img>s). */
function cleanImages(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((img) => img && typeof img === "object" && typeof img.url === "string" && img.url)
    .map((img) => {
      const size = Number(img.sizePercent);
      return {
        url: img.url,
        alt: typeof img.alt === "string" ? img.alt : "",
        alignment: ALIGNMENTS.has(img.alignment) ? img.alignment : "center",
        sizePercent: Number.isFinite(size) ? Math.min(100, Math.max(5, size)) : 60,
      };
    });
}

/**
 * The description fields to store for an Others question, from what its
 * editor sent: `questionContent` (the blocks), `othersDescription.html` and
 * `.text` (from those blocks) and `.images`. `null` when the request sent no
 * blocks, so an older client's save is stored as before.
 */
function othersDescriptionFields(data) {
  const blocks = cleanContentBlocks(data && data.questionContent);
  if (!blocks) return null;
  const html = htmlOfBlocks(blocks);
  const sent = data.othersDescription && typeof data.othersDescription === "object" ? data.othersDescription : {};
  return {
    questionContent: blocks,
    html,
    text: textOfHtml(html),
    images: cleanImages(sent.images),
  };
}

module.exports = { cleanContentBlocks, htmlOfBlocks, textOfHtml, cleanImages, othersDescriptionFields };
