/**
 * 守护进程路由（运维域·日志）：刷新确认与带缓存、分页、筛选、尾窗读取的日志查询。
 * 由 ops-routes.ts 注册；缓存随路由实例存活，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { env } from '../../../../config/env.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';

export function registerOpsLogRoutes({ app }: { app: FastifyInstance }): void {
  // 日志：刷新确认接口保留兼容，不再为了“刷新”整文件数行；日志页直接 GET /logs 取最新数据。
  app.post('/logs/refresh', { schema: { tags: ['运行维护'], summary: '刷新日志（兼容确认）', description: '仅返回 {ok:true,refreshedAt} 确认，不读取或清理日志文件。' } }, async () => {
    return { ok: true, refreshedAt: Date.now() };
  });

  // /logs 查询结果缓存：键含全部参数，指纹为各文件 mtime+size，文件变化即失效；上限 32 条防内存膨胀
  const logsCache = new Map<string, { fp: string; result: unknown }>();

  app.get('/logs', { schema: { tags: ['运行维护'], summary: '查询运行日志', querystring: { type: 'object', properties: { date: { type: 'string', description: '按日期筛选日志，格式 YYYY-MM-DD（含对应轮转文件）' }, limit: { type: 'string', description: '返回条数，1–1000，默认 100' }, offset: { type: 'string', description: '偏移量，从 0 开始，默认 0' }, q: { type: 'string', description: '按字面关键词筛选，不区分大小写' }, level: { type: 'string', description: '最低日志等级：trace/debug/info/warn/error/fatal，或数值等级；all 表示不限' }, tail: { type: 'string', description: '1 或 true 时启用尾窗读取：仅读主日志末尾 limit 条匹配记录（忽略 offset）' } } } } }, async (req: import('fastify').FastifyRequest<{ Querystring: { date?: string; limit?: string; offset?: string; q?: string; level?: string; tail?: string } }>) => {
    const date = req.query?.date;
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined || date !== undefined || req.query?.q !== undefined || req.query?.level !== undefined || req.query?.tail !== undefined;
    const tail = req.query?.tail === '1' || req.query?.tail === 'true';
    const limit = Math.min(1000, Math.max(1, Number(req.query?.limit ?? 100) || 100));
    const offset = Number(req.query?.offset ?? 0) || 0;
    try {
      const fsMod = await import('node:fs');
      const zlibMod = await import('node:zlib');
      const readline = await import('node:readline');
      const pathMod = await import('node:path');
      // 跨文件读取：按 date 查询（或带 q 搜索且非 tail）时额外纳入轮转文件（.gz 解压读取），时间序在当前文件之前
      const rotatedFiles: string[] = [];
      if (!tail && (date || req.query?.q)) {
        try {
          const dir = pathMod.dirname(env.LOG_PATH); const base = pathMod.basename(env.LOG_PATH);
          const ymd = date ? date.replace(/-/g, '') : '';
          for (const name of fsMod.readdirSync(dir).sort()) {
            if (!name.startsWith(`${base}.`)) continue;
            if (ymd && !name.includes(ymd)) continue;
            rotatedFiles.push(pathMod.join(dir, name));
          }
        } catch (e) { logSwallowed('ops-log-routes.ts', e); }
      }
      const logFiles = [...rotatedFiles, env.LOG_PATH];
      // 有界保留（M2）：仅保留当页窗口，或 tail/无参数模式下末尾 N 行；total 用计数器精确统计，不再全量驻留
      const keepLast = tail ? limit : 100;
      const ring: string[] = [];
      const page: string[] = [];
      let total = 0;
      const dayStart = date ? new Date(`${date}T00:00:00`).getTime() : 0;
      const dayEnd = date ? dayStart + 86400000 : 0;
      const q = req.query?.q ? String(req.query.q).toLowerCase() : '';
      const levelRaw = req.query?.level ? String(req.query.level).toLowerCase() : '';
      const levelMap: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
      const minLevel = levelRaw && levelRaw !== 'all' ? (levelMap[levelRaw] ?? (Number.isFinite(Number(levelRaw)) ? Number(levelRaw) : NaN)) : NaN;
      const cacheKey = JSON.stringify({ date: date ?? null, q, level: levelRaw, tail, limit, offset });
      const fp = logFiles.map((f) => { try { const s = fsMod.statSync(f); return `${f}:${s.mtimeMs}:${s.size}`; } catch { return `${f}:missing`; } }).join('|');
      const cacheHit = logsCache.get(cacheKey);
      if (cacheHit && cacheHit.fp === fp) return cacheHit.result;
      const storeAndReturn = (result: unknown) => {
        logsCache.set(cacheKey, { fp, result });
        if (logsCache.size > 32) { const first = logsCache.keys().next().value; if (first !== undefined) logsCache.delete(first); }
        return result;
      };
      const qRe = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
      const jsonNum = (line: string, key: string, minDigits: number): number => { const i = line.indexOf(key); if (i < 0) return NaN; let j = i + key.length; let v = 0; let n = 0; while (j < line.length) { const c = line.charCodeAt(j); if (c < 48 || c > 57) break; v = v * 10 + (c - 48); j++; n++; } return n >= minDigits ? v : NaN; };
      const matchLine = (line: string): boolean => {
        if (date) {
          if (!line.includes(String(date))) {
            const t = jsonNum(line, '"time":', 10);
            if (!Number.isFinite(t) || t < dayStart || t >= dayEnd) return false;
          }
        }
        if (qRe && !qRe.test(line)) return false;
        if (Number.isFinite(minLevel)) {
          const lv = jsonNum(line, '"level":', 1);
          if (!Number.isFinite(lv) || lv > 999 || lv < minLevel) return false;
        }
        return true;
      };
      // tail 尾窗读取：仅主文件（tail 时不含轮转文件），从尾按 4MB 起步展开，只读到凑齐 offset+limit 条匹配为止
      if (tail && logFiles.length === 1) {
        const fp1 = logFiles[0]!;
        const stat = fsMod.statSync(fp1);
        let windowBytes = 4 * 1024 * 1024;
        let matched: string[] = [];
        for (;;) {
          const start = Math.max(0, stat.size - windowBytes);
          const h = await fsMod.promises.open(fp1, 'r');
          try {
            const len = stat.size - start;
            const buf = Buffer.alloc(len);
            await h.read(buf, 0, len, start);
            const lines = buf.toString('utf8').split('\n');
            if (start > 0) lines.shift();
            matched = lines.filter(matchLine);
          } finally { await h.close(); }
          // 与原 ring 语义一致：tail 返回最后 limit 条匹配（忽略 offset）；窗口展开到文件头时 total 精确，
          // 超大文件（窗口达 64MB 且已凑齐 limit 条）时 total 为窗口内计数下界，避免为计数全量扫描。
          if (start === 0 || (matched.length >= limit && windowBytes >= 64 * 1024 * 1024)) break;
          windowBytes *= 2;
        }
        return storeAndReturn({ date: date ?? null, lines: matched.slice(-limit), total: matched.length, offset, limit });
      }
      for (const fp of logFiles) {
        let rl: ReturnType<typeof readline.createInterface>;
        try {
          const input = fp.endsWith('.gz') ? fsMod.createReadStream(fp).pipe(zlibMod.createGunzip()) : fsMod.createReadStream(fp, { encoding: 'utf8' });
          rl = readline.createInterface({ input, crlfDelay: Infinity });
        } catch { continue; }
        try {
        for await (const line of rl) {
        if (!matchLine(line)) continue;
        const idx = total++;
        if (!hasPaging || tail) {
          ring.push(line);
          if (ring.length > keepLast) ring.shift();
        } else if (idx >= offset && idx < offset + limit) {
          page.push(line);
        }
        }
        } catch { /* 单个轮转文件损坏/读取失败时跳过，不影响其余文件 */ }
      }
      if (!hasPaging) {
        return storeAndReturn(ring);
      }
      return storeAndReturn({ date: date ?? null, lines: tail ? ring : page, total, offset, limit });
    } catch {
      if (!hasPaging) return [];
      return { date: date ?? null, lines: [], total: 0, offset, limit };
    }
  });
}
