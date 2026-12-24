// Forgot password (client: app/login/forgotPassword), three public steps:
//   1. send-otp    email                     → mails a 6-digit code
//   2. verify-otp  email + code              → a one-time reset token
//   3. reset       email + token + password  → the new password is saved
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const config = require("config");
const User = require("../models/UserModel");
const PasswordReset = require("../models/PasswordResetModel");
const { sendEmail, isValidEmail } = require("../utils/sendEmail");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const OTP_MINUTES = 10;
const RESET_MINUTES = 10;
const RESEND_SECONDS = 60;
const MAX_SENDS_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;

// Keyed, so a 6-digit code can't be worked out from the database alone.
const hash = (userId, value) =>
  crypto.createHmac("sha256", config.get("JWT_TOKEN_KEY")).update(`${userId}:${value}`).digest("hex");

const reply = (res, status, value, extra = {}) =>
  res.status(status).json({ message: [{ key: status < 400 ? "success" : "error", value }], ...extra });

const serverError = (res, where, error) => {
  console.error(`${where}:`, error);
  return reply(res, 500, "Something went wrong. Please try again.");
};

// Strings only: an object here would reach MongoDB as a query operator.
const text = (value) => (typeof value === "string" ? value.trim() : "");

const findUser = (email) =>
  isValidEmail(email)
    ? User.findOne({ email: email.toLowerCase() }).select("email firstName status").lean()
    : null;

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const otpMailBody = (name, otp) => `
  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
    <h2 style="color: #333;">Reset your password</h2>
    <p>Hello ${escapeHtml(name)},</p>
    <p>Enter this code on the password reset page:</p>
    <div style="background-color: #fff7ed; border: 1px solid #fed7aa; padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center;">
      <span style="font-family: Consolas, monospace; font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #ea580c;">${otp}</span>
    </div>
    <p>The code works for ${OTP_MINUTES} minutes. Do not share it with anyone.</p>
    <p style="color: #6c757d; font-size: 14px;">
      If you did not ask to reset your password, ignore this email. Your password stays the same.
    </p>
  </div>
`;

const waitReply = (res, seconds) =>
  reply(res, 429, `Please wait ${seconds} seconds before asking for another code.`, { retryAfter: seconds });

// POST /user/forgot-password/send-otp { email }
exports.sendOtp = async (req, res) => {
  try {
    const email = text(req.body?.email);
    if (!isValidEmail(email)) return reply(res, 400, "Enter a valid email address.");

    // Says so when there is no such account, as the login page already does.
    const user = await findUser(email);
    if (!user) return reply(res, 404, "No account was found with this email.");
    if (user.status !== "active") {
      return reply(res, 403, "Your account is not active. Please contact your administrator.");
    }

    const now = Date.now();
    const previous = await PasswordReset.findOne({ userId: user._id }).lean();
    if (previous?.lastSentAt) {
      const wait = Math.ceil((previous.lastSentAt.getTime() + RESEND_SECONDS * 1000 - now) / 1000);
      if (wait > 0) return waitReply(res, wait);
    }
    const sameHour = !!previous?.windowStart && now - previous.windowStart.getTime() < HOUR;
    const sends = sameHour ? previous.sends : 0;
    if (sends >= MAX_SENDS_PER_HOUR) {
      return reply(res, 429, "Too many codes were requested. Please try again after an hour.");
    }

    const otp = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const record = {
      otpHash: hash(user._id, otp),
      otpExpiresAt: new Date(now + OTP_MINUTES * MINUTE),
      attempts: 0,
      lastSentAt: new Date(now),
      windowStart: sameHour ? previous.windowStart : new Date(now),
      sends: sends + 1,
      purgeAt: new Date(now + HOUR),
    };
    // Two clicks at once: only one of them gets to send.
    if (previous) {
      const claimed = await PasswordReset.updateOne(
        { _id: previous._id, lastSentAt: previous.lastSentAt ?? null },
        { $set: record, $unset: { resetHash: "", resetExpiresAt: "" } }
      );
      if (!claimed.matchedCount) return waitReply(res, RESEND_SECONDS);
    } else {
      try {
        await PasswordReset.create({ userId: user._id, ...record });
      } catch (error) {
        if (error?.code === 11000) return waitReply(res, RESEND_SECONDS);
        throw error;
      }
    }

    const mail = await sendEmail({
      receiverEmails: user.email,
      subject: "Your password reset code",
      body: otpMailBody(user.firstName || user.email, otp),
    });
    if (!mail?.success) {
      // Nothing arrived, so let them try again at once.
      await PasswordReset.updateOne(
        { userId: user._id, otpHash: record.otpHash },
        { $unset: { otpHash: "", otpExpiresAt: "", lastSentAt: "" }, $inc: { sends: -1 } }
      );
      return reply(res, 502, "The email could not be sent. Please try again.");
    }

    return reply(res, 200, "A 6-digit code was sent to your email.", { retryAfter: RESEND_SECONDS });
  } catch (error) {
    return serverError(res, "Forgot password, send code", error);
  }
};

// POST /user/forgot-password/verify-otp { email, otp }
exports.verifyOtp = async (req, res) => {
  try {
    const otp = text(req.body?.otp);
    if (!/^\d{6}$/.test(otp)) return reply(res, 400, "Enter the 6-digit code.");

    const user = await findUser(text(req.body?.email));
    // Counts the try before checking it, so parallel guesses can't pass the limit.
    const record = user && await PasswordReset.findOneAndUpdate(
      {
        userId: user._id,
        otpHash: { $exists: true },
        otpExpiresAt: { $gt: new Date() },
        attempts: { $lt: MAX_ATTEMPTS },
      },
      { $inc: { attempts: 1 } },
      { new: true }
    ).lean();
    if (!record) return reply(res, 400, "This code has expired. Please ask for a new one.");

    const otpHash = hash(user._id, otp);
    if (record.otpHash !== otpHash) {
      const left = MAX_ATTEMPTS - record.attempts;
      return reply(res, 400, left > 0
        ? `The code is incorrect. ${left} ${left === 1 ? "try" : "tries"} left.`
        : "The code is incorrect. Please ask for a new one.");
    }

    const resetToken = crypto.randomBytes(32).toString("hex");
    const used = await PasswordReset.updateOne(
      { _id: record._id, otpHash },
      {
        $set: {
          resetHash: hash(user._id, resetToken),
          resetExpiresAt: new Date(Date.now() + RESET_MINUTES * MINUTE),
        },
        $unset: { otpHash: "", otpExpiresAt: "" },
      }
    );
    if (!used.modifiedCount) return reply(res, 400, "This code has expired. Please ask for a new one.");
    return reply(res, 200, "Code verified.", { resetToken });
  } catch (error) {
    return serverError(res, "Forgot password, check code", error);
  }
};

// POST /user/forgot-password/reset { email, resetToken, newPassword, confirmPassword }
exports.resetPassword = async (req, res) => {
  try {
    const { newPassword, confirmPassword } = req.body || {};
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return reply(res, 400, "New password must be at least 8 characters.");
    }
    if (newPassword !== confirmPassword) return reply(res, 400, "The passwords don't match.");

    const user = await findUser(text(req.body?.email));
    const resetToken = text(req.body?.resetToken);
    // Deleting it is what makes the token work once.
    const record = user && resetToken && await PasswordReset.findOneAndDelete({
      userId: user._id,
      resetHash: hash(user._id, resetToken),
      resetExpiresAt: { $gt: new Date() },
    });
    if (!record) {
      return reply(res, 400, "This reset has expired. Please start again.", { code: "RESET_EXPIRED" });
    }

    // updateOne skips the schema's hash-on-save hook, so hash here (same cost).
    // They chose this password themselves, so the first-login step is done too.
    await User.updateOne(
      { _id: user._id },
      { $set: { password: await bcrypt.hash(newPassword, 12), mustSetPassword: false } }
    );
    return reply(res, 200, "Your password was changed.");
  } catch (error) {
    return serverError(res, "Forgot password, save", error);
  }
};
