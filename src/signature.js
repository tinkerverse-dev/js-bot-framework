import crypto from "node:crypto";

/**
 * Compute an HMAC-SHA256 hex digest formatted as "sha256=<hex>".
 * @param {Buffer|string} payload
 * @param {string} secret
 * @returns {string}
 */
export function signPayload(payload, secret) {
  if (!secret) {
    throw new Error("Signing secret must be non-empty");
  }
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf-8");
  const digest = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${digest}`;
}

/**
 * Constant-time verification of an incoming HMAC-SHA256 signature header.
 * @param {Buffer|string} payload
 * @param {string|undefined} headerValue
 * @param {string} secret
 * @returns {boolean}
 */
export function verifySignature(payload, headerValue, secret) {
  if (typeof headerValue !== "string" || !headerValue.startsWith("sha256=") || !secret) {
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
