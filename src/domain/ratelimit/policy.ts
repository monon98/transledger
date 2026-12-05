/**
 * 速率限制（rate limit）领域：令牌桶算法实现。
 */

/** 令牌桶状态。 */
export interface TokenBucket { capacity: number; tokens: number; refillRate: number; lastRefill: number; }

/**
 * 创建一个满令牌的令牌桶。
 * @param capacity 桶容量（最大令牌数）。
 * @param refillRate 每秒补充的令牌数。
 * @returns 新的令牌桶。
 */
export function createBucket(capacity: number, refillRate: number): TokenBucket {
  return { capacity, tokens: capacity, refillRate, lastRefill: Date.now() };
}

/**
 * 尝试消费 n 个令牌；成功返回 true，令牌不足返回 false。
 * @param bucket 令牌桶（会被原地更新）。
 * @param n 消费令牌数，默认 1。
 * @returns 是否成功消费。
 */
export function tryConsume(bucket: TokenBucket, n = 1): boolean {
  const now = Date.now();
  // 按经过时间补充令牌，上限为容量
  const elapsed = (now - bucket.lastRefill) / 1000;
  bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillRate);
  bucket.lastRefill = now;
  if (bucket.tokens >= n) { bucket.tokens -= n; return true; }
  return false;
}
