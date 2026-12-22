/**
 * 应用层：代理订阅文本解析（纯函数）。
 * 支持 Clash YAML / HTTP / SOCKS5 URI 列表与 base64 订阅；不持有代理池运行状态。
 */

import { parse } from 'yaml';
import { ClashYamlSchema, type ClashYaml } from '../../domain/translation/api-schemas.js';

export interface ParsedProxyEntry {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  username?: string;
  password?: string;
}

export interface ParsedSubscription {
  entries: ParsedProxyEntry[];
  unsupported: Record<string, number>;
  invalid: number;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeSubscriptionContent(rawText: string): string {
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) return text;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16 || compact.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return text;
  const body = compact.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = body + '='.repeat((4 - (body.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!decoded || decoded.includes('\uFFFD')) return text;
    if (/proxies\s*:/i.test(decoded) || /[a-z][a-z0-9+.-]*:\/\//i.test(decoded)) return decoded;
  } catch {
    // 不是 base64 订阅，继续按原文解析
  }
  return text;
}

function parseProxyUri(line: string): { entry?: ParsedProxyEntry; unsupported?: string; invalid?: true } {
  const hashIdx = line.indexOf('#');
  const namePart = hashIdx >= 0 ? line.slice(hashIdx + 1) : '';
  const main = hashIdx >= 0 ? line.slice(0, hashIdx) : line;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(main);
  if (!schemeMatch) return { invalid: true };
  const scheme = (schemeMatch[1] ?? '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'socks5' && scheme !== 'socks') return { unsupported: scheme };
  const rest = main.slice(schemeMatch[0].length);
  const atIdx = rest.lastIndexOf('@');
  const authority = (atIdx >= 0 ? rest.slice(atIdx + 1) : rest).split(/[/?]/)[0] ?? '';
  const userinfo = atIdx >= 0 ? rest.slice(0, atIdx) : '';
  const hostMatch = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!hostMatch) return { invalid: true };
  const host = hostMatch[1] ?? '';
  const port = hostMatch[2] ? Number(hostMatch[2]) : NaN;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { invalid: true };
  const colonIdx = userinfo.indexOf(':');
  const rawUser = colonIdx >= 0 ? userinfo.slice(0, colonIdx) : userinfo;
  const rawPass = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : '';
  const username = rawUser ? safeDecodeUriComponent(rawUser) : undefined;
  const password = rawPass ? safeDecodeUriComponent(rawPass) : undefined;
  const name = namePart ? safeDecodeUriComponent(namePart) : '';
  const entry: ParsedProxyEntry = {
    id: name || `${host}:${port}`,
    host,
    port,
    protocol: scheme === 'http' ? 'http' : 'socks5',
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
  return { entry };
}

export function parseSubscriptionContent(rawText: string): ParsedSubscription {
  const text = decodeSubscriptionContent(rawText);
  if (!text) throw new Error('订阅内容为空');
  const entries: ParsedProxyEntry[] = [];
  const unsupported: Record<string, number> = {};
  let invalid = 0;
  let parsedYaml: unknown;
  let yamlError: unknown = null;
  try {
    parsedYaml = parse(text);
  } catch (e) {
    yamlError = e;
  }
  if (parsedYaml && typeof parsedYaml === 'object' && !Array.isArray(parsedYaml)) {
    const parsed = ClashYamlSchema.safeParse(parsedYaml);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue && issue.path.length > 0 ? `（字段 ${issue.path.map(String).join('.')}）` : '';
      throw new Error(`Clash YAML 解析失败${field}：${issue?.message ?? '字段格式不正确'}`);
    }
    const doc = parsed.data as ClashYaml;
    if (!Array.isArray(doc.proxies)) {
      throw new Error('订阅内容未找到 proxies 列表（需要 Clash YAML 或节点 URI 列表）');
    }
    for (const p of doc.proxies) {
      if (!p) {
        invalid++;
        continue;
      }
      const type = p.type?.trim().toLowerCase();
      if (type && type !== 'http' && type !== 'socks5') {
        unsupported[type] = (unsupported[type] ?? 0) + 1;
        continue;
      }
      const host = String(p.server ?? '').trim();
      const port = Number(p.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        invalid++;
        continue;
      }
      const username = p.username != null && String(p.username) !== '' ? String(p.username) : undefined;
      const password = p.password != null && String(p.password) !== '' ? String(p.password) : undefined;
      const rawName = p.name != null ? String(p.name) : '';
      entries.push({
        id: rawName || `${host}:${port}`,
        host,
        port,
        protocol: type === 'socks5' ? 'socks5' : 'http',
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
      });
    }
  } else {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    for (const line of lines) {
      const result = parseProxyUri(line);
      if (result.entry) entries.push(result.entry);
      else if (result.unsupported) unsupported[result.unsupported] = (unsupported[result.unsupported] ?? 0) + 1;
      else invalid++;
    }
  }
  if (entries.length === 0) {
    const unsupportedText = Object.entries(unsupported)
      .filter(([, count]) => count > 0)
      .map(([protocol, count]) => `${protocol}×${count}`)
      .join('、');
    if (unsupportedText) {
      throw new Error(`订阅格式可识别，但当前代理池仅支持 http/socks5，检测到不支持的协议：${unsupportedText}`);
    }
    if (invalid > 0) throw new Error(`订阅内容未包含可用的 http/socks5 节点（${invalid} 条无效）`);
    if (yamlError) throw new Error('订阅内容格式无法识别：需要 Clash YAML 或节点 URI 列表');
    throw new Error('订阅中没有可用的 http/socks5 节点');
  }
  return { entries, unsupported, invalid };
}
