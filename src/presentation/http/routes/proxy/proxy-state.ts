/**
 * 代理池路由状态层：待应用设置快照、持久化读写、启动恢复与旧 proxy.json 一次性迁移。
 * 由 proxy-routes.ts 入口创建；路由与运行循环只通过返回的 ProxyState 访问池状态。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { env } from '../../../../config/env.js';
import { logger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { createProxyPool, type ProxyPool } from '../../../../application/proxy/proxy-pool.js';
import type { ProxySettingsSnapshot } from '../../../../domain/proxy/proxy-settings.js';
import { getProxySetting, setProxySetting } from '../../../../infrastructure/storage/repositories/settings.js';
import { clearProxyTables, insertProxyEndpoint, insertProxySubscription, listProxyEndpoints, listProxySubscriptions } from '../../../../infrastructure/storage/repositories/proxy.js';

export interface ProxyState {
  proxyPool: ProxyPool;
  /** 有效设置：有待应用快照时取快照，否则取池当前值。 */
  effective: () => ProxySettingsSnapshot;
  /** 取待应用快照；不存在时以池当前值建立。 */
  ensurePending: () => ProxySettingsSnapshot;
  /** 整份替换待应用快照（POST /proxy/settings 校验通过后调用）。 */
  setPending: (settings: ProxySettingsSnapshot) => void;
  /** 当前是否存在待应用快照。 */
  hasPending: () => boolean;
  /** 运行起点应用待应用快照到池并清空快照，成功写盘。 */
  applyPending: () => void;
  /** 将池、订阅与有效设置写回 SQLite。 */
  save: () => void;
  log: (msg: string) => void;
}

export function createProxyState(storage: Storage): ProxyState {
  // 代理池（多 IP）：Clash 订阅导入、健康检查、轮换选取（持久化到 SQLite：proxy_endpoints / proxy_subscriptions / proxy_settings）
  const proxyPool = createProxyPool(env.PROXY_ENABLED);
  // 代理池配置一次性下发：保存只写待应用快照，下次开始翻译（/run）时统一应用到池，运行中再改保存不影响当前运行。
  let pendingProxySettings: ProxySettingsSnapshot | null = null;

  function effective(): ProxySettingsSnapshot {
    const p = pendingProxySettings;
    return {
      refreshIntervalMs: p?.refreshIntervalMs ?? proxyPool.refreshIntervalMs,
      autoRefresh: p?.autoRefresh ?? proxyPool.autoRefresh,
      pingIntervalMs: p?.pingIntervalMs ?? proxyPool.pingIntervalMs,
      maxProxyRetries: p?.maxProxyRetries ?? proxyPool.maxProxyRetries,
      thresholds: p?.thresholds ?? proxyPool.thresholds,
      maxParallel: p?.maxParallel ?? proxyPool.maxParallel,
      maxActive: p?.maxActive ?? proxyPool.maxActive,
      pickStrategy: p?.pickStrategy ?? proxyPool.pickStrategy,
    };
  }

  function ensurePending(): ProxySettingsSnapshot {
    if (!pendingProxySettings) {
      pendingProxySettings = {
        refreshIntervalMs: proxyPool.refreshIntervalMs,
        autoRefresh: proxyPool.autoRefresh,
        pingIntervalMs: proxyPool.pingIntervalMs,
        maxProxyRetries: proxyPool.maxProxyRetries,
        thresholds: { ...proxyPool.thresholds },
        maxParallel: proxyPool.maxParallel,
        maxActive: proxyPool.maxActive,
        pickStrategy: proxyPool.pickStrategy,
      };
    }
    return pendingProxySettings;
  }

  function setPending(settings: ProxySettingsSnapshot): void {
    pendingProxySettings = settings;
  }

  function hasPending(): boolean {
    return pendingProxySettings !== null;
  }

  function applyPending(): void {
    if (!pendingProxySettings) return;
    const p = pendingProxySettings;
    proxyPool.refreshIntervalMs = p.refreshIntervalMs;
    proxyPool.autoRefresh = p.autoRefresh;
    proxyPool.pingIntervalMs = p.pingIntervalMs;
    proxyPool.maxProxyRetries = p.maxProxyRetries;
    proxyPool.thresholds = { ...p.thresholds };
    proxyPool.maxParallel = p.maxParallel;
    proxyPool.maxActive = p.maxActive;
    proxyPool.setPickStrategy(p.pickStrategy);
    // 触发 setter 按新上限裁剪激活池（用局部变量避免自赋值写法）
    const currentMaxActive = proxyPool.maxActive;
    proxyPool.maxActive = currentMaxActive;
    pendingProxySettings = null;
    try { save(); } catch (e) { logSwallowed('proxy-state.ts', e); }
    try { logger.info({ scope: 'proxy' }, `settings applied at run start: ${JSON.stringify(p)}`); } catch (e) { logSwallowed('proxy-state.ts', e); }
  }

  function log(msg: string): void {
    try { logger.info({ scope: 'proxy' }, msg); } catch (e) { logSwallowed('proxy-state.ts', e); }
  }

  function save(): void {
    try {
      const db = storage.db;
      clearProxyTables(db);
      for (const e of proxyPool.endpoints) insertProxyEndpoint(db, { id: e.id, host: e.host, port: e.port, protocol: e.protocol, healthy: e.healthy ? 1 : 0, latency: e.latency, lastCheck: e.lastCheck, failCount: e.failCount, active: e.active ? 1 : 0, upstreamSubscription: e.upstreamSubscription, pingFailCount: e.pingFailCount, priority: e.priority, lastSuccessAt: e.lastSuccessAt, username: e.username ?? null, password: e.password ?? null });
      for (const s of proxyPool.subscriptions) insertProxySubscription(db, { id: s.id, url: s.url, failCount: s.failCount, lastRefreshAt: s.lastRefreshAt, lastError: s.lastError, status: s.status, removedAt: s.removedAt });
      // settings 写有效值（待应用快照优先）：ping/refresh 定时路径也会调 save，若写回池现值会把待应用草稿冲回旧值
      const eff = effective();
      const settings: [string, string][] = [
        ['enabled', proxyPool.enabled ? '1' : '0'],
        ['max_parallel', String(eff.maxParallel)],
        ['max_active', String(eff.maxActive)],
        ['refresh_interval_ms', String(eff.refreshIntervalMs)],
        ['auto_refresh', eff.autoRefresh ? '1' : '0'],
        ['ping_interval_ms', String(eff.pingIntervalMs)],
        ['max_proxy_retries', String(eff.maxProxyRetries)],
        ['ping_degraded_threshold', String(eff.thresholds.pingDegraded)],
        ['ping_unhealthy_threshold', String(eff.thresholds.pingUnhealthy)],
        ['ping_remove_threshold', String(eff.thresholds.pingRemove)],
        ['subscription_fail_remove_threshold', String(eff.thresholds.subscriptionFailRemove)],
        ['pick_strategy', eff.pickStrategy],
      ];
      for (const [k, v] of settings) setProxySetting(db, k, v);
    } catch (e) { logSwallowed('proxy-state.ts', e); }
  }

  // 从数据库恢复已保存的代理配置
  function restore(): void {
    try {
      const enabledVal = getProxySetting(storage.db, 'enabled');
      if (enabledVal !== undefined) proxyPool.enabled = enabledVal === '1';
      const mpVal = getProxySetting(storage.db, 'max_parallel');
      if (mpVal !== undefined) proxyPool.maxParallel = Number(mpVal) || 5;
      const maVal = getProxySetting(storage.db, 'max_active');
      if (maVal !== undefined) proxyPool.maxActive = Number(maVal) || 10;
      const psVal = getProxySetting(storage.db, 'pick_strategy');
      if (psVal !== undefined) proxyPool.setPickStrategy(psVal);
      const rifVal = getProxySetting(storage.db, 'refresh_interval_ms');
      if (rifVal !== undefined) proxyPool.refreshIntervalMs = Number(rifVal) || 86400000;
      const arVal = getProxySetting(storage.db, 'auto_refresh');
      if (arVal !== undefined) proxyPool.autoRefresh = arVal === '1';
      const pifVal = getProxySetting(storage.db, 'ping_interval_ms');
      if (pifVal !== undefined) proxyPool.pingIntervalMs = Number(pifVal) || 600000;
      const mprVal = getProxySetting(storage.db, 'max_proxy_retries');
      if (mprVal !== undefined) proxyPool.maxProxyRetries = Number(mprVal) || 3;
      const pdVal = getProxySetting(storage.db, 'ping_degraded_threshold');
      if (pdVal !== undefined) proxyPool.thresholds.pingDegraded = Number(pdVal) || 3;
      const puVal = getProxySetting(storage.db, 'ping_unhealthy_threshold');
      if (puVal !== undefined) proxyPool.thresholds.pingUnhealthy = Number(puVal) || 6;
      const prVal = getProxySetting(storage.db, 'ping_remove_threshold');
      if (prVal !== undefined) proxyPool.thresholds.pingRemove = Number(prVal) || 9;
      const sfrVal = getProxySetting(storage.db, 'subscription_fail_remove_threshold');
      if (sfrVal !== undefined) proxyPool.thresholds.subscriptionFailRemove = Number(sfrVal) || 5;
      const rows = listProxyEndpoints(storage.db);
      for (const r of rows) proxyPool.endpoints.push({
        id: r.id, host: r.host, port: r.port, protocol: r.protocol,
        healthy: !!r.healthy, latency: r.latency, lastCheck: r.last_check,
        lastSuccessAt: r.last_success_at ?? 0, pingFailCount: r.ping_fail_count ?? 0,
        failCount: r.fail_count, priority: r.priority ?? 100, active: !!r.active,
        upstreamSubscription: r.upstream_subscription ?? null,
        ...(r.username ? { username: r.username } : {}),
        ...(r.password ? { password: r.password } : {}),
      });
      // 端点加载完成后重新应用上限，裁剪超限的激活节点（经 setter 触发裁剪；用局部变量避免自赋值写法）
      const currentMaxActive = proxyPool.maxActive;
      proxyPool.maxActive = currentMaxActive;
      const subs = listProxySubscriptions(storage.db);
      for (const s of subs) {
        proxyPool.addSubscription(s.url, s.id ?? undefined);
        const sub = proxyPool.subscriptions.find(x => x.url === s.url);
        if (sub) {
          if (s.id) sub.id = s.id;
          sub.failCount = s.fail_count ?? 0;
          sub.lastRefreshAt = s.last_refresh_at ?? 0;
          sub.lastError = s.last_error ?? null;
          sub.status = (s.status ?? 'active') as typeof sub.status;
          sub.removedAt = s.removed_at ?? null;
        }
      }
      for (const e of proxyPool.endpoints) {
        if (e.upstreamSubscription) {
          const sub = proxyPool.subscriptions.find(x => x.url === e.upstreamSubscription || x.id === e.upstreamSubscription);
          if (sub) e.upstreamSubscription = sub.id;
        }
      }
      // 一次性迁移：旧 proxy.json → 数据库
      try {
        const proxyFile = join(process.cwd(), 'data', 'proxy.json');
        if (proxyPool.endpoints.length === 0 && proxyPool.subscriptions.length === 0 && existsSync(proxyFile)) {
          const saved = JSON.parse(readFileSync(proxyFile, 'utf8'));
          if (saved && typeof saved === 'object') {
            if (Array.isArray(saved.endpoints)) for (const e of saved.endpoints) proxyPool.endpoints.push(e);
            if (Array.isArray(saved.subscriptions)) for (const u of saved.subscriptions) proxyPool.addSubscription(typeof u === 'string' ? u : (u?.url ?? String(u)));
            else if (saved.subscriptionUrl) proxyPool.addSubscription(saved.subscriptionUrl);
            if (saved.enabled !== undefined) proxyPool.enabled = !!saved.enabled;
            save();
          }
        }
      } catch (e) { logSwallowed('proxy-state.ts', e); }
    } catch (e) { logSwallowed('proxy-state.ts', e); }
  }

  restore();
  return { proxyPool, effective, ensurePending, setPending, hasPending, applyPending, save, log };
}
