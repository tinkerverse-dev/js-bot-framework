/**
 * Per-key token-bucket rate limiter with injectable clock for deterministic testing.
 */
export class TokenBucketLimiter {
  /**
   * @param {{ capacity?: number, refillPerSecond?: number, nowFn?: () => number }} [opts]
   */
  constructor({ capacity = 5, refillPerSecond = 1, nowFn = () => Date.now() } = {}) {
    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new RangeError("capacity must be a finite positive number");
    }
    if (!Number.isFinite(refillPerSecond) || refillPerSecond < 0) {
      throw new RangeError("refillPerSecond must be a finite non-negative number");
    }
    if (typeof nowFn !== "function") {
      throw new TypeError("nowFn must be a function");
    }
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.nowFn = nowFn;
    this.buckets = new Map();
  }

  /**
   * Attempt to consume tokens for `key`. Returns `{ allowed, remaining }`.
   * @param {string} key
   * @param {number} [cost=1]
   */
  consume(key, cost = 1) {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("Rate limit key must be a non-empty string");
    }
    if (!Number.isFinite(cost) || cost <= 0) {
      throw new RangeError("Token cost must be a finite positive number");
    }

    const now = this.nowFn();
    if (!Number.isFinite(now)) {
      throw new RangeError("Rate limiter clock must return a finite timestamp");
    }
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    } else if (now > bucket.updatedAt) {
      const elapsedSec = (now - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
      bucket.updatedAt = now;
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens) };
    }
    return { allowed: false, remaining: Math.floor(bucket.tokens) };
  }

  /**
   * Clear rate-limit state for one key or all keys when omitted.
   * @param {string} [key]
   */
  reset(key) {
    if (key === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(key);
    }
  }
}
