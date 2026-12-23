'use strict'
// Makes a LibreOffice slideshow open fast (used by pptConversionController).
//
// LibreOffice writes the whole deck into one SVG, every picture inside it as
// base64 PNG. A 118-slide deck came to 21 MB, 19 MB of it pictures, and the
// viewer stayed blank until the last byte was there: half a minute and more on
// an ordinary connection, and far longer for a class opening it together.
//
// Here the pictures are taken out into files of their own beside the show, and
// saved as WebP when that is smaller (a photo is about a tenth of its PNG).
// What is left of the SVG — the slides, their text and the player — is about
// 1.5 MB, 0.2 MB when sent compressed. The file's name goes into data-picture,
// not href, so that nothing is fetched by itself: the show's controller asks for
// the opening slide's pictures first and for the others after it shows.
//
// Generic: nothing here knows a particular deck. A picture that can't be read
// is kept exactly as LibreOffice wrote it.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

// Smaller ones stay in the SVG: a request of their own would cost more.
const MIN_BYTES = 6 * 1024
// A slide fills a 1920 px screen; nothing needs more than this, not even on a
// high-density one.
const MAX_SIDE = 2560
// Flat pictures (screenshots, diagrams, code) take few bytes per pixel as PNG.
// They are kept lossless, so small text in them stays sharp; photos are not.
const FLAT_BYTES_PER_PIXEL = 0.45
const PHOTO_QUALITY = 86
// A flat picture that stays this big even lossless is made smaller after all,
// at a quality where text still reads clean.
const BIG_FLAT_BYTES = 80 * 1024
const FLAT_QUALITY = 92

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' }

const PNG_SIGNATURE = '89504e470d0a1a0a'
// The chunks that make the picture. The rest is extra information, and some
// tools add one (caBX, "made with AI") that the WebP encoder trips over.
const PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP'])
function plainPng(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== PNG_SIGNATURE) return bytes
  const parts = [bytes.subarray(0, 8)]
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    const end = at + 12 + length
    if (end > bytes.length) return bytes
    if (PNG_CHUNKS.has(type)) parts.push(bytes.subarray(at, end))
    if (type === 'IEND') break
    at = end
  }
  return Buffer.concat(parts)
}

// The canvas pdf-to-img already brings along. Without it the pictures are still
// taken out, only not made smaller.
let canvas = null
try { canvas = require('@napi-rs/canvas') } catch { /* see above */ }

// → { bytes, ext } of the smallest good copy, or the picture as it is.
async function shrink(bytes, mime) {
  const asItIs = { bytes, ext: EXT[mime] }
  if (!canvas || !['image/png', 'image/jpeg', 'image/jpg', 'image/bmp'].includes(mime)) return asItIs
  try {
    const picture = await canvas.loadImage(mime === 'image/png' ? plainPng(bytes) : bytes)
    const { width, height } = picture
    if (!width || !height) return asItIs
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
    const w = Math.max(1, Math.round(width * scale))
    const h = Math.max(1, Math.round(height * scale))
    const board = canvas.createCanvas(w, h)
    const pen = board.getContext('2d')
    if (scale === 1) {
      // Without a size the pixels are copied as they are; with one (even the
      // same) they are resampled, which blurs text and makes the file bigger.
      pen.drawImage(picture, 0, 0)
    } else {
      pen.imageSmoothingQuality = 'high'
      pen.drawImage(picture, 0, 0, w, h)
    }
    const flat = mime === 'image/png' && bytes.length < width * height * FLAT_BYTES_PER_PIXEL
    let webp = await board.encode('webp', flat ? 100 : PHOTO_QUALITY) // 100 = lossless
    if (flat && Math.min(webp.length, bytes.length) > BIG_FLAT_BYTES) {
      const lossy = await board.encode('webp', FLAT_QUALITY)
      if (lossy.length < Math.min(webp.length, bytes.length) * 0.6) webp = lossy
    }
    // Not worth a change of format for a few per cent
    return webp.length < bytes.length * 0.9 ? { bytes: webp, ext: 'webp' } : asItIs
  } catch {
    return asItIs
  }
}

/**
 * Writes the slideshow's pictures into `folder` and points the SVG at them.
 *   hrefBase  the folder's address as seen from the show ("show_ab12/")
 * → { svg, pictures, before, after }  (before / after: bytes of the pictures)
 * The files are named by their content, so a show that is made again keeps the
 * same addresses and browsers may keep them for good.
 */
async function takeOutPictures(svg, folder, hrefBase) {
  const found = /(<image\b[^<>]*?\s)(?:xlink:)?href="data:([a-z]+\/[a-z0-9.+-]+);base64,([^"]*)"/gi
  const named = new Map()
  const out = []
  let from = 0
  let before = 0
  let after = 0
  for (let m; (m = found.exec(svg));) {
    const mime = m[2].toLowerCase()
    if (!EXT[mime] || m[3].length < MIN_BYTES * 4 / 3) continue
    const bytes = Buffer.from(m[3].replace(/\s+/g, ''), 'base64')
    const key = crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 20)
    let name = named.get(key)
    if (!name) {
      const small = await shrink(bytes, mime)
      name = `${key}.${small.ext}`
      await fs.promises.mkdir(folder, { recursive: true })
      await fs.promises.writeFile(path.join(folder, name), small.bytes)
      named.set(key, name)
      before += bytes.length
      after += small.bytes.length
    }
    out.push(svg.slice(from, m.index), m[1], 'data-picture="', hrefBase, name, '"')
    from = m.index + m[0].length
  }
  out.push(svg.slice(from))
  return { svg: out.join(''), pictures: named.size, before, after }
}

/**
 * The same for a show on disk, in a process of its own: a deck's pictures take
 * seconds of work and a lot of memory, which must not hold up the API.
 * Rejects when it can't be done; the caller then keeps the show as it was.
 */
function takeOutPicturesOfFile(inPath, outPath, folder, hrefBase, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(
      process.execPath, [__filename, inPath, outPath, folder, hrefBase],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).trim().split('\n').slice(-3).join(' ')))
        try { resolve(JSON.parse(stdout)) } catch { reject(new Error('no result')) }
      }
    )
  })
}

module.exports = { takeOutPictures, takeOutPicturesOfFile }

if (require.main === module) {
  const [inPath, outPath, folder, hrefBase] = process.argv.slice(2)
  ;(async () => {
    const { svg, ...result } = await takeOutPictures(await fs.promises.readFile(inPath, 'utf8'), folder, hrefBase)
    await fs.promises.writeFile(outPath, svg)
    process.stdout.write(JSON.stringify(result))
  })().catch((err) => { console.error(err.stack || err.message); process.exit(1) })
}
