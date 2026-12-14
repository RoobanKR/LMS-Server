// Every JSON reply leaves sealed for the page that asked (X-Payload-Key, see
// utils/payloadCrypto.js "Replies"), so the browser's Network tab — Preview and
// Response — shows only { v, z, iv, ct }. The page opens it before any of its
// code reads the reply.
//
// Also, for every JSON reply, sealed or not: a bcrypt hash under "password" is
// taken out. User documents already leave it behind (models/UserModel.js
// toJSON); this catches .lean() reads and any other model.
//
// Mounted in server.js before the routes. Covers res.json() and res.send() of
// an object (both end in res.send(string) with a JSON Content-Type). Files,
// streams and HTML go as they are. A request without the header, or with a
// header for a key this server no longer holds, gets the reply as before —
// the latter with X-Payload-Error: key-changed, so the page fetches the new key.

const { ENCRYPTED_CONTENT_TYPE, STALE, responseKeyFor, sealResponse } = require("../utils/payloadCrypto");

const JSON_TYPE = /^application\/json\b/i;

// "password":"<bcrypt hash>" in compact JSON (res.json adds no spaces). A
// quote inside a JSON string is escaped, so this can only match a real key.
const HASH = String.raw`"password":"\$2[abxy]?\$\d\d\$[./A-Za-z0-9]{53}"`;
const HASH_AFTER_COMMA = new RegExp(`,${HASH}`, "g");
const HASH_FIRST = new RegExp(`${HASH},?`, "g");

function stripPasswordHashes(text) {
  if (!text.includes('"password":"$2')) return text;
  return text.replace(HASH_AFTER_COMMA, "").replace(HASH_FIRST, "");
}

function encryptResponse(req, res, next) {
  let replyKey = null;
  const header = req.get("X-Payload-Key");
  if (header) {
    try {
      replyKey = responseKeyFor(header);
    } catch (err) {
      // No key on this server: replies go as before.
      replyKey = null;
    }
    if (replyKey === STALE) {
      res.set("X-Payload-Error", "key-changed");
      replyKey = null;
    }
  }

  const send = res.send;
  let sealing = false;
  res.send = function sendSealed(body) {
    if (sealing) {
      // A second reply to one request: the first one stands, as it always did.
      console.warn(`[encryptResponse] second reply ignored: ${req.method} ${req.originalUrl}`);
      return this;
    }
    // res.send(object) goes through res.json(), which calls back here with text.
    if (typeof body !== "string" || !JSON_TYPE.test(String(this.get("Content-Type") || ""))) {
      return send.call(this, body);
    }
    const text = stripPasswordHashes(body);
    if (!replyKey || req.method === "HEAD" || this.statusCode === 204 || this.statusCode === 304) {
      return send.call(this, text);
    }
    sealing = true;
    sealResponse(text, replyKey).then(
      (sealed) => {
        this.set("Content-Type", ENCRYPTED_CONTENT_TYPE);
        // Only this page load holds the key: a stored copy could never be opened.
        this.set("Cache-Control", "no-store");
        send.call(this, sealed);
      },
      (err) => {
        console.error("[encryptResponse] reply sent unsealed:", err?.message || err);
        if (!this.headersSent) send.call(this, text);
      },
    );
    return this;
  };
  next();
}

module.exports = { encryptResponse, stripPasswordHashes };
