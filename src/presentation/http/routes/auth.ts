import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { logger } from '../../../infrastructure/logging/logger.js';
import { env } from '../../../config/env.js';

/**
 * WS 短时一次性票据（替代 URL 中的长效登录令牌）：随机 32 字节 hex，
 * TTL 60s，握手时消费一次。票据仅存过期时间（单管理员系统，不绑用户）。
 * Legacy 决策：`?token=<24h 登录令牌>` 与 Authorization Bearer 继续接受（过渡期）——
 * 现有 Web 客户端（web/src/main.ts）仍以 `?token=` 连接 /ws，票据路径就绪后
 * 由客户端迁移跟进；迁移完成后应删除 legacy 分支，届时 URL 将不再出现长效令牌。
 */
export const WS_TICKET_TTL_MS = 60_000;
const wsTickets = new Map<string, number>();
export function issueWsTicket(now: number = Date.now()): string {
  for (const [t, exp] of wsTickets) if (exp <= now) wsTickets.delete(t);
  const ticket = randomBytes(32).toString('hex');
  wsTickets.set(ticket, now + WS_TICKET_TTL_MS);
  return ticket;
}
export function consumeWsTicket(ticket: string, now: number = Date.now()): boolean {
  const exp = wsTickets.get(ticket);
  if (exp === undefined) return false;
  wsTickets.delete(ticket);
  return exp > now;
}

export function registerAuth(app: FastifyInstance): void {
  const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
  const tokens = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; resetAt: number; blockedUntil: number }>();
  const authEnabled = env.AUTH_ENABLED;
  const adminUser = env.ADMIN_USER;
  const adminPass = env.ADMIN_PASS;
  if (authEnabled && adminUser === 'admin' && adminPass === 'admin') {
    logger.warn('AUTH_ENABLED with default admin credentials; set ADMIN_USER/ADMIN_PASS in production');
  }
  const clientIp = (req: FastifyRequest): string => {
    if (env.TRUST_PROXY) {
      const xf = req.headers['x-forwarded-for'];
      if (typeof xf === 'string' && xf) return (xf.split(',')[0] ?? '').trim() || 'unknown';
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
  };
  app.post('/auth/login', { schema: { body: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' } }, required: ['username', 'password'] } } }, async (req, reply) => {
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
  // 签发 WS 一次性票据（TTL 60s）。本端点不在免鉴权名单内：启用认证时
  // preHandler 要求有效 Bearer 登录令牌；关闭认证时直接签发。
  app.post('/auth/ws-ticket', async () => ({ ticket: issueWsTicket(), expiresIn: WS_TICKET_TTL_MS / 1000 }));
  setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    for (const [ip, st] of loginAttempts) if (st.resetAt <= now && st.blockedUntil <= now) loginAttempts.delete(ip);
    for (const [t, exp] of wsTickets) if (exp <= now) wsTickets.delete(t);
  }, 60 * 1000);
  app.addHook('preHandler', async (req, reply) => {
    if (!authEnabled) return;
    if (req.url === '/health' || req.url === '/readyz' || req.url === '/ui' || req.url === '/app' || req.url.startsWith('/web/') || req.url === '/auth/login') return;
    const qTicket = (req.query as { ticket?: unknown } | undefined)?.ticket;
    if (typeof qTicket === 'string' && qTicket) {
      if (consumeWsTicket(qTicket)) return;
      reply.code(401).send({ error: 'unauthorized' });
      return;
    }
    const auth = req.headers.authorization ?? '';
    const qToken = (req.query as { token?: unknown } | undefined)?.token;
    const authHeader = auth || (typeof qToken === 'string' && qToken ? `Bearer ${qToken}` : '');
    const t = authHeader.replace(/^Bearer\s+/i, '');
    const exp = tokens.get(t);
    if (!exp || exp <= Date.now()) { if (exp) tokens.delete(t); reply.code(401).send({ error: 'unauthorized' }); }
  });
}
