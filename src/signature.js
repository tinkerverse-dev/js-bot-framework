import crypto from "node:crypto";

const SHA256_HEADER_RE = /^sha256=[0-9a-f]{64}$/;

/**
 * Compute an HMAC-SHA256 hex digest formatted as "sha256=<hex>".
 * @param {Buffer|string} payload
 * @param {string} secret
 * @returns {string}
 */
export function signPayload(payload, secret) {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("Signing secret must be a non-empty string");
  }
  if (payload === null || payload === undefined) {
    throw new TypeError("Payload must be a Buffer or string");
  }
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf-8");
  const digest = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${digest}`;
}

/**
 * Constant-time verification of an incoming HMAC-SHA256 signature header.
 * @param {Buffer|string} payload
 * @param {string|string[]|undefined} headerValue
 * @param {string} secret
 * @returns {boolean}
 */
export function verifySignature(payload, headerValue, secret) {
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    payload === null ||
    payload === undefined ||
    typeof headerValue !== "string" ||
    !SHA256_HEADER_RE.test(headerValue)
  ) {
    return false;
  }
  const expected = signPayload(payload, secret);
  const a = Buffer.from(headerValue, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}
