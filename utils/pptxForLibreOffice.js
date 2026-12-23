'use strict'
// A copy of an Office file prepared for LibreOffice, so what it draws (slide
// images, the LibreOffice slideshow, Word PDFs) looks like the original. The
// stored file is never changed, and every step is generic: nothing here knows
// about a particular deck or template. A step that fails is left out (the copy
// is then made again without it), so the result is never worse than before.
//
// Pictures (pptx, docx, xlsx)
//   PowerPoint and Word keep a PNG copy beside every SVG picture. LibreOffice
//   draws SVG very slowly, so it is pointed at the PNG copy. A picture saved as
//   SVG only (no PNG copy, e.g. from Canva) gets a PNG drawn from the SVG; if
//   that can't be done the SVG stays (slow, but the picture is shown).
//
// Slides (pptx, ppsx)
//   - Layout and master placeholders are never drawn on a slide by PowerPoint,
//     but LibreOffice draws their fill and outline on every slide that uses the
//     layout (an Agenda layout with 9 box placeholders showed 9 boxes on a
//     2-item slide). What a slide's own placeholder takes from them (position,
//     shape, fill, outline) is written onto the slide first, then they are made
//     invisible.
//   - Footer, date and slide-number placeholders become plain text boxes with
//     their position and text formatting written out, and slide-number fields
//     become the slide's number. LibreOffice builds these from the master slide
//     instead; a template whose footers exist only on its layouts got a big
//     page number in the wrong place and no footer text.
//
// Slideshow SVG (fixSlideshowSvg, run on LibreOffice's SVG after the export)
//   - LibreOffice writes the first use of a bitmap inline without an id and
//     every later use as a reference to that missing id, so those pictures
//     vanish (the logo on every layout after the first one, a slide-master
//     picture on all layouts but one). The first use gets its id back and each
//     reference a transform that draws it in its own place; the picture stays
//     stored once.
//   - Layout placeholders' prompt text ("Subtitle, 20pt") drawn on slides is
//     hidden, as PowerPoint and LibreOffice's own PDF do.

const path = require('path')
const AdmZip = require('adm-zip')
// Loaded only when a copy is made (in prepareFile's child process), so the API
// itself never depends on it.
const xmldom = () => require('@xmldom/xmldom')

const NS = {
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  rels: 'http://schemas.openxmlformats.org/package/2006/relationships',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
}
const REL = {
  image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  layout: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
  master: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
}
const SVG_PICTURE = '{96DAC541-7B7A-43D3-8B79-37D633B846F1}'
const PICTURE_EXTS = ['pptx', 'ppsx', 'docx', 'xlsx']
const SLIDE_EXTS = ['pptx', 'ppsx']
const FOOTER_TYPES = new Set(['dt', 'ftr', 'sldNum'])

// ── XML / package helpers ────────────────────────────────────────────────────

function parseXml(xml) {
  return new (xmldom().DOMParser)({
    errorHandler: { warning() {}, error() {}, fatalError(e) { throw new Error(`XML: ${e}`) } },
  }).parseFromString(xml, 'text/xml')
}

const isEl = (n, ns, names) => n && n.nodeType === 1 && (!ns || n.namespaceURI === ns) && (!names || names.includes(n.localName))
function children(parent, ns, names) {
  const out = []
  for (let n = parent && parent.firstChild; n; n = n.nextSibling) if (isEl(n, ns, names)) out.push(n)
  return out
}
const child = (parent, ns, name) => children(parent, ns, [name])[0] || null
const childOf = (parent, ns, names) => children(parent, ns, names)[0] || null
const descendants = (root, ns, name) => Array.from(root.getElementsByTagNameNS(ns, name))
function insertAfter(parent, node, ref) {
  if (ref && ref.nextSibling) parent.insertBefore(node, ref.nextSibling)
  else if (ref) parent.appendChild(node)
  else parent.insertBefore(node, parent.firstChild)
}
function el(doc, qname, attrs = {}, kids = []) {
  const e = doc.createElementNS(NS.a, qname)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  for (const k of kids) e.appendChild(k)
  return e
}

function relsPartOf(part) {
  return path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`)
}
function resolvePart(fromPart, target) {
  if (target.startsWith('/')) return target.slice(1)
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPart), target))
}

class Rels {
  constructor(pkg, part) {
    this.pkg = pkg
    this.part = part
    this.relsPart = relsPartOf(part)
    this.doc = pkg.dom(this.relsPart)
    if (!this.doc) {
      this.doc = parseXml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="${NS.rels}"/>`)
      pkg.docs.set(this.relsPart, this.doc)
    }
    this.byId = new Map()
    for (const r of children(this.doc.documentElement, NS.rels, ['Relationship'])) {
      const external = r.getAttribute('TargetMode') === 'External'
      const target = r.getAttribute('Target') || ''
      this.byId.set(r.getAttribute('Id'), { type: r.getAttribute('Type'), target: external ? target : resolvePart(part, target), external })
    }
  }
  get(id) { return (id && this.byId.get(id)) || null }
  firstOfType(type) {
    for (const r of this.byId.values()) if (r.type === type && !r.external) return r.target
    return null
  }
  add(type, target, external = false) {
    let n = this.byId.size + 1
    let id
    do { id = `rIdLo${n++}` } while (this.byId.has(id))
    const r = this.doc.createElementNS(NS.rels, 'Relationship')
    r.setAttribute('Id', id)
    r.setAttribute('Type', type)
    r.setAttribute('Target', external ? target : path.posix.relative(path.posix.dirname(this.part), target))
    if (external) r.setAttribute('TargetMode', 'External')
    this.doc.documentElement.appendChild(r)
    this.byId.set(id, { type, target, external })
    this.pkg.touch(this.relsPart)
    return id
  }
}

// The finished copy. Google Slides, LibreOffice and others write a part's size
// after it and mark the part so; AdmZip writes the sizes in front but leaves the
// mark, and LibreOffice then can't read the copy of a perfectly good deck.
function zipBytes(zip) {
  for (const entry of zip.getEntries()) entry.header.flags_desc = false
  return zip.toBuffer()
}

class OfficePackage {
  constructor(buffer) {
    this.zip = new AdmZip(buffer)
    this.names = new Set(this.zip.getEntries().map((e) => e.entryName))
    this.docs = new Map()
    this.relsCache = new Map()
    this.dirty = new Set()
    this.added = 0
  }
  bytes(name) {
    const e = this.zip.getEntry(name)
    return e ? e.getData() : null
  }
  text(name) {
    const b = this.bytes(name)
    return b ? b.toString('utf8') : null
  }
  dom(name) {
    if (!this.docs.has(name)) {
      const xml = this.text(name)
      this.docs.set(name, xml == null ? null : parseXml(xml))
    }
    return this.docs.get(name)
  }
  rels(part) {
    if (!this.relsCache.has(part)) this.relsCache.set(part, new Rels(this, part))
    return this.relsCache.get(part)
  }
  touch(name) { this.dirty.add(name) }
  addFile(name, buffer) {
    this.zip.addFile(name, buffer)
    this.names.add(name)
    this.added++
  }
  freeName(dir, base, ext) {
    let name = `${dir}/${base}${ext}`
    for (let i = 2; this.names.has(name); i++) name = `${dir}/${base}-${i}${ext}`
    return name
  }
  ensureContentType(ext, type) {
    const doc = this.dom('[Content_Types].xml')
    if (!doc) return
    const root = doc.documentElement
    if (children(root, NS.ct, ['Default']).some((d) => (d.getAttribute('Extension') || '').toLowerCase() === ext)) return
    const d = doc.createElementNS(NS.ct, 'Default')
    d.setAttribute('Extension', ext)
    d.setAttribute('ContentType', type)
    root.insertBefore(d, root.firstChild)
    this.touch('[Content_Types].xml')
  }
  changed() { return this.dirty.size > 0 || this.added > 0 }
  toBuffer() {
    const serializer = new (xmldom().XMLSerializer)()
    for (const name of this.dirty) {
      const buf = Buffer.from(serializer.serializeToString(this.docs.get(name)), 'utf8')
      if (this.zip.getEntry(name)) this.zip.updateFile(name, buf)
      else this.zip.addFile(name, buf)
    }
    return zipBytes(this.zip)
  }
}

// ── Pictures ─────────────────────────────────────────────────────────────────

const EMU_PER_PX = 9525 // at 96 dpi

// Pixel size for a PNG drawn from an SVG: 3× the picture's size on the page.
function svgPixelSize(blip) {
  for (let n = blip.parentNode; n && n.nodeType === 1; n = n.parentNode) {
    for (const c of children(n)) {
      let ext = null
      if (c.localName === 'spPr') ext = child(child(c, NS.a, 'xfrm'), NS.a, 'ext')
      else if (c.localName === 'extent' && c.getAttribute('cx')) ext = c // Word
      if (ext) {
        const emu = Math.max(Number(ext.getAttribute('cx')) || 0, Number(ext.getAttribute('cy')) || 0)
        if (emu > 0) return Math.min(3000, Math.max(96, Math.ceil((emu / EMU_PER_PX) * 3)))
      }
    }
  }
  return 1200
}

async function svgToPng(svg, longest) {
  const { loadImage, createCanvas } = require('canvas')
  const img = await loadImage(svg)
  const w0 = img.naturalWidth || img.width
  const h0 = img.naturalHeight || img.height
  if (!(w0 > 0 && h0 > 0)) return null
  const s = longest / Math.max(w0, h0)
  const w = Math.max(1, Math.round(w0 * s))
  const h = Math.max(1, Math.round(h0 * s))
  const canvas = createCanvas(w, h)
  canvas.getContext('2d').drawImage(img, 0, 0, w, h)
  return canvas.toBuffer('image/png')
}

async function fixSvgPictures(pkg) {
  const pngOfSvg = new Map()
  const parts = [...pkg.names].filter((n) => n.endsWith('.xml') && !n.includes('_rels/') && !n.endsWith('].xml'))
  for (const part of parts) {
    const raw = pkg.text(part)
    if (!raw || !raw.includes(SVG_PICTURE)) continue
    const doc = pkg.dom(part)
    let changed = false
    for (const ext of descendants(doc, NS.a, 'ext')) {
      if (ext.getAttribute('uri') !== SVG_PICTURE) continue
      const extLst = ext.parentNode
      const blip = extLst && extLst.parentNode
      if (!isEl(blip, NS.a, ['blip'])) continue
      if (!blip.getAttributeNS(NS.r, 'embed') && !blip.getAttributeNS(NS.r, 'link')) {
        // SVG only: give LibreOffice a PNG drawn from it, or leave the SVG.
        const svgBlip = children(ext)[0]
        const rel = svgBlip ? pkg.rels(part).get(svgBlip.getAttributeNS(NS.r, 'embed')) : null
        if (!rel || rel.external) continue
        const px = svgPixelSize(blip)
        const key = `${rel.target}|${px}`
        if (!pngOfSvg.has(key)) {
          let pngPart = null
          try {
            const png = await svgToPng(pkg.bytes(rel.target), px)
            if (png) {
              pngPart = pkg.freeName(path.posix.dirname(rel.target), `${path.posix.basename(rel.target, path.posix.extname(rel.target))}-png`, '.png')
              pkg.addFile(pngPart, png)
              pkg.ensureContentType('png', 'image/png')
            }
          } catch { pngPart = null }
          pngOfSvg.set(key, pngPart)
        }
        const pngPart = pngOfSvg.get(key)
        if (!pngPart) continue
        blip.setAttributeNS(NS.r, 'r:embed', pkg.rels(part).add(REL.image, pngPart))
      }
      extLst.removeChild(ext)
      if (!children(extLst).length) blip.removeChild(extLst)
      changed = true
    }
    if (changed) pkg.touch(part)
  }
}

// ── Slides ───────────────────────────────────────────────────────────────────

// Child groups of shape / text properties, in schema order. Within a group the
// most specific element wins as a whole.
const FILLS = ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill']
const SPPR = [['xfrm'], ['custGeom', 'prstGeom'], FILLS, ['ln'], ['effectLst', 'effectDag'], ['scene3d'], ['sp3d'], ['extLst']]
const G = { xfrm: 0, geom: 1, fill: 2, ln: 3 }
const BODYPR = [['prstTxWarp'], ['noAutofit', 'normAutofit', 'spAutoFit'], ['scene3d'], ['sp3d', 'flatTx'], ['extLst']]
const PPR = [['lnSpc'], ['spcBef'], ['spcAft'], ['buClrTx', 'buClr'], ['buSzTx', 'buSzPct', 'buSzPts'], ['buFontTx', 'buFont'], ['buNone', 'buAutoNum', 'buChar', 'buBlip'], ['tabLst'], ['defRPr'], ['extLst']]
const RPR = [['ln'], FILLS, ['effectLst', 'effectDag'], ['highlight'], ['uLnTx', 'uLn'], ['uFillTx', 'uFill'], ['latin'], ['ea'], ['cs'], ['sym'], ['hlinkClick'], ['hlinkMouseOver'], ['rtl'], ['extLst']]
const LEVELS = ['defPPr', 'lvl1pPr', 'lvl2pPr', 'lvl3pPr', 'lvl4pPr', 'lvl5pPr', 'lvl6pPr', 'lvl7pPr', 'lvl8pPr', 'lvl9pPr']

const groupEl = (spPr, g) => childOf(spPr, NS.a, SPPR[g])
function putGroup(spPr, g, node) {
  for (const old of children(spPr, NS.a, SPPR[g])) spPr.removeChild(old)
  const later = children(spPr).find((c) => SPPR.findIndex((grp) => grp.includes(c.localName)) > g)
  if (later) spPr.insertBefore(node, later)
  else spPr.appendChild(node)
}

const spTreeOf = (doc) => child(child(doc && doc.documentElement, NS.p, 'cSld'), NS.p, 'spTree')
function phOf(shape) {
  const nv = childOf(shape, NS.p, ['nvSpPr', 'nvPicPr'])
  const ph = child(child(nv, NS.p, 'nvPr'), NS.p, 'ph')
  if (!ph) return null
  return { el: ph, type: ph.getAttribute('type') || 'obj', idx: ph.hasAttribute('idx') ? ph.getAttribute('idx') : null }
}
const baseType = (t) => (t === 'title' || t === 'ctrTitle' ? 'title' : FOOTER_TYPES.has(t) || t === 'hdr' ? t : 'body')

function placeholdersOf(pkg, part, cache) {
  if (!cache.has(part)) {
    const tree = spTreeOf(pkg.dom(part))
    cache.set(part, children(tree, NS.p, ['sp', 'pic']).map((shape) => ({ shape, part, ph: phOf(shape) })).filter((x) => x.ph))
  }
  return cache.get(part)
}
// PowerPoint: a slide placeholder follows the layout one with the same idx,
// else the same type; a layout placeholder follows the master one of its kind.
function layoutMatch(list, ph) {
  if (ph.idx != null) {
    const m = list.find((l) => l.ph.idx === ph.idx)
    if (m) return m
  }
  return list.find((l) => l.ph.type === ph.type && l.ph.idx == null) || list.find((l) => l.ph.type === ph.type) || null
}
const masterMatch = (list, ph) => list.find((m) => m.ph.type === baseType(ph.type)) || null

// Copies r:embed / r:link / r:id references of a node taken from another part.
function carryRelations(pkg, fromPart, toPart, node) {
  const walk = (n) => {
    if (n.nodeType !== 1) return
    for (const at of Array.from(n.attributes)) {
      if (at.namespaceURI !== NS.r) continue
      const rel = pkg.rels(fromPart).get(at.value)
      if (rel) n.setAttributeNS(NS.r, at.name, pkg.rels(toPart).add(rel.type, rel.target, rel.external))
    }
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c)
  }
  walk(node)
}

// Writes onto the slide placeholder what it takes from its layout / master
// placeholders: position, geometry, fill, outline, effects, theme style.
function writeInherited(pkg, slidePart, shape, chain) {
  if (!chain.length) return false
  const doc = shape.ownerDocument
  let spPr = child(shape, NS.p, 'spPr')
  if (!spPr) {
    spPr = doc.createElementNS(NS.p, 'p:spPr')
    insertAfter(shape, spPr, child(shape, NS.p, 'blipFill') || childOf(shape, NS.p, ['nvSpPr', 'nvPicPr']))
  }
  let changed = false
  for (let g = 0; g < SPPR.length - 1; g++) {
    if (groupEl(spPr, g)) continue
    for (const src of chain) {
      const from = groupEl(child(src.shape, NS.p, 'spPr'), g)
      if (!from) continue
      const copy = doc.importNode(from, true)
      carryRelations(pkg, src.part, slidePart, copy)
      putGroup(spPr, g, copy)
      changed = true
      break
    }
  }
  if (!child(shape, NS.p, 'style')) {
    for (const src of chain) {
      const style = child(src.shape, NS.p, 'style')
      if (!style) continue
      insertAfter(shape, doc.importNode(style, true), spPr)
      changed = true
      break
    }
  }
  return changed
}

// Attributes: the most specific wins. Child groups: the most specific element
// wins as a whole, except those given in `nested`, which are merged the same way.
function mergeProps(doc, qname, list, groups, nested = {}) {
  const els = list.filter(Boolean)
  const out = el(doc, qname)
  for (const e of els.slice().reverse()) {
    for (const at of Array.from(e.attributes)) if (!at.name.startsWith('xmlns')) out.setAttribute(at.name, at.value)
  }
  for (const grp of groups) {
    const merge = nested[grp[0]]
    if (merge) {
      const parts = els.map((e) => childOf(e, NS.a, grp)).filter(Boolean)
      if (parts.length) out.appendChild(merge(doc, parts))
      continue
    }
    const from = els.map((e) => childOf(e, NS.a, grp)).find(Boolean)
    if (from) out.appendChild(doc.importNode(from, true))
  }
  return out
}
const mergeRunProps = (doc, list) => mergeProps(doc, `a:${list[0].localName}`, list, RPR)
function mergeListStyles(doc, lists) {
  const out = el(doc, 'a:lstStyle')
  for (const lvl of LEVELS) {
    const parts = lists.filter(Boolean).map((l) => child(l, NS.a, lvl)).filter(Boolean)
    if (parts.length) out.appendChild(mergeProps(doc, `a:${lvl}`, parts, PPR, { defRPr: mergeRunProps }))
  }
  return out
}

// A footer / date / slide-number placeholder becomes a plain text box drawn
// exactly where and how PowerPoint draws it.
function footerToTextBox(shape, chain, otherStyle) {
  const doc = shape.ownerDocument
  const spPr = child(shape, NS.p, 'spPr')
  if (spPr && !groupEl(spPr, G.geom)) putGroup(spPr, G.geom, el(doc, 'a:prstGeom', { prst: 'rect' }, [el(doc, 'a:avLst')]))
  const txBody = child(shape, NS.p, 'txBody')
  if (txBody) {
    const chainTx = chain.map((c) => child(c.shape, NS.p, 'txBody')).filter(Boolean)
    const ownBodyPr = child(txBody, NS.a, 'bodyPr')
    const bodyPr = mergeProps(doc, 'a:bodyPr', [ownBodyPr, ...chainTx.map((t) => child(t, NS.a, 'bodyPr'))], BODYPR)
    if (ownBodyPr) txBody.replaceChild(bodyPr, ownBodyPr)
    else txBody.insertBefore(bodyPr, txBody.firstChild)
    const ownList = child(txBody, NS.a, 'lstStyle')
    const lstStyle = mergeListStyles(doc, [ownList, ...chainTx.map((t) => child(t, NS.a, 'lstStyle')), otherStyle])
    if (ownList) txBody.replaceChild(lstStyle, ownList)
    else insertAfter(txBody, lstStyle, bodyPr)
  }
  const ph = phOf(shape)
  ph.el.parentNode.removeChild(ph.el)
}

// Slide-number fields become the slide's number, date fields their saved text.
function fieldsToText(doc, number) {
  let changed = false
  for (const fld of descendants(doc, NS.a, 'fld')) {
    const type = (fld.getAttribute('type') || '').toLowerCase()
    let text
    if (type === 'slidenum') text = String(number)
    else if (type.startsWith('datetime')) text = (child(fld, NS.a, 't') || { textContent: '' }).textContent
    else continue
    const run = el(doc, 'a:r')
    const rPr = child(fld, NS.a, 'rPr')
    if (rPr) run.appendChild(rPr.cloneNode(true))
    const t = el(doc, 'a:t')
    t.appendChild(doc.createTextNode(text))
    run.appendChild(t)
    fld.parentNode.replaceChild(run, fld)
    changed = true
  }
  return changed
}

// Layout / master placeholders: never drawn on a slide by PowerPoint.
function hidePlaceholders(doc, isLayout) {
  const tree = spTreeOf(doc)
  if (!tree) return false
  let changed = false
  for (const shape of children(tree, NS.p, ['sp', 'pic'])) {
    const ph = phOf(shape)
    if (!ph) continue
    if (FOOTER_TYPES.has(ph.type)) {
      tree.removeChild(shape) // slides carry their own text boxes now
      changed = true
      continue
    }
    // A layout placeholder's prompt text ("a) Option 1", "Subtitle, 20pt"):
    // LibreOffice draws some of it on the slides. Only the characters go; the
    // runs and their formatting stay.
    if (isLayout) {
      const texts = shape.getElementsByTagNameNS(NS.a, 't')
      for (let i = 0; i < texts.length; i++) {
        if (!texts[i].firstChild) continue
        while (texts[i].firstChild) texts[i].removeChild(texts[i].firstChild)
        changed = true
      }
    }
    if (child(shape, NS.p, 'style')) continue // theme-styled: left as it was
    const spPr = child(shape, NS.p, 'spPr')
    if (!spPr) continue
    putGroup(spPr, G.fill, el(doc, 'a:noFill'))
    putGroup(spPr, G.ln, el(doc, 'a:ln', {}, [el(doc, 'a:noFill')]))
    changed = true
  }
  return changed
}

function fixSlides(pkg) {
  const presPart = 'ppt/presentation.xml'
  const pres = pkg.dom(presPart)
  if (!pres) return
  const root = pres.documentElement
  const first = parseInt(root.getAttribute('firstSlideNum') || '1', 10) || 1
  const presRels = pkg.rels(presPart)
  const slideParts = children(child(root, NS.p, 'sldIdLst'), NS.p, ['sldId'])
    .map((s) => presRels.get(s.getAttributeNS(NS.r, 'id')))
    .filter((r) => r && !r.external && pkg.names.has(r.target))
    .map((r) => r.target)
  const phCache = new Map()
  // Read every slide's layout / master placeholders before any is hidden.
  slideParts.forEach((slidePart, i) => {
    const slide = pkg.dom(slidePart)
    const tree = spTreeOf(slide)
    if (!tree) return
    let changed = fieldsToText(slide, first + i)
    const layoutPart = pkg.rels(slidePart).firstOfType(REL.layout)
    const masterPart = layoutPart && pkg.rels(layoutPart).firstOfType(REL.master)
    const layoutPhs = layoutPart && pkg.names.has(layoutPart) ? placeholdersOf(pkg, layoutPart, phCache) : []
    const masterPhs = masterPart && pkg.names.has(masterPart) ? placeholdersOf(pkg, masterPart, phCache) : []
    const otherStyle = masterPart ? child(child(pkg.dom(masterPart) && pkg.dom(masterPart).documentElement, NS.p, 'txStyles'), NS.p, 'otherStyle') : null
    for (const shape of children(tree, NS.p, ['sp', 'pic'])) {
      const ph = phOf(shape)
      if (!ph) continue
      const fromLayout = layoutMatch(layoutPhs, ph)
      const fromMaster = masterMatch(masterPhs, fromLayout ? fromLayout.ph : ph)
      const chain = [fromLayout, fromMaster].filter(Boolean)
      if (writeInherited(pkg, slidePart, shape, chain)) changed = true
      if (FOOTER_TYPES.has(ph.type) && shape.localName === 'sp') {
        footerToTextBox(shape, chain, otherStyle)
        changed = true
      }
    }
    if (changed) pkg.touch(slidePart)
  })
  for (const part of pkg.names) {
    if (!/^ppt\/(slideLayouts\/slideLayout|slideMasters\/slideMaster)\d+\.xml$/.test(part)) continue
    if (hidePlaceholders(pkg.dom(part), part.startsWith('ppt/slideLayouts/'))) pkg.touch(part)
  }
}

// ── Slideshow SVG ────────────────────────────────────────────────────────────

// LibreOffice's SVG export writes the first use of a bitmap inline, as an
// <image> without an id, and every later use of the same bitmap as
// <use xlink:href="#bitmap(N)"> pointing at that missing id — so those later
// pictures vanish (a logo on every layout after the first, a picture on the
// slide master on all layouts but one, a picture used twice). Each <use> keeps
// LibreOffice's own translate (first picture's position minus this one's) and
// scale (this size / first size). The first picture is found as the earlier
// inline <image> whose rectangle, moved by that translate and scale, lands on
// the use's own shape (its clip path, else its bounding box); it gets the id
// and the use a transform that draws it there. One copy of the picture stays
// in the file, as LibreOffice meant. A use with no clear match is left alone.
const SVG_TAG = /<(\/?)(g|rect|image|use|clipPath|path|pattern)\b((?:[^>"]|"[^"]*")*)>/g
const svgAttr = (attrs, name) => {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))
  return m ? m[1] : null
}
const svgNum = (attrs, name) => Number(svgAttr(attrs, name))

function pathBox(d) {
  const nums = (d.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/gi) || []).map(Number)
  if (nums.length < 4 || nums.length % 2) return null
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (let i = 0; i < nums.length; i += 2) {
    x0 = Math.min(x0, nums[i]); x1 = Math.max(x1, nums[i])
    y0 = Math.min(y0, nums[i + 1]); y1 = Math.max(y1, nums[i + 1])
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function parseUseTransform(t) {
  const tr = /translate\(\s*(-?[\d.e+-]+)[\s,]+(-?[\d.e+-]+)\s*\)/.exec(t || '')
  const sc = /scale\(\s*(-?[\d.e+-]+)(?:[\s,]+(-?[\d.e+-]+))?\s*\)/.exec(t || '')
  const tx = tr ? Number(tr[1]) : 0
  const ty = tr ? Number(tr[2]) : 0
  const sx = sc ? Number(sc[1]) : 1
  const sy = sc ? Number(sc[2] !== undefined ? sc[2] : sc[1]) : 1
  return [tx, ty, sx, sy].every(Number.isFinite) && sx > 0 && sy > 0 ? { tx, ty, sx, sy } : null
}

// Layout / master placeholders: PowerPoint never draws one on a slide, but the
// SVG export draws the text of some on every slide of their layout (a subtitle
// placeholder's prompt "Subtitle, 20pt", even behind the slide's own subtitle).
// The PDF / slide images leave them out already. Footer fields stay.
const FIELD_SHAPES = new Set(['DateTimeShape', 'FooterShape', 'SlideNumberShape', 'HeaderShape'])

/**
 * @param {string} svg LibreOffice's SVG slideshow
 * @returns {{ svg: string, fixed: number, left: number, hidden: number }} fixed / left = <use>s repaired / still
 *   pointing nowhere; hidden = layout placeholders hidden
 */
function fixSlideshowSvg(svg) {
  const defined = new Set()
  for (const m of svg.matchAll(/\sid="bitmap\((\d+)\)"/g)) defined.add(m[1])
  const clips = new Map() // clip-path id -> box
  const images = [] // inline images: { at, x, y, w, h }
  const uses = new Map() // missing bitmap id -> [{ at, end, t, box }]
  const stack = [] // open <g>: { clip, box, page }
  const hide = [] // where ' visibility="hidden"' goes (layout placeholders)
  // A tiled picture fill is written as its first tile (<image>) followed right
  // away by a <use> per further tile: run = that image while the run lasts.
  let run = null
  let runId = null
  let clipId = null
  let inPattern = 0
  const pageKind = () => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].page) return stack[i].page
    return null
  }
  // The slideshow player is a script inside the file: tags in its code draw nothing.
  const scripts = [...svg.matchAll(/<script\b[^]*?<\/script>/g)].map((s) => [s.index, s.index + s[0].length])
  let script = 0
  SVG_TAG.lastIndex = 0
  for (let m; (m = SVG_TAG.exec(svg));) {
    while (script < scripts.length && scripts[script][1] <= m.index) script++
    if (script < scripts.length && scripts[script][0] <= m.index) {
      SVG_TAG.lastIndex = scripts[script][1]
      continue
    }
    const [whole, close, name, rest] = m
    const selfClosing = rest.endsWith('/')
    if (name !== 'use' && name !== 'image') run = null
    if (name === 'g') {
      if (close) stack.pop()
      else if (!selfClosing) {
        const cp = svgAttr(rest, 'clip-path')
        const ref = cp && /url\(#([^)]+)\)/.exec(cp)
        const cls = svgAttr(rest, 'class')
        const ph = cls && /^com\.sun\.star\.presentation\.(\w+)$/.exec(cls)
        if (ph && !FIELD_SHAPES.has(ph[1]) && pageKind() === 'Master_Slide' && svgAttr(rest, 'visibility') === null) hide.push(m.index + '<g'.length)
        stack.push({ clip: ref ? ref[1] : null, box: null, page: cls === 'Slide' || cls === 'Master_Slide' ? cls : null })
      }
    } else if (name === 'clipPath') {
      clipId = close ? null : svgAttr(rest, 'id')
    } else if (name === 'path') {
      if (clipId && !clips.has(clipId)) {
        const box = pathBox(svgAttr(rest, 'd') || '')
        if (box) clips.set(clipId, box)
      }
    } else if (name === 'pattern') {
      if (!selfClosing) inPattern += close ? -1 : 1
    } else if (name === 'rect') {
      if (!close && svgAttr(rest, 'class') === 'BoundingBox' && stack.length) {
        stack[stack.length - 1].box = { x: svgNum(rest, 'x'), y: svgNum(rest, 'y'), w: svgNum(rest, 'width'), h: svgNum(rest, 'height') }
      }
    } else if (name === 'image') {
      const a = rest.replace(/xlink:href="[^"]*"/, '') // the picture data can be megabytes
      run = null
      if (!close && !inPattern && !svgAttr(a, 'id') && !svgAttr(a, 'transform')) {
        const img = { at: m.index, page: pageKind(), x: svgNum(a, 'x'), y: svgNum(a, 'y'), w: svgNum(a, 'width'), h: svgNum(a, 'height') }
        if ([img.x, img.y, img.w, img.h].every(Number.isFinite)) {
          images.push(img)
          run = img
          runId = null
        }
      }
    } else if (name === 'use' && !close) {
      const href = /^#bitmap\((\d+)\)$/.exec(svgAttr(rest, 'xlink:href') || '')
      if (!href || defined.has(href[1])) {
        run = null
        continue
      }
      const tileOf = run && (runId === null || runId === href[1]) ? run : null
      if (tileOf) runId = href[1]
      else run = null
      // The use's own shape: the nearest clip path inside it, else its bounding box.
      let box = null
      for (let i = stack.length - 1; i >= 0 && !box; i--) box = (stack[i].clip && clips.get(stack[i].clip)) || stack[i].box
      if (!uses.has(href[1])) uses.set(href[1], [])
      uses.get(href[1]).push({ at: m.index, end: m.index + whole.length, selfClosing, page: pageKind(), t: parseUseTransform(svgAttr(rest, 'transform')), box, tileOf })
    }
  }

  // Pictures that fit each missing id: err = how far, at worst, the picture
  // moved by each use lands from that use's shape (<= 1 fits). Fits within
  // 0.25 of the best are a tie: two different pictures drawn on the same spot
  // (one logo on a master page and its variant on a slide, say).
  const wanted = []
  for (const [id, list] of uses) {
    const placed = list.filter((u) => u.t && u.box)
    const fits = []
    for (const img of placed.length ? images : []) {
      if (img.at > list[0].at) break
      let err = 0
      for (const { t, box } of placed) {
        const want = { x: box.x + t.tx, y: box.y + t.ty, w: box.w / t.sx, h: box.h / t.sy }
        const tol = Math.max(6, 0.004 * Math.max(want.w, want.h))
        err = Math.max(err, Math.max(Math.abs(img.x - want.x), Math.abs(img.y - want.y), Math.abs(img.w - want.w), Math.abs(img.h - want.h)) / tol)
      }
      if (err <= 1) fits.push({ img, err })
    }
    // A tiled fill: its tiles have no shape of their own, so the picture is the
    // one the first tiles follow, if every tile is drawn unscaled on its shape.
    const tile = list[0].tileOf
    const onShape = (t, box) => {
      const x = tile.x - t.tx
      const y = tile.y - t.ty
      return x < box.x + box.w + 6 && x + tile.w > box.x - 6 && y < box.y + box.h + 6 && y + tile.h > box.y - 6
    }
    if (!fits.length && tile && list.every((u) => !u.t || (Math.abs(u.t.sx - 1) < 1e-3 && Math.abs(u.t.sy - 1) < 1e-3 && (!u.box || onShape(u.t, u.box))))) {
      fits.push({ img: tile, err: 1 })
    }
    const bestErr = Math.min(...fits.map((f) => f.err))
    const tied = fits.filter((f) => f.err <= bestErr + 0.25)
    // In a tie: a picture on the same kind of page (slide / master) as the use, then the earlier one.
    const rank = (f) => (f.img.page === list[0].page ? 0 : 1)
    tied.sort((a, b) => rank(a) - rank(b) || a.img.at - b.img.at)
    wanted.push({ id, list, choices: [...tied, ...fits.filter((f) => !tied.includes(f)).sort((a, b) => a.err - b.err)], tied: tied.length })
  }

  // Clear matches first; a picture is the first use of one bitmap only.
  wanted.sort((a, b) => (a.tied === 1 ? 0 : 1) - (b.tied === 1 ? 0 : 1))
  const taken = new Set()
  const edits = [] // { at, end, text }
  const report = [] // per missing bitmap: { id, uses, fits, tied, fixed }
  let fixed = 0
  let left = 0
  for (const { id, list, choices, tied } of wanted) {
    const pick = choices.find((f) => !taken.has(f.img))
    report.push({ id, uses: list.length, fits: choices.length, tied, fixed: !!pick })
    if (!pick) {
      left += list.length
      continue
    }
    const { img } = pick
    taken.add(img)
    edits.push({ at: img.at + '<image'.length, end: img.at + '<image'.length, text: ` id="bitmap(${id})"` })
    for (const u of list) {
      if (!u.t) {
        left++
        continue
      }
      // Draw the picture (at img) where LibreOffice meant this use to be.
      const { tx, ty, sx, sy } = u.t
      const transform = `translate(${+(img.x * (1 - sx) - tx).toFixed(3)}, ${+(img.y * (1 - sy) - ty).toFixed(3)}) scale(${sx}, ${sy})`
      edits.push({ at: u.at, end: u.end, text: `<use transform="${transform}" xlink:href="#bitmap(${id})"${u.selfClosing ? '/' : ''}>` })
      fixed++
    }
  }
  for (const at of hide) edits.push({ at, end: at, text: ' visibility="hidden"' })
  const hidden = hide.length
  if (!edits.length) return { svg, fixed, left, hidden, report }
  edits.sort((a, b) => a.at - b.at)
  let out = ''
  let pos = 0
  for (const e of edits) {
    out += svg.slice(pos, e.at) + e.text
    pos = e.end
  }
  return { svg: out + svg.slice(pos), fixed, left, hidden, report }
}

// ── Entry point ──────────────────────────────────────────────────────────────

// The previous behaviour, kept as the last resort: SVG pictures → PNG copies.
const SVG_EXT = new RegExp(`<a:ext uri="\\{${SVG_PICTURE.slice(1, -1)}\\}">[\\s\\S]*?</a:ext>`, 'g')
function svgToPngCopiesOnly(buffer) {
  try {
    const zip = new AdmZip(buffer)
    let changed = false
    for (const entry of zip.getEntries()) {
      if (!entry.entryName.endsWith('.xml')) continue
      const xml = entry.getData().toString('utf8')
      if (!xml.includes(SVG_PICTURE)) continue
      zip.updateFile(entry.entryName, Buffer.from(xml.replace(SVG_EXT, ''), 'utf8'))
      changed = true
    }
    return changed ? zipBytes(zip) : buffer
  } catch {
    return buffer
  }
}

async function prepareOnce(buffer, steps) {
  const pkg = new OfficePackage(buffer)
  for (const [name, step] of steps) {
    try {
      await step(pkg)
    } catch (err) {
      throw Object.assign(err, { step: name })
    }
  }
  return pkg.changed() ? pkg.toBuffer() : buffer
}

/**
 * @param {Buffer} buffer the stored file
 * @param {string} ext its extension
 * @returns {Promise<Buffer>} the copy LibreOffice should convert
 */
async function prepareForLibreOffice(buffer, ext) {
  const kind = String(ext || '').toLowerCase()
  if (!PICTURE_EXTS.includes(kind)) return buffer
  try {
    new AdmZip(buffer) // eslint-disable-line no-new
  } catch {
    return buffer // not a zip: LibreOffice reports the damage itself
  }
  let steps = [['pictures', fixSvgPictures]]
  if (SLIDE_EXTS.includes(kind)) steps.push(['slides', fixSlides])
  // A step that fails is left out and the copy is made again without it.
  while (steps.length) {
    try {
      return await prepareOnce(buffer, steps)
    } catch (err) {
      console.warn(`LibreOffice copy: step "${err.step || '?'}" skipped — ${err.message}`)
      if (!err.step) break
      steps = steps.filter(([name]) => name !== err.step)
    }
  }
  return svgToPngCopiesOnly(buffer)
}

/**
 * Writes the copy LibreOffice should convert to outPath. A zipped Office file
 * is prepared in a child process, so a big deck (seconds of work) never blocks
 * the server and its memory is given back; if that fails, the previous quick
 * copy (SVG pictures → PNG copies) is written instead.
 * @param {Buffer} buffer the stored file
 * @param {string} ext its extension
 * @param {string} outPath where the copy goes
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>} true when the full copy was made
 */
async function prepareFile(buffer, ext, outPath, { timeoutMs = 120000 } = {}) {
  const fsp = require('fs').promises
  const kind = String(ext || '').toLowerCase()
  if (!PICTURE_EXTS.includes(kind) || buffer.subarray(0, 4).toString('hex') !== '504b0304') {
    await fsp.writeFile(outPath, buffer)
    return false
  }
  const inPath = `${outPath}.orig`
  await fsp.writeFile(inPath, buffer)
  const args = [__filename, inPath, outPath, kind]
  const err = await new Promise((resolve) => {
    require('child_process').execFile(process.execPath, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 22 }, (e, stdout, stderr) => {
      if (stderr && stderr.trim()) console.warn(stderr.trim())
      resolve(e)
    })
  })
  await fsp.rm(inPath, { force: true })
  if (!err) return true
  console.warn(`LibreOffice copy: quick copy used instead (${err.killed ? 'took too long' : err.message})`)
  await fsp.writeFile(outPath, svgToPngCopiesOnly(buffer))
  return false
}

module.exports = { prepareForLibreOffice, prepareFile, fixSlideshowSvg }

// Child process of prepareFile: node pptxForLibreOffice.js <in> <out> <ext>
if (require.main === module) {
  const fs = require('fs')
  const [inPath, outPath, ext] = process.argv.slice(2)
  prepareForLibreOffice(fs.readFileSync(inPath), ext)
    .then((out) => fs.writeFileSync(outPath, out))
    .catch((err) => {
      console.error(`LibreOffice copy failed: ${err && err.stack ? err.stack : err}`)
      process.exitCode = 1
    })
}
