import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { logger } from '../../../infrastructure/logging/logger.js';
import { env } from '../../../config/env.js';

/**
 * WS 短时一次性票据（替代 URL 中的长效登录令牌）：随机 32 字节 hex，
 * TTL 60s，握手时消费一次。票据仅存过期时间（单管理员系统，不绑用户）。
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
  const bearerToken = (req: FastifyRequest): string => {
    const auth = req.headers.authorization ?? '';
    return auth.replace(/^Bearer\s+/i, '');
  };
  const isValidToken = (t: string, now: number): boolean => {
    if (!t) return false;
    const exp = tokens.get(t);
    if (exp === undefined) return false;
    if (exp <= now) { tokens.delete(t); return false; }
    return true;
  };
  app.post('/auth/login', { schema: { tags: ['认证与系统'], summary: '管理员登录', body: { type: 'object', properties: { username: { type: 'string', description: '管理员用户名（须与运行环境 ADMIN_USER 一致）' }, password: { type: 'string', description: '管理员登录密码（须与运行环境 ADMIN_PASS 一致）' } }, required: ['username', 'password'] } } }, async (req, reply) => {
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
  // 前端启动门禁：公开端点，只返回认证开关与当前 Bearer 令牌是否有效（单管理员，不返回用户信息）。
  app.get('/auth/session', { schema: { tags: ['认证与系统'], summary: '探测会话状态', description: '公开接口，返回 {authEnabled,authenticated}；不返回用户信息。' } }, async (req) => {
    if (!authEnabled) return { authEnabled: false, authenticated: true };
    return { authEnabled: true, authenticated: isValidToken(bearerToken(req), Date.now()) };
  });
  // 退出登录：删除服务端内存中的令牌，使当前浏览器持有的 token 立即失效。认证关闭时同样可调用。
  app.post('/auth/logout', { schema: { tags: ['认证与系统'], summary: '退出登录', description: '公开且幂等，返回 {ok:true}；携带有效 Bearer 时仅注销该令牌。' } }, async (req) => {
    const t = bearerToken(req);
    if (t) tokens.delete(t);
    return { ok: true };
  });
  // 签发 WS 一次性票据（TTL 60s）。本端点不在免鉴权名单内：启用认证时
  // preHandler 要求有效 Bearer 登录令牌；关闭认证时直接签发。
  app.post('/auth/ws-ticket', { schema: { tags: ['认证与系统'], summary: '签发 WebSocket 一次性票据', description: '返回 {ticket,expiresIn:60}，票据 60 秒内且仅可消费一次；开启认证时需 Bearer。' } }, async () => ({ ticket: issueWsTicket(), expiresIn: WS_TICKET_TTL_MS / 1000 }));
  setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    for (const [ip, st] of loginAttempts) if (st.resetAt <= now && st.blockedUntil <= now) loginAttempts.delete(ip);
    for (const [t, exp] of wsTickets) if (exp <= now) wsTickets.delete(t);
  }, 60 * 1000);
  app.addHook('preHandler', async (req, reply) => {
    if (!authEnabled) return;
    if (req.url === '/' || req.url === '/health' || req.url === '/readyz' || req.url === '/ui' || req.url === '/app' || req.url.startsWith('/web/') || req.url === '/auth/login' || req.url === '/auth/session' || req.url === '/auth/logout') return;
    // Swagger UI 与 OpenAPI JSON/YAML 为只读文档：仅当文档开启时放行 GET/HEAD，
    // 按 `/swagger` 或 `/swagger/` 边界匹配，业务 API 仍全部需要 Bearer。
    const pathOnly = req.url.split('?')[0] ?? '';
    if (env.API_DOCS_ENABLED && (req.method === 'GET' || req.method === 'HEAD') && (pathOnly === '/swagger' || pathOnly.startsWith('/swagger/'))) return;
    // WS upgrade path: ONLY accept ?ticket= (legacy ?token= and Bearer header removed)
    if (req.url.startsWith('/ws')) {
      const qTicket = (req.query as { ticket?: unknown } | undefined)?.ticket;
      if (typeof qTicket === 'string' && qTicket) {
        if (consumeWsTicket(qTicket)) return;
        reply.code(401).send({ error: 'unauthorized' });
        return;
      }
      reply.code(401).send({ error: 'unauthorized' });
      return;
    }
    // REST APIs: Bearer token authentication
    if (!isValidToken(bearerToken(req), Date.now())) reply.code(401).send({ error: 'unauthorized' });
  });
}
