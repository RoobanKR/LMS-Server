'use strict'
// Is an uploaded Office file whole?
//
// A browser download that stopped half way keeps the right name and type, so it
// uploads without a word and then opens nowhere: not in PowerPoint, not in
// LibreOffice, not in Office Online ("Sorry, we can't open this presentation").
// This finds it at the upload, and tells the viewer why a stored one won't open.
//
// Only what is certain is named. A .pptx / .docx / .xlsx is a ZIP file, and a
// ZIP's list of contents stands at its very end: without it the rest was cut
// off. Files this can't judge (an old .ppt, a picture, a video) pass.

const ZIP_START = '504b0304'
const ZIP_END = Buffer.from('504b0506', 'hex') // "end of central directory"
const OLE_START = 'd0cf11e0'                   // .ppt / .doc / .xls, password-protected files
// The end record is 22 bytes plus a comment of up to 65535.
const ZIP_TAIL_BYTES = 22 + 65535

const ZIP_KINDS = {
  pptx: 'PowerPoint', ppsx: 'PowerPoint', potx: 'PowerPoint', pptm: 'PowerPoint',
  docx: 'Word', dotx: 'Word', docm: 'Word', xlsx: 'Excel', xlsm: 'Excel',
  odp: 'presentation', odt: 'document', ods: 'spreadsheet', zip: 'ZIP',
}

/**
 * → null when the file is fine (or can't be judged), else a short reason:
 *   'empty'       no bytes at all
 *   'incomplete'  the end of the file is missing
 *   'not-office'  something else under an Office name (a saved web page, say)
 */
function officeFileProblem(bytes, nameOrExt) {
  const ext = String(nameOrExt || '').split('?')[0].split('.').pop().toLowerCase()
  const kind = ZIP_KINDS[ext]
  if (!kind || !bytes) return null
  if (!bytes.length) return 'empty'
  const start = bytes.subarray(0, 4).toString('hex')
  if (start === ZIP_START) {
    return bytes.subarray(Math.max(0, bytes.length - ZIP_TAIL_BYTES)).lastIndexOf(ZIP_END) < 0 ? 'incomplete' : null
  }
  // An old-format or password-protected file under a new name still opens somewhere.
  if (start === OLE_START || ext === 'zip') return null
  return 'not-office'
}

/** What to tell the person who uploads it. null = nothing wrong. */
function officeUploadProblem(bytes, fileName) {
  const problem = officeFileProblem(bytes, fileName)
  if (!problem) return null
  const kind = ZIP_KINDS[String(fileName).split('.').pop().toLowerCase()]
  const size = bytes.length >= 104858 ? `${(bytes.length / 1048576).toFixed(1)} MB` : `${Math.max(0, Math.round(bytes.length / 1024))} KB`
  if (problem === 'not-office') return `"${fileName}" is not a ${kind} file. Open it on your computer and save it again, then upload that copy.`
  if (problem === 'empty') return `"${fileName}" is empty (0 KB). Download it again, then upload it.`
  return `"${fileName}" is not complete (${size}): the end of the file is missing, as when a download stops half way. Download it again, check that it opens on your computer, then upload that copy.`
}

module.exports = { officeFileProblem, officeUploadProblem }
