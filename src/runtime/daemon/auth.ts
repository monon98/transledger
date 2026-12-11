import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../infrastructure/config/env.js';

export function registerAuth(app: ReturnType<typeof Fastify>): void {
  const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
  const tokens = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; resetAt: number; blockedUntil: number }>();
  const authEnabled = env.AUTH_ENABLED;
  const adminUser = env.ADMIN_USER;
  const adminPass = env.ADMIN_PASS;
  if (authEnabled && adminUser === 'admin' && adminPass === 'admin') {
    logger.warn('AUTH_ENABLED with default admin credentials; set ADMIN_USER/ADMIN_PASS in production');
  }
  const clientIp = (req: any): string => {
    if (env.TRUST_PROXY) {
      const xf = req.headers['x-forwarded-for'];
      if (typeof xf === 'string' && xf) return (xf.split(',')[0] ?? '').trim() || 'unknown';
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
  };
  app.post('/auth/login', { schema: { body: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' } }, required: ['username', 'password'] } } }, async (req: any, reply: any) => {
    const ip = clientIp(req);
    const now = Date.now();
    const st = loginAttempts.get(ip) ?? { count: 0, resetAt: now + 15 * 60 * 1000, blockedUntil: 0 };
    if (now > st.resetAt) { st.count = 0; st.resetAt = now + 15 * 60 * 1000; }
    if (st.blockedUntil > now) { reply.code(429).send({ error: 'too many attempts' }); return; }
    const body = (req.body ?? null) as { username?: unknown; password?: unknown } | null;
    if (body?.username === adminUser && body?.password === adminPass) {
      st.count = 0;
      loginAttempts.set(ip, st);
      const t = randomBytes(32).toString('hex');
      tokens.set(t, now + TOKEN_TTL_MS);
      return { token: t, expiresAt: now + TOKEN_TTL_MS };
    }
    st.count += 1;
    if (st.count >= 10) st.blockedUntil = now + 15 * 60 * 1000;
    loginAttempts.set(ip, st);
    reply.code(401).send({ error: 'invalid credentials' });
  });
  const tokenCleanup = setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    for (const [ip, st] of loginAttempts) if (st.resetAt <= now && st.blockedUntil <= now) loginAttempts.delete(ip);
  }, 60 * 1000);
  (app as any).__tokenCleanup = tokenCleanup;
  app.addHook('preHandler', async (req: any, reply: any) => {
    if (!authEnabled) return;
    if (req.url === '/health' || req.url === '/ui' || req.url === '/app' || req.url.startsWith('/web/') || req.url === '/auth/login') return;
    const auth = req.headers.authorization ?? '';
    const qToken = (req.query as { token?: unknown } | undefined)?.token;
    const authHeader = auth || (typeof qToken === 'string' && qToken ? `Bearer ${qToken}` : '');
    const t = authHeader.replace(/^Bearer\s+/i, '');
    const exp = tokens.get(t);
    if (!exp || exp <= Date.now()) { if (exp) tokens.delete(t); reply.code(401).send({ error: 'unauthorized' }); }
  });
}
