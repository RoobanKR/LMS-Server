const path = require('path')
const fs = require('fs-extra')
const axios = require('axios')
const { execFile, spawn } = require('child_process')
const { promisify } = require('util')
const os = require('os')
const crypto = require('crypto')
const { pathToFileURL } = require('url')
const PptCache = require('../../models/Courses/PptCacheModel')
const { storage, publicUrlFor, storagePathFromUrl, readStoredFile, diskPathFor, isManagedUrl, isLocalStorageUrl } = require('../../utils/storage')

// LibreOffice never gets the stored file itself but a copy prepared so that
// what it draws looks like PowerPoint / Word (utils/pptxForLibreOffice.js —
// generic, for every deck): SVG pictures point at their PNG copies (LibreOffice
// draws SVG very slowly; the KIOT Placement decks never finished), layout and
// master placeholders are not drawn as empty boxes, footers and slide numbers
// sit where PowerPoint puts them. A file that isn't a zip (an old .ppt) goes as
// it is. The slideshow LibreOffice writes is repaired afterwards so that every
// picture shows and no layout prompt text does (fixSlideshowSvg).
const { prepareFile, fixSlideshowSvg } = require('../../utils/pptxForLibreOffice')

// Slide images are made again when this changes (PptCache.renderVersion).
// 2 = made from the prepared copy above.
const SLIDES_VERSION = 2
// A deck whose old slide images are being made again is answered with the old
// ones if the new ones take longer than this (the next opening gets the new ones).
const SLIDES_STALE_WAIT_MS = 40000
// Old slide images are deleted this long after their replacement exists, so a
// viewer already showing them keeps working.
const OLD_SLIDES_GRACE_MS = 6 * 60 * 60 * 1000

const execFileAsync = promisify(execFile)

// Where LibreOffice lives differs per machine — a Windows dev box, a Mac, the
// Linux server — so it is not one hard-coded path (that path failed with
// ENOENT on any machine where LibreOffice sat elsewhere or was missing).
// LIBREOFFICE_PATH in .env wins; then the usual install locations; then plain
// `soffice` on the PATH. Resolved per conversion, not at startup, so
// installing LibreOffice takes effect without restarting the server.
const SOFFICE_CANDIDATES = [
  'C:/Program Files/LibreOffice/program/soffice.exe',
  'C:/Program Files (x86)/LibreOffice/program/soffice.exe',
  '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  '/usr/bin/soffice',
  '/usr/local/bin/soffice',
  '/usr/bin/libreoffice',
  '/opt/libreoffice/program/soffice',
  '/snap/bin/libreoffice',
]

function resolveSoffice() {
  if (process.env.LIBREOFFICE_PATH) return process.env.LIBREOFFICE_PATH
  return SOFFICE_CANDIDATES.find(p => fs.existsSync(p)) || 'soffice'
}

const LIBREOFFICE_MISSING =
  'LibreOffice is not installed on the server, so this presentation cannot be ' +
  'converted for viewing. Install LibreOffice (or set LIBREOFFICE_PATH) and retry.'

// In-flight conversions keyed by cacheKey — prevents duplicate LibreOffice runs
// and duplicate slide writes when the same deck is requested concurrently.
const inFlightConversions = new Map()

// Core pipeline: buffer → LibreOffice PDF → page images → VPS storage → PptCache.
// Returns { slideImages, totalSlides }. Reusable from the route handler and from
// background upload-time conversion (pedagogyView.js).
async function convertDocumentToSlides({ buffer, ext, cacheKey }) {
  if (cacheKey && inFlightConversions.has(cacheKey)) {
    console.log('⏳ Conversion already in flight — joining existing run')
    return inFlightConversions.get(cacheKey)
  }

  const promise = performConversion({ buffer, ext, cacheKey })

  if (cacheKey) {
    inFlightConversions.set(cacheKey, promise)
    promise.catch(() => {}).finally(() => inFlightConversions.delete(cacheKey))
  }

  return promise
}

async function performConversion({ buffer, ext, cacheKey }) {
  const tempDir = path.join(os.tmpdir(), `ppt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)

  try {
    await fs.ensureDir(tempDir)

    const inputPath = path.join(tempDir, `presentation.${ext}`)
    await prepareFile(buffer, ext, inputPath)

    // 2. Document → PDF via LibreOffice (works for pptx, docx, doc, ppt, odp, odt, etc.)
    console.log('📄 Converting to PDF via LibreOffice...')
    try {
      await execFileAsync(
        resolveSoffice(),
        ['--headless', '--convert-to', 'pdf', '--outdir', tempDir, inputPath],
        { timeout: 120000 }
      )
    } catch (err) {
      // ENOENT = the executable itself was not found. Say that in words the
      // viewer can show, rather than "spawn …/soffice.exe ENOENT".
      if (err && err.code === 'ENOENT') throw new Error(LIBREOFFICE_MISSING)
      throw err
    }

    // LibreOffice names the PDF after the input file stem (presentation.{ext} → presentation.pdf)
    const pdfPath = path.join(tempDir, 'presentation.pdf')
    if (!await fs.pathExists(pdfPath)) {
      throw new Error('LibreOffice PDF conversion failed')
    }

    // 3. PDF pages → PNG images via pdf-to-img
    console.log('🖼️  Rendering slides...')
    const { pdf } = await import('pdf-to-img')
    const pdfBuffer = await fs.readFile(pdfPath)

    // Fire-and-forget: the intermediate PDF carries the document's full text
    // layer — build the glossary word map from it, keyed by the same
    // cacheKey (the stored file URL) the slide cache uses.
    if (cacheKey) {
      const { extractLessonTextFromPdf } = require('../../utils/lessonTextExtract')
      extractLessonTextFromPdf(Buffer.from(pdfBuffer), cacheKey)
        .catch(err => console.warn('Lesson text extraction failed:', err.message))
    }
    const imagePaths = []
    let slideNum = 1

    for await (const pageBuffer of await pdf(pdfBuffer, { scale: 2 })) {
      const imgPath = path.join(tempDir, `slide_${slideNum}.png`)
      await fs.writeFile(imgPath, pageBuffer)
      imagePaths.push(imgPath)
      slideNum++
    }

    if (imagePaths.length === 0) throw new Error('No slides rendered')

    // 4. Save slides to local persistent storage
    console.log(`💾 Saving ${imagePaths.length} slides to VPS storage...`)
    const stamp = Date.now()
    const slidePaths = imagePaths.map((_, idx) => `ppt-slides/slide_${idx + 1}_${stamp}.png`)
    const uploads = await Promise.all(imagePaths.map(async (imgPath, idx) => {
      const { error } = await storage.from('smartlms').upload(slidePaths[idx], await fs.readFile(imgPath))
      if (error) throw error
      return publicUrlFor(slidePaths[idx])
    }))
    const slideImages = uploads
    console.log(`✅ ${slideImages.length} slides ready`)

    // Persist to DB cache so future requests skip conversion entirely. Slide
    // images this replaces (made before) are deleted after a grace period.
    if (cacheKey) {
      PptCache.findOneAndUpdate(
        { pptUrl: cacheKey },
        { pptUrl: cacheKey, slideImages, totalSlides: slideImages.length, renderVersion: SLIDES_VERSION },
        { upsert: true, new: false }
      )
        .then(old => {
          const replaced = (old && Array.isArray(old.slideImages) ? old.slideImages : []).filter(url => !slideImages.includes(url))
          if (replaced.length) setTimeout(() => removeSlideImages(replaced).catch(() => {}), OLD_SLIDES_GRACE_MS).unref()
        })
        .catch(err => console.warn('Cache save failed:', err.message))
    }

    return { slideImages, totalSlides: slideImages.length }

  } finally {
    await fs.remove(tempDir).catch(() => {})
  }
}

// ─── LibreOffice slideshow (Course Setup › PPT viewer = "LibreOffice") ──────
// LibreOffice's SVG export is one self-contained slideshow file: its built-in
// player runs the slide transitions and click animations in the browser. The
// listener below lets the LMS viewer's own Prev / Next buttons drive that
// player over postMessage (the SVG is served from the API origin, the viewer
// runs on the client origin) and reports the slide back, so slide numbers,
// slide MCQs and progress keep working. Next plays the next click animation,
// then moves to the next slide once the slide has none left — like a clicker.
// Bump SHOW_VERSION when this script or the prepared copy changes, so cached
// shows are made again. 2 = made from the prepared copy, with the pictures
// LibreOffice left out put back (pptxForLibreOffice).
const SHOW_VERSION = 2
const SHOW_CONTROLLER = `<script type="text/ecmascript"><![CDATA[
(function () {
  function state() {
    try {
      var total = theMetaDoc ? theMetaDoc.nNumberOfSlides : 0;
      var cur = typeof nCurSlide === 'number' ? nCurSlide : 0;
      var s = aSlideShow;
      var more = !!(s && s.aNextEffectEventArray && s.nCurrentEffect < s.aNextEffectEventArray.size());
      return { type: 'lms-ppt-state', slide: cur + 1, total: total,
        canNext: cur < total - 1 || more,
        canPrev: cur > 0 || !!(s && s.hasAnyEffectStarted && s.hasAnyEffectStarted()) };
    } catch (e) { return null; }
  }
  var last = '';
  function report() {
    var st = state();
    if (!st || !st.total) return;
    var key = JSON.stringify(st);
    if (key !== last) { last = key; parent.postMessage(st, '*'); }
  }
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'lms-ppt' || typeof aSlideShow === 'undefined' || !aSlideShow || processingEffect) return;
    var st = state();
    if (!st) return;
    if (d.cmd === 'next' && st.canNext) dispatchEffects(1);
    else if (d.cmd === 'prev' && st.canPrev) aSlideShow.rewindEffect();
    else if (d.cmd === 'goto') aSlideShow.displaySlide(Math.max(0, Math.min(st.total - 1, (d.slide | 0) - 1)), true);
    report();
  });
  setInterval(report, 250);
})();
]]></script>`

const SHOW_PROFILE_TEMPLATE = path.join(os.tmpdir(), 'lms-libreoffice-profile')

// LibreOffice gets this long per deck. Heavy decks (dozens of image-filled
// slides) can take far longer; those are given up and remembered below.
const SHOW_TIMEOUT_MS = 180000
// Requests answer well inside nginx's 60 s proxy timeout: a deck still
// converting gets { pending: true } and the viewer asks again, joining the run.
const SHOW_WAIT_MS = 20000

const VIEWER_HINT = 'Choose Microsoft Office Online viewer or Default for PPT in Course Setup › Resource Type.'
const SHOW_FAILURE_MESSAGES = {
  unreadable: `This PowerPoint file is damaged or incomplete, so it can't be opened. Re-upload a complete copy of the file.`,
  timeout: `This presentation is too large for the LibreOffice viewer — converting it took longer than ${SHOW_TIMEOUT_MS / 60000} minutes. ${VIEWER_HINT}`,
  failed: `LibreOffice couldn't convert this presentation. ${VIEWER_HINT}`,
}

// A failure that comes from the deck itself (damaged, too heavy, or one
// LibreOffice can't convert). These are remembered; the raw detail is logged.
const showError = (reason, detail) =>
  Object.assign(new Error(SHOW_FAILURE_MESSAGES[reason]), { showReason: reason, detail })

// One stored show per deck URL — the path is derived from it, so a cache
// check is a file-exists check and needs no DB field.
function showPathFor(pptUrl, version = SHOW_VERSION) {
  const hash = crypto.createHash('sha1').update(`${version}:${pptUrl}`).digest('hex')
  return `ppt-shows/show_${hash}.svg`
}

// Shows (and failure markers) of earlier SHOW_VERSIONs, removed once the
// current show exists or the deck is removed.
function olderShowPaths(pptUrl) {
  const paths = []
  for (let v = 1; v < SHOW_VERSION; v++) paths.push(showPathFor(pptUrl, v), showPathFor(pptUrl, v).replace(/\.svg$/, '.failed.json'))
  return paths
}

// A failed deck leaves this marker where its show would be, so reopening it
// answers with the failure instead of running LibreOffice again. A re-upload
// is a new URL, so it gets a fresh try.
const showFailurePathFor = (pptUrl) => showPathFor(pptUrl).replace(/\.svg$/, '.failed.json')

async function readShowFailure(pptUrl) {
  try { return await fs.readJson(diskPathFor(showFailurePathFor(pptUrl))) } catch { return null }
}

async function rememberShowFailure(pptUrl, err) {
  console.error(`❌ PPT slideshow failed (${err.showReason}), remembered for ${pptUrl}:`, err.detail)
  await storage.from('smartlms').upload(
    showFailurePathFor(pptUrl),
    JSON.stringify({ reason: err.showReason, failedAt: new Date().toISOString() })
  )
}

// Runs LibreOffice and, on timeout, kills its whole process tree: `soffice`
// is only a launcher, and killing just that (as execFile's timeout does)
// leaves the real LibreOffice running — and using CPU — after the run was
// given up. Resolves with LibreOffice's console output.
function runSoffice(args, timeoutMs = SHOW_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveSoffice(), args, {
      detached: process.platform !== 'win32', // own process group, killed as one
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let settled = false
    let timedOut = false
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']).on('error', () => {})
        else process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, timeoutMs)
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    child.on('error', err => settle(reject, err.code === 'ENOENT' ? new Error(LIBREOFFICE_MISSING) : err))
    child.on('close', () => timedOut
      ? settle(reject, showError('timeout', `LibreOffice stopped after ${timeoutMs / 1000} s`))
      : settle(resolve, output))
  })
}

// The deck's bytes: from local storage when the link points there (old
// Supabase / Cloudinary links whose file was moved in included), else downloaded.
async function loadDeck(pptUrl) {
  let buffer = await readStoredFile(pptUrl).catch(() => null)
  if (!buffer) {
    const legacyPath = storagePathFromUrl(pptUrl)
    try { if (legacyPath) buffer = await fs.readFile(diskPathFor(legacyPath)) } catch {}
  }
  if (buffer) return buffer
  try {
    const response = await axios.get(pptUrl, { responseType: 'arraybuffer', timeout: 30000 })
    return Buffer.from(response.data)
  } catch (err) {
    throw new Error(`The file could not be downloaded${err.response ? ` (HTTP ${err.response.status})` : ''}. Re-upload it and try again.`)
  }
}

// Deck bytes → LibreOffice SVG slideshow (with the Prev / Next controller) in storage.
async function convertDocumentToShow({ buffer, ext, objectPath }) {
  // .pptx / .ppsx / .odp are ZIPs ("PK\3\4"), .ppt is an OLE file. Anything
  // else (an error page from a dead link, say) would only reach LibreOffice
  // as "source file could not be loaded".
  const signature = buffer.subarray(0, 4).toString('hex')
  if (signature !== '504b0304' && signature !== 'd0cf11e0') {
    throw showError('unreadable', `${buffer.length} bytes that are not a PowerPoint file`)
  }

  const tempDir = path.join(os.tmpdir(), `pptshow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
  try {
    await fs.ensureDir(tempDir)
    const inputPath = path.join(tempDir, `presentation.${ext}`)
    await prepareFile(buffer, ext, inputPath)
    // A LibreOffice profile of its own per run: with the shared profile, a
    // LibreOffice that is already running (the upload-time slide-image
    // conversion, or one left behind by a timed-out run) takes the job over
    // and fails it with "source file could not be loaded". Building a profile
    // takes LibreOffice a long first start, so the first one is kept as a
    // template and copied in for every later run.
    const profileDir = path.join(tempDir, 'lo-profile')
    if (await fs.pathExists(SHOW_PROFILE_TEMPLATE)) await fs.copy(SHOW_PROFILE_TEMPLATE, profileDir).catch(() => {})
    const output = await runSoffice(
      [`-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--headless', '--norestore', '--convert-to', 'svg', '--outdir', tempDir, inputPath]
    )
    if (!await fs.pathExists(SHOW_PROFILE_TEMPLATE)) await fs.copy(profileDir, SHOW_PROFILE_TEMPLATE).catch(() => {})

    let svg = await fs.readFile(path.join(tempDir, 'presentation.svg'), 'utf8').catch(() => '')
    if (svg.lastIndexOf('</svg>') < 0) {
      throw showError(/source file could not be loaded/i.test(output) ? 'unreadable' : 'failed', output.trim() || 'LibreOffice made no slideshow file')
    }
    // LibreOffice points a picture's later uses at an id it never wrote, so
    // they would not show (a logo on every layout after the first one), and
    // draws layout prompt text ("Subtitle, 20pt") on slides.
    try {
      const fix = fixSlideshowSvg(svg)
      svg = fix.svg
      if (fix.fixed || fix.left || fix.hidden) console.log(`Slideshow ${objectPath}: ${fix.fixed} missing pictures put back${fix.left ? `, ${fix.left} left as they were` : ''}, ${fix.hidden} layout prompts hidden`)
    } catch (err) {
      console.warn(`Slideshow ${objectPath}: pictures left as LibreOffice wrote them — ${err.message}`)
    }
    const end = svg.lastIndexOf('</svg>')
    const { error } = await storage.from('smartlms').upload(objectPath, svg.slice(0, end) + SHOW_CONTROLLER + svg.slice(end))
    if (error) throw error
    return { showUrl: publicUrlFor(objectPath) }
  } finally {
    await fs.remove(tempDir).catch(() => {})
  }
}

// One LibreOffice run per deck at a time; a request for a deck that is already
// converting joins that run. A failure that comes from the deck is remembered
// before the run counts as finished.
function startShowConversion(pptUrl) {
  const objectPath = showPathFor(pptUrl)
  const flightKey = `show:${objectPath}`
  if (inFlightConversions.has(flightKey)) return inFlightConversions.get(flightKey)

  const promise = (async () => {
    const buffer = await loadDeck(pptUrl)
    const m = pptUrl.split('?')[0].match(/\.([a-zA-Z0-9]+)$/)
    try {
      const result = await convertDocumentToShow({ buffer, ext: m ? m[1].toLowerCase() : 'pptx', objectPath })
      storage.from('smartlms').remove(olderShowPaths(pptUrl)).catch(() => {})
      return result
    } catch (err) {
      if (err.showReason) await rememberShowFailure(pptUrl, err).catch(() => {})
      throw err
    }
  })()

  inFlightConversions.set(flightKey, promise)
  promise.catch(() => {}).finally(() => inFlightConversions.delete(flightKey))
  return promise
}

// POST /api/ppt/convert-show { pptUrl }
//   200 { success: true, showUrl }   the slideshow is ready
//   202 { pending: true }            still converting — ask again
//   422 { failed: true, error }      this deck can't be shown (remembered)
async function convertPptToShow(req, res) {
  const pptUrl = req.body?.pptUrl
  if (!pptUrl) return res.status(400).json({ success: false, error: 'pptUrl is required' })

  try {
    const objectPath = showPathFor(pptUrl)
    if (await fs.pathExists(diskPathFor(objectPath))) {
      return res.json({ success: true, showUrl: publicUrlFor(objectPath), fromCache: true })
    }
    const failure = await readShowFailure(pptUrl)
    if (failure) {
      return res.status(422).json({ success: false, failed: true, error: SHOW_FAILURE_MESSAGES[failure.reason] || SHOW_FAILURE_MESSAGES.failed })
    }

    let timer
    const result = await Promise.race([
      startShowConversion(pptUrl),
      new Promise(resolve => { timer = setTimeout(resolve, SHOW_WAIT_MS) }),
    ]).finally(() => clearTimeout(timer))
    if (!result) return res.status(202).json({ success: false, pending: true })
    res.json({ success: true, showUrl: result.showUrl })
  } catch (err) {
    if (!err.showReason) console.error('❌ PPT slideshow conversion error:', err.message)
    res.status(err.showReason ? 422 : 500).json({ success: false, failed: !!err.showReason, error: err.message })
  }
}

// ─── Word documents as one PDF (as Kalvi: server/src/modules/lms/preview.ts) ──
// A Word file (doc / docx / odt / rtf) is made into a PDF once, by LibreOffice,
// and kept in storage; the viewer draws its pages with pdf.js (word-viewer.tsx).
// No page images are made, so the first opening waits only for LibreOffice — a
// few seconds — and the pages stay sharp at any zoom. Uploading a file starts
// this straight away (pedagogyView.js); a file put in storage another way is
// done when it is first opened. Bump DOC_PDF_VERSION to have every PDF made again.
const DOC_PDF_VERSION = 1
const DOC_EXTS = ['doc', 'docx', 'odt', 'rtf']
const DOC_MIMES = [
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.oasis.opendocument.text',
  'application/rtf',
  'text/rtf',
]
const DOC_PDF_TIMEOUT_MS = 180000
const DOC_PDF_WAIT_MS = 20000
const DOC_PROFILE_TEMPLATE = path.join(os.tmpdir(), 'lms-libreoffice-pdf-profile')
const DOC_FAILURE_MESSAGES = {
  unreadable: 'This file could not be opened as a Word document. Re-upload it, or download it instead.',
  timeout: 'This document took too long to prepare for viewing. Download it instead, or re-upload a smaller copy.',
  failed: 'This document could not be prepared for viewing. Download it instead, or re-upload it.',
}

/** True for a Word document, by MIME type or by the name's extension (".ocx" is a stored ".docx"). */
function isDocFile(mime, nameOrExt) {
  const ext = String(nameOrExt || '').split('?')[0].split('.').pop().toLowerCase()
  return DOC_MIMES.includes(String(mime || '').toLowerCase()) || DOC_EXTS.includes(ext) || ext === 'ocx'
}

function docPdfPathFor(url) {
  const hash = crypto.createHash('sha1').update(`${DOC_PDF_VERSION}:${url}`).digest('hex')
  return `doc-pdfs/doc_${hash}.pdf`
}
const docPdfFailurePathFor = (url) => docPdfPathFor(url).replace(/\.pdf$/, '.failed.json')

async function readDocFailure(url) {
  try { return await fs.readJson(diskPathFor(docPdfFailurePathFor(url))) } catch { return null }
}

async function rememberDocFailure(url, err) {
  console.error(`❌ Document PDF failed (${err.showReason}), remembered for ${url}:`, err.detail)
  await storage.from('smartlms').upload(
    docPdfFailurePathFor(url),
    JSON.stringify({ reason: err.showReason, failedAt: new Date().toISOString() })
  )
}

// At most two LibreOffice PDF runs at once — a bulk upload queues up instead of
// starting a LibreOffice per file. Time spent waiting here is not counted
// against the run's own time limit.
const DOC_PDF_SLOTS = 2
let docPdfRunning = 0
const docPdfWaiting = []
function inDocPdfSlot(job) {
  return new Promise((resolve, reject) => {
    const run = () => {
      docPdfRunning++
      Promise.resolve().then(job).then(resolve, reject).finally(() => {
        docPdfRunning--
        const next = docPdfWaiting.shift()
        if (next) next()
      })
    }
    if (docPdfRunning < DOC_PDF_SLOTS) run()
    else docPdfWaiting.push(run)
  })
}

// Word bytes → a PDF in storage (and the glossary word map from its text).
async function convertDocumentToPdf({ buffer, ext, objectPath, url }) {
  // .docx / .odt are ZIPs ("PK\3\4"), .doc is an OLE file, .rtf starts "{\rtf".
  // Anything else (an error page from a dead link, say) would only reach
  // LibreOffice as "source file could not be loaded".
  const signature = buffer.subarray(0, 4).toString('hex')
  const isRtf = buffer.subarray(0, 5).toString('latin1') === '{\\rtf'
  if (signature !== '504b0304' && signature !== 'd0cf11e0' && !isRtf) {
    throw showError('unreadable', `${buffer.length} bytes that are not a Word document`)
  }
  // LibreOffice goes by the name's extension first, so give it a true one.
  let inputExt = String(ext || '').replace(/^\./, '').toLowerCase()
  if (!DOC_EXTS.includes(inputExt)) inputExt = isRtf ? 'rtf' : signature === 'd0cf11e0' ? 'doc' : 'docx'

  const tempDir = path.join(os.tmpdir(), `docpdf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
  try {
    await fs.ensureDir(tempDir)
    const inputPath = path.join(tempDir, `document.${inputExt}`)
    await prepareFile(buffer, inputExt, inputPath)
    // A profile of its own per run (copied from a kept template, as the
    // slideshow does), so two runs — or a LibreOffice left running — never
    // take each other's job.
    const profileDir = path.join(tempDir, 'lo-profile')
    if (await fs.pathExists(DOC_PROFILE_TEMPLATE)) await fs.copy(DOC_PROFILE_TEMPLATE, profileDir).catch(() => {})
    const output = await runSoffice(
      [`-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', tempDir, inputPath],
      DOC_PDF_TIMEOUT_MS
    )
    if (!await fs.pathExists(DOC_PROFILE_TEMPLATE)) await fs.copy(profileDir, DOC_PROFILE_TEMPLATE).catch(() => {})

    const pdf = await fs.readFile(path.join(tempDir, 'document.pdf')).catch(() => null)
    if (!pdf || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw showError(/source file could not be loaded/i.test(output) ? 'unreadable' : 'failed', output.trim() || 'LibreOffice made no PDF')
    }
    const { error } = await storage.from('smartlms').upload(objectPath, pdf, { contentType: 'application/pdf' })
    if (error) throw error

    // The glossary word map comes from the text, keyed by the file's own URL,
    // as the slide-image pipeline keys it.
    const { extractLessonTextFromPdf } = require('../../utils/lessonTextExtract')
    extractLessonTextFromPdf(pdf, url).catch(err => console.warn('Lesson text extraction failed:', err.message))

    return { pdfUrl: publicUrlFor(objectPath) }
  } finally {
    await fs.remove(tempDir).catch(() => {})
  }
}

// One run per file at a time; a request for a file already converting joins
// that run. `known` = the bytes and extension when the caller has them (upload).
function startDocPdfConversion(url, known = null) {
  const objectPath = docPdfPathFor(url)
  const flightKey = `docpdf:${objectPath}`
  if (inFlightConversions.has(flightKey)) return inFlightConversions.get(flightKey)

  const promise = inDocPdfSlot(async () => {
    if (await fs.pathExists(diskPathFor(objectPath))) return { pdfUrl: publicUrlFor(objectPath) }
    const buffer = known && known.buffer ? known.buffer : await loadDeck(url)
    const ext = (known && known.ext) || String(url).split('?')[0].split('.').pop()
    try {
      return await convertDocumentToPdf({ buffer, ext, objectPath, url })
    } catch (err) {
      if (err.showReason) await rememberDocFailure(url, err).catch(() => {})
      throw err
    }
  })

  inFlightConversions.set(flightKey, promise)
  promise.catch(() => {}).finally(() => inFlightConversions.delete(flightKey))
  return promise
}

// POST /api/doc/pdf { url }   — url: a Word file stored in this LMS
//   200 { success: true, pdfUrl }   the PDF is ready (fromCache: made before)
//   202 { pending: true }           still being made — ask again
//   422 { failed: true, error }     this file can't be shown (remembered)
async function convertDocToPdf(req, res) {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : ''
  if (!url) return res.status(400).json({ success: false, error: 'url is required' })
  // Only our own stored files: the server never fetches a link it was handed.
  if (!isLocalStorageUrl(url) && !isManagedUrl(url)) {
    return res.status(400).json({ success: false, error: 'Only files stored in this LMS can be shown here.' })
  }

  try {
    const objectPath = docPdfPathFor(url)
    if (await fs.pathExists(diskPathFor(objectPath))) {
      return res.json({ success: true, pdfUrl: publicUrlFor(objectPath), fromCache: true })
    }
    const failure = await readDocFailure(url)
    if (failure) {
      return res.status(422).json({ success: false, failed: true, error: DOC_FAILURE_MESSAGES[failure.reason] || DOC_FAILURE_MESSAGES.failed })
    }

    let timer
    const result = await Promise.race([
      startDocPdfConversion(url),
      new Promise(resolve => { timer = setTimeout(resolve, DOC_PDF_WAIT_MS) }),
    ]).finally(() => clearTimeout(timer))
    if (!result) return res.status(202).json({ success: false, pending: true })
    res.json({ success: true, pdfUrl: result.pdfUrl })
  } catch (err) {
    if (!err.showReason) console.error('❌ Document PDF error:', err.message)
    res.status(err.showReason ? 422 : 500).json({
      success: false,
      failed: !!err.showReason,
      error: err.showReason ? (DOC_FAILURE_MESSAGES[err.showReason] || DOC_FAILURE_MESSAGES.failed) : err.message,
    })
  }
}

// Delete the cached conversion and its locally stored slide images. Used when a file is replaced/removed so orphaned slides don't
// pile up. Safe to fire-and-forget.
async function cleanupConvertedSlides(pptUrl) {
  if (!pptUrl) return
  storage.from('smartlms').remove([showPathFor(pptUrl), showFailurePathFor(pptUrl), ...olderShowPaths(pptUrl), docPdfPathFor(pptUrl), docPdfFailurePathFor(pptUrl)]).catch(() => {})
  const cached = await PptCache.findOneAndDelete({ pptUrl })
  if (cached) await removeSlideImages(cached.slideImages)
}

// Deletes slide images kept in this server's storage (other links are left alone).
async function removeSlideImages(slideImages) {
  if (!Array.isArray(slideImages)) return
  await Promise.all(
    slideImages.map(async imageUrl => {
      const objectPath = storagePathFromUrl(imageUrl)
      if (!objectPath || !String(imageUrl).includes('/uploads/storage/')) return
      const { error } = await storage.from('smartlms').remove([objectPath])
      if (error) console.warn('VPS slide cleanup failed:', error.message)
    })
  )
}

async function convertPptToImages(req, res) {
  // Accept either an uploaded file or a URL (URL used only if server can reach it)
  const hasUploadedFile = req.files && req.files.file
  const pptUrl = req.body?.pptUrl

  if (!hasUploadedFile && !pptUrl) {
    return res.status(400).json({ success: false, error: 'Either upload a file or provide pptUrl' })
  }

  // Check DB cache first — only possible when a URL is known. Slide images made
  // by an older pipeline (renderVersion) are made again; they are still the
  // answer if that fails or takes longer than SLIDES_STALE_WAIT_MS.
  const cacheKey = pptUrl || null
  let stale = null
  if (cacheKey) {
    const cached = await PptCache.findOne({ pptUrl: cacheKey })
    if (cached && cached.slideImages.length > 0) {
      if ((cached.renderVersion || 0) >= SLIDES_VERSION) {
        console.log('✅ Cache hit — returning stored slides')
        return res.json({ success: true, slideImages: cached.slideImages, totalSlides: cached.totalSlides, fromCache: true })
      }
      stale = cached
    }
  }
  const staleAnswer = () => res.json({ success: true, slideImages: stale.slideImages, totalSlides: stale.totalSlides, fromCache: true })

  try {
    // Detect the actual file extension so LibreOffice opens it correctly
    let ext = 'pptx'
    if (hasUploadedFile && req.files.file.name) {
      const m = req.files.file.name.match(/\.([a-zA-Z0-9]+)$/)
      if (m) ext = m[1].toLowerCase()
    } else if (pptUrl) {
      const m = pptUrl.split('?')[0].match(/\.([a-zA-Z0-9]+)$/)
      if (m) ext = m[1].toLowerCase()
    }

    let buffer
    if (hasUploadedFile) {
      // File sent directly from browser — no external download needed
      console.log(`📁 Using uploaded file (${ext})...`)
      buffer = req.files.file.data
    } else {
      // Fallback: our own stored file is read from disk; anything else is downloaded
      buffer = await readStoredFile(pptUrl).catch(() => null)
      if (!buffer) {
        console.log(`⬇️  Downloading file (${ext})...`)
        const response = await axios.get(pptUrl, { responseType: 'arraybuffer', timeout: 30000 })
        buffer = Buffer.from(response.data)
      }
    }

    const conversion = convertDocumentToSlides({ buffer, ext, cacheKey })
    let result
    if (stale) {
      let timer
      result = await Promise.race([
        conversion,
        new Promise(resolve => { timer = setTimeout(resolve, SLIDES_STALE_WAIT_MS) }),
      ]).finally(() => clearTimeout(timer))
      if (!result) {
        conversion.catch(err => console.error('❌ PPT conversion error:', err.message))
        return staleAnswer()
      }
    } else {
      result = await conversion
    }

    res.json({ success: true, slideImages: result.slideImages, totalSlides: result.totalSlides })

  } catch (err) {
    console.error('❌ PPT conversion error:', err.message)
    if (stale) return staleAnswer()
    res.status(500).json({ success: false, error: err.message })
  }
}

module.exports = { convertPptToImages, convertDocumentToSlides, cleanupConvertedSlides, convertPptToShow, convertDocToPdf, startDocPdfConversion, isDocFile }
