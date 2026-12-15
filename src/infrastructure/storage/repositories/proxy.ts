import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll } from '../statement-cache.js';

export const PROXY_ENDPOINT_COLUMNS = 'id, host, port, protocol, healthy, latency, last_check, fail_count, active, upstream_subscription, ping_fail_count, priority, last_success_at, username, password';
export const PROXY_SUBSCRIPTION_COLUMNS = 'id, url, fail_count, last_refresh_at, last_error, status, removed_at';

type SqlVal = string | number | null;

export interface ProxyEndpointRow {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  healthy: number;
  latency: number;
  last_check: number;
  last_success_at?: number;
  ping_fail_count?: number;
  fail_count: number;
  priority?: number;
  active: number;
  upstream_subscription?: string | null;
  username?: string | null;
  password?: string | null;
  [key: string]: unknown;
}

export interface ProxySubscriptionRow {
  id?: string;
  url: string;
  fail_count?: number;
  last_refresh_at?: number;
  last_error?: string | null;
  status?: 'active' | 'failing' | 'removed' | 'failed';
  removed_at?: number | null;
  [key: string]: unknown;
}

export function clearProxyTables(db: DatabaseSync): void {
  db.exec('DELETE FROM proxy_endpoints; DELETE FROM proxy_subscriptions; DELETE FROM proxy_settings;');
}

export function insertProxyEndpoint(db: DatabaseSync, e: {
  id: string;
  host: string;
  port: number;
  protocol: string;
  healthy: number;
  latency: number;
  lastCheck: number;
  failCount: number;
  active: number;
  upstreamSubscription: string | null;
  pingFailCount: number;
  priority: number;
  lastSuccessAt: number;
  username?: string | null;
  password?: string | null;
}): void {
  cachedPrepare(db, 'INSERT INTO proxy_endpoints (id,host,port,protocol,healthy,latency,last_check,fail_count,active,upstream_subscription,ping_fail_count,priority,last_success_at,username,password) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(e.id, e.host, e.port, e.protocol, e.healthy, e.latency, e.lastCheck, e.failCount, e.active, e.upstreamSubscription, e.pingFailCount, e.priority, e.lastSuccessAt, e.username ?? null, e.password ?? null);
}

export function insertProxySubscription(db: DatabaseSync, s: {
  id: string;
  url: string;
  failCount: number;
  lastRefreshAt: number;
  lastError: string | null;
  status: string;
  removedAt: number | null;
}): void {
  cachedPrepare(db, 'INSERT INTO proxy_subscriptions (id,url,fail_count,last_refresh_at,last_error,status,removed_at) VALUES (?,?,?,?,?,?,?)')
    .run(s.id, s.url, s.failCount, s.lastRefreshAt, s.lastError, s.status, s.removedAt);
}

export function listProxyEndpoints(db: DatabaseSync): ProxyEndpointRow[] {
  return cachedAll<ProxyEndpointRow>(db, `SELECT ${PROXY_ENDPOINT_COLUMNS} FROM proxy_endpoints`);
}

export function listProxySubscriptions(db: DatabaseSync): ProxySubscriptionRow[] {
  return cachedAll<ProxySubscriptionRow>(db, `SELECT ${PROXY_SUBSCRIPTION_COLUMNS} FROM proxy_subscriptions`);
}
