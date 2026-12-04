const mongoose = require('mongoose')

const pptCacheSchema = new mongoose.Schema({
  pptUrl: { type: String, required: true, unique: true, index: true },
  slideImages: [{ type: String }],
  totalSlides: { type: Number },
  // Which slide-image pipeline made them (SLIDES_VERSION in pptConversionController);
  // older ones (missing = 0) are made again when next opened.
  renderVersion: { type: Number },
  createdAt: { type: Date, default: Date.now },
})

module.exports = mongoose.model('PptCache', pptCacheSchema)
