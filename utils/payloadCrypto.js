// Request and reply encryption: the server half of the client's
// src/lib/payloadCrypto.ts. The browser seals every JSON body it sends (opened
// here) and asks for every JSON reply sealed (see "Replies" below).
//
// Scheme (v1), ECIES over X25519: the browser makes a fresh X25519 key pair
// per request, derives an AES-256 key from its shared secret with OUR key pair
// (HKDF-SHA256, salt = its public key + ours, info "lms-payload-v1") and seals
// the body with AES-256-GCM. Only the private key below opens it.
//
// The key pair is this server's own:
//   • PAYLOAD_PRIVATE_KEY, when set: the private key as a JWK (JSON text);
//   • else keys/payload-key.json, made on first use and kept from then on
//     (gitignored — staging and live each have their own).
// Losing it is harmless: a new one is made, and a page holding the old public
// key is told "key-changed" and fetches the new one.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ENCRYPTED_CONTENT_TYPE = "application/vnd.lms.enc+json";
const INFO = Buffer.from("lms-payload-v1");
const KEY_FILE = path.join(__dirname, "..", "keys", "payload-key.json");
const TAG_BYTES = 16;

class PayloadError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const invalid = () =>
  new PayloadError("PAYLOAD_INVALID", "The request could not be read. Reload the page and try again.", 400);

function keyFromJwk(jwk) {
  const privateKey = crypto.createPrivateKey({ key: jwk, format: "jwk" });
  const publicKeyRaw = Buffer.from(crypto.createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url");
  const kid = crypto.createHash("sha256").update(publicKeyRaw).digest("hex").slice(0, 16);
  return { privateKey, publicKeyRaw, kid };
}

const readKeyFile = () => keyFromJwk(JSON.parse(fs.readFileSync(KEY_FILE, "utf8")));

let cached = null;

/** This server's key pair: `{ privateKey, publicKeyRaw, kid }`. Throws when none can be had. */
function loadKey() {
  if (cached) return cached;
  if (process.env.PAYLOAD_PRIVATE_KEY) {
    cached = keyFromJwk(JSON.parse(process.env.PAYLOAD_PRIVATE_KEY));
    return cached;
  }
  try {
    cached = readKeyFile();
    return cached;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const jwk = crypto.generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  try {
    // "wx": never overwrite — a second process that got here first wins, and
    // both then use its key.
    fs.writeFileSync(KEY_FILE, JSON.stringify(jwk), { flag: "wx", mode: 0o600 });
    cached = keyFromJwk(jwk);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    cached = readKeyFile();
  }
  return cached;
}

/** What GET /api/payload-key hands the browser. */
function publicKeyInfo() {
  const key = loadKey();
  return { v: 1, alg: "X25519-HKDF-SHA256-A256GCM", kid: key.kid, publicKey: key.publicKeyRaw.toString("base64") };
}

const b64 = (s) => (typeof s === "string" ? Buffer.from(s, "base64") : null);

/** Open one sealed body `{ v, kid, epk, iv, ct }`. Returns the JSON text the page meant to send. */
function decryptEnvelope(envelope) {
  if (!envelope || envelope.v !== 1) throw invalid();
  const epk = b64(envelope.epk);
  const iv = b64(envelope.iv);
  const data = b64(envelope.ct);
  if (!epk || epk.length !== 32 || !iv || iv.length !== 12 || !data || data.length < TAG_BYTES) throw invalid();

  const key = loadKey();
  if (envelope.kid !== key.kid) {
    throw new PayloadError("PAYLOAD_KEY_CHANGED", "The page was using an old key. Please try again.", 409);
  }
  try {
    const peer = crypto.createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: epk.toString("base64url") },
      format: "jwk",
    });
    const shared = crypto.diffieHellman({ privateKey: key.privateKey, publicKey: peer });
    const aesKey = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([epk, key.publicKeyRaw]), INFO, 32));
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    return Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw invalid();
  }
}

// ── Replies ─────────────────────────────────────────────────────────────────
// A page asks for sealed replies with X-Payload-Key: "<kid>.<its public key>",
// one X25519 key pair per page load. Both sides derive the same reply key
// (HKDF-SHA256 over the shared secret, info "lms-response-v1"); each reply is
// deflated (so it stays small — sealed bytes don't compress) and sealed with
// ChaCha20-Poly1305 under a fresh random nonce: { v: 1, z?: 1, iv, ct }.

const RESPONSE_INFO = Buffer.from("lms-response-v1");
const COMPRESS_FROM = 1024;
/** responseKeyFor(): the header names a key this server no longer holds. */
const STALE = Symbol("stale-key");

// One page sends the same header on every request: derive its key once.
const replyKeys = new Map();
const REPLY_KEYS_MAX = 5000;

/** The reply key for an X-Payload-Key header; null when the header is unusable, STALE for an old key. */
function responseKeyFor(header) {
  const [kid, pub, extra] = String(header || "").split(".");
  if (!kid || !pub || extra !== undefined) return null;
  const key = loadKey();
  if (kid !== key.kid) return STALE;
  const cacheKey = `${key.kid}.${pub}`;
  const known = replyKeys.get(cacheKey);
  if (known) return known;
  const epk = b64(pub);
  if (!epk || epk.length !== 32) return null;
  let replyKey;
  try {
    const peer = crypto.createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: epk.toString("base64url") },
      format: "jwk",
    });
    const shared = crypto.diffieHellman({ privateKey: key.privateKey, publicKey: peer });
    replyKey = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([epk, key.publicKeyRaw]), RESPONSE_INFO, 32));
  } catch {
    return null;
  }
  if (replyKeys.size >= REPLY_KEYS_MAX) replyKeys.clear();
  replyKeys.set(cacheKey, replyKey);
  return replyKey;
}

const deflateRaw = require("util").promisify(require("zlib").deflateRaw);

/** Seal one JSON reply for the page that holds `replyKey`. Resolves to the envelope text. */
async function sealResponse(text, replyKey) {
  const plain = Buffer.from(text, "utf8");
  const compressed = plain.length >= COMPRESS_FROM;
  // Off the main thread (zlib's pool), like compression() itself.
  const data = compressed ? await deflateRaw(plain) : plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("chacha20-poly1305", replyKey, iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify(compressed
    ? { v: 1, z: 1, iv: iv.toString("base64"), ct: ct.toString("base64") }
    : { v: 1, iv: iv.toString("base64"), ct: ct.toString("base64") });
}

module.exports = {
  ENCRYPTED_CONTENT_TYPE, PayloadError, loadKey, publicKeyInfo, decryptEnvelope, KEY_FILE,
  STALE, responseKeyFor, sealResponse,
};
