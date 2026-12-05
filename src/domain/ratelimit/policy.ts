export interface TokenBucket { capacity: number; tokens: number; refillRate: number; lastRefill: number; }

export function createBucket(capacity: number, refillRate: number): TokenBucket {
  return { capacity, tokens: capacity, refillRate, lastRefill: Date.now() };
}

export function tryConsume(bucket: TokenBucket, n = 1): boolean {
  const now = Date.now();
  const elapsed = (now - bucket.lastRefill) / 1000;
  bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillRate);
  bucket.lastRefill = now;
  if (bucket.tokens >= n) { bucket.tokens -= n; return true; }
  return false;
}
