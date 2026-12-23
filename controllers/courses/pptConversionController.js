const path = require('path')
const fs = require('fs-extra')
const axios = require('axios')
const { spawn } = require('child_process')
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
// The slideshow's pictures become files of their own, small ones, so that the
// first slide shows at once instead of after the whole deck (utils/showPictures.js).
const { takeOutPicturesOfFile } = require('../../utils/showPictures')
const { officeFileProblem } = require('../../utils/officeFileCheck')

// Slide images are made again when this changes (PptCache.renderVersion).
// 2 = made from the prepared copy above.
const SLIDES_VERSION = 2
// A deck whose old slide images are being made again is answered with the old
// ones if the new ones take longer than this (the next opening gets the new ones).
const SLIDES_STALE_WAIT_MS = 40000
// Old slide images are deleted this long after their replacement exists, so a
// viewer already showing them keeps working.
const OLD_SLIDES_GRACE_MS = 6 * 60 * 60 * 1000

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

// At most two decks in LibreOffice at once; the rest wait their turn. Uploading
// five decks used to start five LibreOffice runs together, and the deck a
// trainer had open waited for all of them. Who waits in front of a viewer
// (FIRST) goes before the work an upload starts in the background (LATER).
// Time spent waiting here is not counted against a run's own time limit.
const FIRST = 2
const SOON = 1
const LATER = 0
function waitingLine(slots) {
  const waiting = []
  let running = 0
  const next = () => {
    if (running >= slots || !waiting.length) return
    let at = 0
    for (let i = 1; i < waiting.length; i++) if (waiting[i].turn > waiting[at].turn) at = i
    // Background work never takes the last place: that is for who waits
    if (waiting[at].turn === LATER && running >= slots - 1) return
    const { job, resolve, reject } = waiting.splice(at, 1)[0]
    running++
    Promise.resolve().then(job).then(resolve, reject).finally(() => { running--; next() })
  }
  return {
    run: (key, turn, job) => new Promise((resolve, reject) => {
      waiting.push({ key, turn, job, resolve, reject })
      next()
    }),
    // Somebody opened a deck that is still waiting here: it goes first.
    hurry: (key) => { for (const w of waiting) if (w.key === key) w.turn = FIRST },
  }
}
const libreOffice = waitingLine(2)
// Making a slideshow's pictures small takes seconds, not minutes, so it doesn't
// stand in LibreOffice's line: a show made before opens quickly even while big
// decks are being converted.
const showPictures = waitingLine(2)

// A LibreOffice profile of its own per run: with the shared profile, a
// LibreOffice that is already running takes the job over and fails it with
// "source file could not be loaded" (two decks uploaded together, or one left
// behind by a timed-out run). Building a profile takes LibreOffice a long first
// start, so the first one is kept as a template and copied in for later runs.
async function runWithOwnProfile(tempDir, template, args, timeoutMs) {
  const profileDir = path.join(tempDir, 'lo-profile')
  if (await fs.pathExists(template)) await fs.copy(template, profileDir).catch(() => {})
  const output = await runSoffice(
    [`-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--headless', '--norestore', ...args],
    timeoutMs
  )
  if (!await fs.pathExists(template)) {
    // Put in place in one step: a half-copied template would spoil every later run
    const copy = `${template}-${crypto.randomBytes(4).toString('hex')}`
    await fs.copy(profileDir, copy).then(() => fs.move(copy, template)).catch(() => fs.remove(copy).catch(() => {}))
  }
  return output
}

// Core pipeline: buffer → LibreOffice PDF → page images → VPS storage → PptCache.
// Returns { slideImages, totalSlides }. Reusable from the route handler and from
// background upload-time conversion (pedagogyView.js).
// turn: FIRST when somebody waits for the slides, LATER for background work.
// Without a buffer the deck is read from storage when its turn comes, so decks
// waiting in line don't sit in memory.
async function convertDocumentToSlides({ buffer, ext, cacheKey, turn = LATER }) {
  if (cacheKey && inFlightConversions.has(cacheKey)) {
    console.log('⏳ Conversion already in flight — joining existing run')
    if (turn === FIRST) libreOffice.hurry(cacheKey)
    return inFlightConversions.get(cacheKey)
  }

  const promise = libreOffice.run(cacheKey, turn, async () => performConversion({ buffer: buffer || await loadDeck(cacheKey), ext, cacheKey }))

  if (cacheKey) {
    inFlightConversions.set(cacheKey, promise)
    promise.catch(() => {}).finally(() => inFlightConversions.delete(cacheKey))
  }

  return promise
}

async function performConversion({ buffer, ext, cacheKey }) {
  // Half a file opens nowhere: say so instead of "LibreOffice PDF conversion failed"
  if (officeFileProblem(buffer, ext)) throw new Error(SHOW_FAILURE_MESSAGES.damaged)

  const tempDir = path.join(os.tmpdir(), `ppt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)

  try {
    await fs.ensureDir(tempDir)

    const inputPath = path.join(tempDir, `presentation.${ext}`)
    await prepareFile(buffer, ext, inputPath)

    // 2. Document → PDF via LibreOffice (works for pptx, docx, doc, ppt, odp, odt, etc.)
    console.log('📄 Converting to PDF via LibreOffice...')
    await runWithOwnProfile(tempDir, SHOW_PROFILE_TEMPLATE, ['--convert-to', 'pdf', '--outdir', tempDir, inputPath], 120000)
      .catch(err => { throw err.showReason === 'timeout' ? new Error('This presentation took longer than 2 minutes to convert. Try again, or upload a smaller copy.') : err })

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
// A stored show gets the current script when it is next opened (renewController).
// Bump SHOW_VERSION when the prepared copy changes, so cached shows are made
// again. 2 = made from the prepared copy, with the pictures
// LibreOffice left out put back (pptxForLibreOffice). 3 = the pictures are
// files of their own (showPictures), fetched slide by slide.
const SHOW_VERSION = 3
const SHOW_CONTROLLER = `<script type="text/ecmascript"><![CDATA[
(function () {
  function state() {
    try {
      // A deck of one slide is a plain picture: LibreOffice leaves its player out.
      if (typeof init !== 'function') return { type: 'lms-ppt-state', slide: 1, total: 1, drawn: drawn, canNext: false, canPrev: false };
      var total = theMetaDoc ? theMetaDoc.nNumberOfSlides : 0;
      var cur = typeof nCurSlide === 'number' ? nCurSlide : 0;
      var s = aSlideShow;
      var more = !!(s && s.aNextEffectEventArray && s.nCurrentEffect < s.aNextEffectEventArray.size());
      return { type: 'lms-ppt-state', slide: cur + 1, total: total, drawn: drawn, more: more,
        canNext: cur < (limit ? Math.min(limit, total) : total) - 1 || more,
        canPrev: (cur > 0 && !(limit && stay)) || !!(s && s.hasAnyEffectStarted && s.hasAnyEffectStarted()) };
    } catch (e) { return null; }
  }
  var last = '';
  function report() {
    if (limit && (nCurSlide >= limit || (stay && nCurSlide !== limit - 1))) aSlideShow.displaySlide(limit - 1, true);
    var st = state();
    if (!st || !st.total) return;
    if (drawn) picturesFor(st.slide);
    var key = JSON.stringify(st);
    if (key !== last) { last = key; parent.postMessage(st, '*'); }
  }

  // Strict mode (Course Setup, Resource Type): a student's show goes no further
  // than the class, however they move: our buttons, a click, the keys, the wheel
  // and links on a slide all end in the player's displaySlide. With 'stay' it
  // is on the class's slide only, not on the ones before it either; the click
  // animations of that slide still play.
  var limit = 0, stay = false, guarded = false; // 0 = no limit
  function guard() {
    var go = aSlideShow.displaySlide, index = toggleSlideIndex;
    guarded = true;
    aSlideShow.displaySlide = function (n, skipTransition) {
      // Past either end the player goes on at the other one
      var total = theMetaDoc.nNumberOfSlides, to = n < 0 ? total - 1 : n >= total ? 0 : n;
      if (limit && to !== nCurSlide && (to >= limit || (stay && to !== limit - 1))) return parent.postMessage({ type: 'lms-ppt-blocked' }, '*');
      go.call(aSlideShow, n, skipTransition);
    };
    // "i" lays out every slide as a small picture, the coming ones too
    toggleSlideIndex = function () { if (!limit || currentMode === INDEX_MODE) index(); };
  }
  function hold(n, only) {
    if (!guarded) guard();
    limit = Math.max(0, n | 0);
    stay = !!only;
    if (limit && currentMode === INDEX_MODE) abandonIndexMode();
    report();
  }
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.type !== 'lms-ppt' || typeof aSlideShow === 'undefined' || !aSlideShow) return;
    if (d.cmd === 'limit') return hold(d.slide, d.stay);
    if (processingEffect) return;
    var st = state();
    if (!st) return;
    if (d.cmd === 'next' && st.canNext) dispatchEffects(1);
    else if (d.cmd === 'prev' && st.canPrev) aSlideShow.rewindEffect();
    else if (d.cmd === 'goto') aSlideShow.displaySlide(Math.max(0, Math.min(st.total - 1, (d.slide | 0) - 1)), true);
    report();
  });

  // The pictures are files beside this one, named in data-picture. A browser
  // paints an SVG page only when all it has asked for is there, so at first just
  // the opening slide's pictures are asked for. The others follow once that
  // slide shows (drawn): those of the slide on screen and the next one at once,
  // the rest a few at a time, the coming slides first.
  var XLINK = 'http://www.w3.org/1999/xlink';
  var drawn = false, loading = 0, current = 0;
  function waiting(node) { return Array.prototype.slice.call(node.querySelectorAll('image[data-picture]')); }
  function slideAt(n) { return typeof init === 'function' ? theMetaDoc.aMetaSlideSet[n - 1] : null; }
  // In the slide, in its master page, and in what these point at
  function picturesOf(slide) {
    var found = [], seen = {};
    function look(node) {
      if (!node) return;
      [node].concat(Array.prototype.slice.call(node.querySelectorAll('image, use'))).forEach(function (el) {
        if (el.hasAttribute('data-picture') && found.indexOf(el) < 0) found.push(el);
        var ref = el.localName === 'use' ? el.getAttributeNS(XLINK, 'href') : '';
        if (!ref || ref.charAt(0) !== '#' || seen[ref]) return;
        seen[ref] = true;
        look(document.getElementById(ref.slice(1)));
      });
    }
    look(slide.slideElement);
    look(slide.masterPage.element);
    return found;
  }
  function put(el, url) {
    el.removeAttribute('data-picture');
    el.setAttributeNS(XLINK, 'xlink:href', url);
  }
  function fetchPicture(el) {
    var url = el.getAttribute('data-picture');
    if (!url) return; // the same picture, asked for a moment ago
    var places = waiting(document).filter(function (p) { return p.getAttribute('data-picture') === url; });
    places.forEach(function (p) { p.removeAttribute('data-picture'); });
    var picture = new Image();
    loading++;
    picture.onload = picture.onerror = function () {
      loading--;
      places.forEach(function (p) { put(p, url); });
      fetchMore();
    };
    picture.src = url;
  }
  function fetchMore() {
    while (loading < 4) {
      var left = waiting(document), here = slideAt(current), next = null;
      for (var i = 0; here && !next && i < left.length; i++) {
        if (here.slideElement.compareDocumentPosition(left[i]) & 4) next = left[i]; // 4 = comes after it
      }
      if (!next) next = left[0];
      if (!next) return;
      fetchPicture(next);
    }
  }
  function picturesFor(n) {
    if (n === current) return;
    current = n;
    [slideAt(n), slideAt(n + 1)].forEach(function (slide) { if (slide) picturesOf(slide).forEach(fetchPicture); });
    fetchMore();
  }

  // LibreOffice's player starts on window.onload. All slides are here by now
  // (this is the file's last script), so it starts at once.
  if (typeof init === 'function' && window.onload === init) {
    window.onload = null;
    try { init(); } catch (e) { window.onload = init; }
  }
  var first;
  try {
    // With a transition on it, the first slide counts as current only after that
    first = picturesOf(slideAt((typeof nCurSlide === 'number' ? nCurSlide : theMetaDoc.nStartSlideNumber) + 1));
  } catch (e) { first = waiting(document); }
  first.forEach(function (el) { put(el, el.getAttribute('data-picture')); });
  window.addEventListener('load', function () {
    // The slide is painted in the next frame, so it shows by the one after that
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { drawn = true; report(); });
    });
  });
  setInterval(report, 250);
})();
]]></script>`
// Where the controller of an earlier version starts in a stored show.
const SHOW_CONTROLLER_START = SHOW_CONTROLLER.slice(0, SHOW_CONTROLLER.indexOf('function state()'))

const SHOW_PROFILE_TEMPLATE = path.join(os.tmpdir(), 'lms-libreoffice-profile')

// LibreOffice gets this long per deck. Heavy decks (dozens of image-filled
// slides) can take far longer; those are given up and remembered below.
const SHOW_TIMEOUT_MS = 180000
// Requests answer well inside nginx's 60 s proxy timeout: a deck still
// converting gets { pending: true } and the viewer asks again, joining the run.
const SHOW_WAIT_MS = 20000

const VIEWER_HINT = 'Choose Microsoft Office Online viewer or Default for PPT in Course Setup › Resource Type.'
const SHOW_FAILURE_MESSAGES = {
  // Surely broken (officeFileCheck): no viewer can open it
  damaged: 'This file is damaged or only part of it was uploaded, so it can\'t be opened. Upload a complete copy of the file.',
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

// The show's pictures lie in a folder named like it: show_<hash>.svg + show_<hash>/
const showPicturesFor = (objectPath) => objectPath.replace(/\.svg$/, '')

// Shows (and failure markers) of earlier SHOW_VERSIONs, removed once the
// current show exists or the deck is removed.
function olderShowPaths(pptUrl) {
  const paths = []
  for (let v = 1; v < SHOW_VERSION; v++) paths.push(showPathFor(pptUrl, v), showPathFor(pptUrl, v).replace(/\.svg$/, '.failed.json'))
  return paths
}

// A page that was open before the new show was made still points at the old one,
// so the old one goes only once the new one is this old.
const OLD_SHOW_GRACE_MS = 6 * 60 * 60 * 1000
async function dropOlderShows(pptUrl) {
  const { mtimeMs } = await fs.stat(diskPathFor(showPathFor(pptUrl)))
  if (Date.now() - mtimeMs > OLD_SHOW_GRACE_MS) await storage.from('smartlms').remove(olderShowPaths(pptUrl))
}

// Version 2 shows are the same drawing with the pictures still inside, so this
// deck's show from then becomes a new one without running LibreOffice again:
// seconds instead of minutes. null = LibreOffice must run. (Version 3 shows have
// their pictures outside; they can't be used this way.)
const SHOW_WITH_PICTURES_INSIDE = 2
async function readOlderDrawing(pptUrl) {
  const svg = await fs.readFile(diskPathFor(showPathFor(pptUrl, SHOW_WITH_PICTURES_INSIDE)), 'utf8').catch(() => '')
  const controller = svg.lastIndexOf(SHOW_CONTROLLER_START)
  const end = svg.lastIndexOf('</svg>')
  return controller > 0 && end > controller ? svg.slice(0, controller) + svg.slice(end) : null
}

// A stored show whose script is from before gets the current one in its place,
// when it is opened; the drawing and its pictures stay as they are. Only the
// file's end is read to see whether that is needed.
const renewedShows = new Set()
async function renewController(objectPath) {
  if (renewedShows.has(objectPath)) return
  const file = diskPathFor(objectPath)
  const { size } = await fs.stat(file)
  const tail = Buffer.alloc(Math.min(size, Buffer.byteLength(SHOW_CONTROLLER) + 64))
  const fd = await fs.open(file, 'r')
  try { await fs.read(fd, tail, 0, tail.length, size - tail.length) } finally { await fs.close(fd) }
  if (!tail.toString('utf8').includes(SHOW_CONTROLLER)) {
    const svg = await fs.readFile(file, 'utf8')
    const controller = svg.lastIndexOf(SHOW_CONTROLLER_START)
    const end = svg.lastIndexOf('</svg>')
    if (controller > 0 && end > controller) {
      const work = `${file}.${crypto.randomBytes(4).toString('hex')}.in`
      try {
        await fs.writeFile(work, svg.slice(0, controller) + SHOW_CONTROLLER + svg.slice(end))
        await fs.move(work, file, { overwrite: true })
      } finally { await fs.remove(work).catch(() => {}) }
    }
  }
  renewedShows.add(objectPath)
}

// A failed deck leaves this marker where its show would be, so reopening it
// answers with the failure instead of running LibreOffice again. A re-upload
// is a new URL, so it gets a fresh try.
const showFailurePathFor = (pptUrl) => showPathFor(pptUrl).replace(/\.svg$/, '.failed.json')

async function readShowFailure(pptUrl) {
  try { return await fs.readJson(diskPathFor(showFailurePathFor(pptUrl))) } catch { /* not failed in this version */ }
  // Too heavy for LibreOffice before is too heavy now. (A file it could not
  // read is looked at again: that is quick, and may now say "damaged".)
  const before = await fs.readJson(diskPathFor(showPathFor(pptUrl, SHOW_WITH_PICTURES_INSIDE).replace(/\.svg$/, '.failed.json'))).catch(() => null)
  return before && before.reason !== 'unreadable' ? before : null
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

// Deck bytes → the SVG slideshow as LibreOffice draws it, repaired.
async function drawShow({ buffer, ext, objectPath }) {
  if (officeFileProblem(buffer, ext)) throw showError('damaged', `${buffer.length} bytes, not a whole file`)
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
    const output = await runWithOwnProfile(tempDir, SHOW_PROFILE_TEMPLATE, ['--convert-to', 'svg', '--outdir', tempDir, inputPath])

    const svg = await fs.readFile(path.join(tempDir, 'presentation.svg'), 'utf8').catch(() => '')
    if (svg.lastIndexOf('</svg>') < 0) {
      throw showError(/source file could not be loaded/i.test(output) ? 'unreadable' : 'failed', output.trim() || 'LibreOffice made no slideshow file')
    }
    // LibreOffice points a picture's later uses at an id it never wrote, so
    // they would not show (a logo on every layout after the first one), and
    // draws layout prompt text ("Subtitle, 20pt") on slides.
    try {
      const fix = fixSlideshowSvg(svg)
      if (fix.fixed || fix.left || fix.hidden) console.log(`Slideshow ${objectPath}: ${fix.fixed} missing pictures put back${fix.left ? `, ${fix.left} left as they were` : ''}, ${fix.hidden} layout prompts hidden`)
      return fix.svg
    } catch (err) {
      console.warn(`Slideshow ${objectPath}: pictures left as LibreOffice wrote them — ${err.message}`)
      return svg
    }
  } finally {
    await fs.remove(tempDir).catch(() => {})
  }
}

// The drawn slideshow → storage: its pictures as small files beside it, the
// Prev / Next controller inside it. The show itself is put in place last and in
// one step, since its being there is what tells the viewer it is ready.
async function storeShow(drawn, objectPath) {
  const target = diskPathFor(objectPath)
  const picturesDir = diskPathFor(showPicturesFor(objectPath))
  const work = `${target}.${crypto.randomBytes(4).toString('hex')}`
  let svg = drawn
  try {
    await fs.ensureDir(path.dirname(target))
    await fs.writeFile(`${work}.in`, drawn)
    const took = await takeOutPicturesOfFile(`${work}.in`, `${work}.out`, picturesDir, `${path.basename(picturesDir)}/`)
    svg = await fs.readFile(`${work}.out`, 'utf8')
    console.log(`Slideshow ${objectPath}: ${took.pictures} pictures, ${(took.before / 1048576).toFixed(1)} MB → ${(took.after / 1048576).toFixed(1)} MB`)
  } catch (err) {
    // Slow to open, but whole: the pictures stay inside the SVG
    console.warn(`Slideshow ${objectPath}: pictures left inside — ${err.message}`)
    await fs.remove(picturesDir).catch(() => {})
  }
  try {
    const end = svg.lastIndexOf('</svg>')
    await fs.writeFile(`${work}.in`, svg.slice(0, end) + SHOW_CONTROLLER + svg.slice(end))
    await fs.move(`${work}.in`, target, { overwrite: true })
  } finally {
    await Promise.all([`${work}.in`, `${work}.out`].map(f => fs.remove(f).catch(() => {})))
  }
  return { showUrl: publicUrlFor(objectPath) }
}

// One LibreOffice run per deck at a time; a request for a deck that is already
// converting joins that run. A failure that comes from the deck is remembered
// before the run counts as finished.
function startShowConversion(pptUrl, turn = FIRST) {
  const objectPath = showPathFor(pptUrl)
  const flightKey = `show:${objectPath}`
  if (inFlightConversions.has(flightKey)) {
    if (turn === FIRST) {
      libreOffice.hurry(flightKey)
      showPictures.hurry(flightKey)
    }
    return inFlightConversions.get(flightKey)
  }

  const promise = (async () => {
    try {
      const drawn = await readOlderDrawing(pptUrl) || await libreOffice.run(flightKey, turn, async () => {
        const m = pptUrl.split('?')[0].match(/\.([a-zA-Z0-9]+)$/)
        return drawShow({ buffer: await loadDeck(pptUrl), ext: m ? m[1].toLowerCase() : 'pptx', objectPath })
      })
      return await showPictures.run(flightKey, turn, () => storeShow(drawn, objectPath))
    } catch (err) {
      if (err.showReason) await rememberShowFailure(pptUrl, err).catch(() => {})
      throw err
    }
  })()

  inFlightConversions.set(flightKey, promise)
  promise.catch(() => {}).finally(() => inFlightConversions.delete(flightKey))
  return promise
}

/**
 * An uploaded deck's first opening should not wait, so what its viewer shows is
 * made right after the upload: on a "LibreOffice" course the slideshow (Course
 * Setup › Resource Type › PPT › Viewer), then — for every course, as before —
 * the slide images and the glossary's word map. Runs in the background; the
 * upload never waits for it or fails because of it.
 */
async function prepareDeckForViewing({ url, ext, viewer }) {
  if (viewer === 'libreoffice') {
    await startShowConversion(url, SOON).catch(err => console.warn('Background slideshow failed:', err.message))
  }
  await convertDocumentToSlides({ ext, cacheKey: url }).catch(err => console.warn('Background slide conversion failed:', err.message))
}

// POST /api/ppt/convert-show { pptUrl }
//   200 { success: true, showUrl }   the slideshow is ready
//   202 { pending: true }            still converting — ask again
//   422 { failed: true, reason, error }   this deck can't be shown (remembered);
//       reason 'damaged' = no viewer can open this file
async function convertPptToShow(req, res) {
  const pptUrl = req.body?.pptUrl
  if (!pptUrl) return res.status(400).json({ success: false, error: 'pptUrl is required' })

  try {
    const objectPath = showPathFor(pptUrl)
    if (await fs.pathExists(diskPathFor(objectPath))) {
      dropOlderShows(pptUrl).catch(() => {})
      await renewController(objectPath).catch(err => console.warn(`Slideshow ${objectPath}: script not renewed — ${err.message}`))
      return res.json({ success: true, showUrl: publicUrlFor(objectPath), fromCache: true })
    }
    const failure = await readShowFailure(pptUrl)
    if (failure) {
      return res.status(422).json({ success: false, failed: true, reason: failure.reason, error: SHOW_FAILURE_MESSAGES[failure.reason] || SHOW_FAILURE_MESSAGES.failed })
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
    res.status(err.showReason ? 422 : 500).json({ success: false, failed: !!err.showReason, reason: err.showReason, error: err.message })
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
    const output = await runWithOwnProfile(tempDir, DOC_PROFILE_TEMPLATE, ['--convert-to', 'pdf', '--outdir', tempDir, inputPath], DOC_PDF_TIMEOUT_MS)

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
  fs.remove(diskPathFor(showPicturesFor(showPathFor(pptUrl)))).catch(() => {})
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

    const conversion = convertDocumentToSlides({ buffer, ext, cacheKey, turn: FIRST })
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

module.exports = { convertPptToImages, convertDocumentToSlides, cleanupConvertedSlides, convertPptToShow, convertDocToPdf, startDocPdfConversion, isDocFile, prepareDeckForViewing }
