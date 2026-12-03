const express = require('express')
const router = express.Router()
const { convertPptToImages, convertPptToShow, convertDocToPdf } = require('../../controllers/courses/pptConversionController')

// POST /api/ppt/convert
// Body: { pptUrl: "https://..." }
// Returns: { success: true, slideImages: [...], totalSlides: N }
router.post('/api/ppt/convert', convertPptToImages)

// POST /api/ppt/convert-show
// Body: { pptUrl: "https://..." }
// Returns: { success: true, showUrl } — LibreOffice SVG slideshow with animations
router.post('/api/ppt/convert-show', convertPptToShow)

// POST /api/doc/pdf
// Body: { url: "<a Word file stored in this LMS>" }
// Returns: { success: true, pdfUrl } — the document as one PDF, made once;
// 202 { pending: true } while it's being made (ask again)
router.post('/api/doc/pdf', convertDocToPdf)

module.exports = router
