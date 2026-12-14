// Opens a request body the browser sealed (Content-Type
// application/vnd.lms.enc+json, see utils/payloadCrypto.js) and puts the JSON
// it carried in req.body, exactly where express.json() would have, so every
// route reads it unchanged. Any other request passes straight through — a
// plain JSON body, a file upload, a GET — so a page from before the
// encryption, or any other caller, keeps working.
//
// Mounted in server.js after cors() (so the browser can read a refusal) and
// before the routes. server.js's json() parsers skip this Content-Type, so the
// body is still unread when it gets here.

const express = require("express");
const { ENCRYPTED_CONTENT_TYPE, PayloadError, decryptEnvelope, publicKeyInfo } = require("../utils/payloadCrypto");

// server.js's body limits, a third bigger: base64 makes a sealed body about
// 4/3 the size of the JSON inside it.
const RULES = [
  // A body too big here is handed to the route, as server.js does for these.
  { paths: ["/api/code-files"], limit: "17mb", handToRoute: true },
  { paths: ["/question-add", "/question-update", "/api/db"], limit: "1.4mb" },
];
const DEFAULT_LIMIT = "140kb";

const parsers = new Map();
const parserFor = (limit) => {
  if (!parsers.has(limit)) parsers.set(limit, express.json({ type: ENCRYPTED_CONTENT_TYPE, limit }));
  return parsers.get(limit);
};
const under = (reqPath, p) => reqPath === p || reqPath.startsWith(`${p}/`);

function decryptPayload(req, res, next) {
  if (!req.is(ENCRYPTED_CONTENT_TYPE)) return next();
  const rule = RULES.find((r) => r.paths.some((p) => under(req.path, p)));
  parserFor(rule ? rule.limit : DEFAULT_LIMIT)(req, res, (err) => {
    if (err) {
      if (rule && rule.handToRoute) {
        req._body = true;
        req.codeFilesBodyError = err;
        return next();
      }
      return next(err);
    }
    try {
      const text = decryptEnvelope(req.body);
      req.body = text ? JSON.parse(text) : {};
      // Read as the JSON body it was; the later json() parsers see it parsed.
      req.headers["content-type"] = "application/json";
      req.payloadEncrypted = true;
      return next();
    } catch (e) {
      const failure = e instanceof PayloadError
        ? e
        : new PayloadError("PAYLOAD_INVALID", "The request could not be read. Reload the page and try again.", 400);
      // Tells the page to fetch the new key (and, for fetch(), send again).
      if (failure.code === "PAYLOAD_KEY_CHANGED") res.set("X-Payload-Error", "key-changed");
      return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message });
    }
  });
}

/** GET /api/payload-key — the public key the browser seals with. No sign-in: it is public. */
function payloadKeyRoute(req, res) {
  try {
    res.set("Cache-Control", "no-store");
    return res.json(publicKeyInfo());
  } catch (err) {
    console.error("[payload-key] no key:", err?.message || err);
    // The page then sends bodies as it used to.
    return res.status(503).json({ success: false, message: "Payload encryption is unavailable." });
  }
}

module.exports = { decryptPayload, payloadKeyRoute };
