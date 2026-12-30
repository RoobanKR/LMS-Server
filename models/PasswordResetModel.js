const mongoose = require("mongoose");

// Forgot password: one record per user while a reset is in progress
// (controllers/passwordReset.js). Only hashes of the code and of the reset
// token are kept. MongoDB removes the record itself at `purgeAt`.
const passwordResetSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },

  // The 6-digit code that was mailed.
  otpHash: { type: String },
  otpExpiresAt: { type: Date },
  attempts: { type: Number, default: 0 },

  // Given to the page once the code is right; needed to set the new password.
  resetHash: { type: String },
  resetExpiresAt: { type: Date },

  // Mail limits: a wait between codes, and a maximum per hour.
  lastSentAt: { type: Date },
  windowStart: { type: Date },
  sends: { type: Number, default: 0 },

  purgeAt: { type: Date, required: true },
});

passwordResetSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("LMS-Password-Reset", passwordResetSchema);
