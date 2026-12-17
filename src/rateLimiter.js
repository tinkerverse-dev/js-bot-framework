/**
 * Per-key token-bucket rate limiter with injectable clock for deterministic testing.
 */
export class TokenBucketLimiter {
  /**
   * @param {{ capacity?: number, refillPerSecond?: number, nowFn?: () => number }} [opts]
   */
  constructor({ capacity = 5, refillPerSecond = 1, nowFn = () => Date.now() } = {}) {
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
    const now = this.nowFn();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
      bucket.updatedAt = now;
    }

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { allowed: true, remaining: Math.floor(bucket.tokens) };
    }
    return { allowed: false, remaining: 0 };
  }
}
