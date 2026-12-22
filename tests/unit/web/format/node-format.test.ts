import { describe, expect, it } from 'vitest';
import {
  nodeCapabilityText,
  nodeCooldownText,
  nodeFailureText,
  nodeMaxCharsText,
  nodeStateLabel,
  nodeTypeLabel,
  nodeTypeTone,
  normalizeNodeRow,
  normalizeNodeRows,
  readEntryConcurrency,
  sortNodeRows,
  validateEntryConcurrencyDraft,
  visibleNodeRows,
  type NodeViewRow,
} from '../../../../web/src/format/node-format.js';
import { extractApiErrorDetail, formatApiError } from '../../../../web/src/api-error.js';

function rawNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'google-free',
    type: 'free',
    enabled: 1,
    priority: 10,
    max_chars: 2500,
    max_concurrent: 3,
    batch: 1,
    adult: 0,
    failure_count: 0,
    last_failure_type: null,
    circuit: 'CLOSED',
    cooldown_until: 0,
    ...overrides,
  };
}

function view(overrides: Partial<NodeViewRow> = {}): NodeViewRow {
  const normalized = normalizeNodeRow(rawNode());
  if (!normalized) throw new Error('fixture invalid');
  return { ...normalized, ...overrides };
}

describe('翻译节点响应规范化', () => {
  it('把数值标志位转为布尔并保留后端失败与熔断字段', () => {
    expect(normalizeNodeRow(rawNode({ failure_count: 2, last_failure_type: 'rate_limited', circuit: 'OPEN', cooldown_until: 12345 }))).toEqual({
      id: 'google-free',
      type: 'free',
      enabled: true,
      priority: 10,
      maxChars: 2500,
      maxConcurrent: 3,
      batch: true,
      adult: false,
      failureCount: 2,
      lastFailureType: 'rate_limited',
      circuit: 'OPEN',
      cooldownUntil: 12345,
    });
  });

  it('拒绝缺少 id/type 或非对象的行，不把坏数据误显示为禁用', () => {
    for (const bad of [null, undefined, [], 'node', 1, rawNode({ id: '' }), rawNode({ id: '   ' }), rawNode({ id: 5 }), rawNode({ type: '' }), rawNode({ type: null })]) {
      expect(normalizeNodeRow(bad)).toBeNull();
    }
    expect(normalizeNodeRows({})).toBeNull();
    expect(normalizeNodeRows([rawNode(), { id: 'broken' }])).toBeNull();
    expect(normalizeNodeRows([rawNode(), rawNode({ id: 'b', type: 'paid', enabled: 0 })])).toHaveLength(2);
  });
});

describe('节点展示文案与排序', () => {
  it('类型以中文展示并区分已知与未识别类型', () => {
    expect(nodeTypeLabel('free')).toBe('免费');
    expect(nodeTypeLabel('paid')).toBe('付费');
    expect(nodeTypeLabel('local')).toBe('本地');
    expect(nodeTypeLabel('future')).toBe('未识别');
    expect(nodeTypeLabel('')).toBe('未识别');
    expect(nodeTypeTone('future')).toBe('unknown');
    expect(nodeTypeTone('local')).toBe('local');
    expect(nodeStateLabel(true)).toBe('已启用');
    expect(nodeStateLabel(false)).toBe('已禁用');
  });

  it('排序按优先级降序、ID 升序，不修改输入数组', () => {
    const input = [view({ id: 'z', priority: 1 }), view({ id: 'b', priority: 20 }), view({ id: 'a', priority: 20 })];
    const sorted = sortNodeRows(input);
    expect(sorted.map((row) => row.id)).toEqual(['a', 'b', 'z']);
    expect(input.map((row) => row.id)).toEqual(['z', 'b', 'a']);
  });

  it('默认仅显示已启用的免费节点，勾选后显示全部', () => {
    const rows = [
      view({ id: 'disabled', enabled: false, priority: 100 }),
      view({ id: 'free', enabled: true, priority: 10 }),
      view({ id: 'paid', type: 'paid', enabled: true, priority: 50 }),
      view({ id: 'local', type: 'local', enabled: true, priority: 60 }),
      view({ id: 'unknown', type: 'future', enabled: true, priority: 70 }),
    ];
    expect(visibleNodeRows(rows, false).map((row) => row.id)).toEqual(['free']);
    expect(visibleNodeRows(rows, true).map((row) => row.id)).toEqual(['disabled', 'unknown', 'local', 'paid', 'free']);
  });

  it('失败次数、冷却与能力给出可读说明', () => {
    expect(nodeFailureText(view())).toBe('—');
    expect(nodeFailureText(view({ failureCount: 2, lastFailureType: 'rate_limited' }))).toBe('限流 · 失败 2 次');
    expect(nodeFailureText(view({ failureCount: 1, lastFailureType: '' }))).toBe('未知错误 · 失败 1 次');
    expect(nodeCooldownText(view({ cooldownUntil: 10000 }), 1000)).toBe('冷却中，约 1 分钟后恢复调度');
    expect(nodeCooldownText(view({ cooldownUntil: 120000 }), 1000)).toBe('冷却中，约 2 分钟后恢复调度');
    expect(nodeCooldownText(view({ cooldownUntil: 1000 }), 1000)).toBe('');
    expect(nodeMaxCharsText(view({ maxChars: null }))).toBe('—');
    expect(nodeMaxCharsText(view({ maxChars: 0 }))).toBe('0');
    expect(nodeCapabilityText(true)).toBe('支持');
    expect(nodeCapabilityText(false)).toBe('不支持');
  });
});

describe('全局并发草稿校验', () => {
  it('接受去空白后的 1–200 十进制整数并规范化', () => {
    expect(validateEntryConcurrencyDraft('5')).toEqual({ ok: true, value: 5 });
    expect(validateEntryConcurrencyDraft(' 001 ')).toEqual({ ok: true, value: 1 });
    expect(validateEntryConcurrencyDraft('200')).toEqual({ ok: true, value: 200 });
  });

  it('拒绝空值、越界、小数、负数和指数形式', () => {
    for (const draft of ['', ' ', '0', '201', '-1', '1.5', '1e2', '5x', 'Infinity', 'NaN', '+5', '0x10']) {
      expect(validateEntryConcurrencyDraft(draft), draft).toEqual({ ok: false, error: '全局并发数必须是 1–200 的整数' });
    }
  });

  it('只读取合法范围的数字响应值', () => {
    expect(readEntryConcurrency({ value: 5 })).toBe(5);
    expect(readEntryConcurrency({ value: 200 })).toBe(200);
    for (const payload of [null, 5, [], {}, { value: '5' }, { value: 0 }, { value: 201 }, { value: 1.5 }]) {
      expect(readEntryConcurrency(payload)).toBeNull();
    }
  });
});

describe('API 错误详情', () => {
  it('优先读取 Fastify 的具体 message，其次读取业务 error', () => {
    expect(extractApiErrorDetail({ statusCode: 400, error: 'Bad Request', message: 'body must have required property value' })).toBe('body must have required property value');
    expect(extractApiErrorDetail({ error: 'priority must be a safe integer' })).toBe('priority must be a safe integer');
    expect(extractApiErrorDetail(' plain error\n text ')).toBe('plain error text');
    expect(extractApiErrorDetail({})).toBe('');
    expect(extractApiErrorDetail(null)).toBe('');
  });

  it('保留状态前缀并附带详情，过长内容截断', () => {
    expect(formatApiError(400, 'Bad Request', { error: 'unknown field: x' })).toBe('400 Bad Request：unknown field: x');
    expect(formatApiError(500, '', { error: 'failed' })).toBe('500 请求失败：failed');
    expect(formatApiError(400, 'Bad Request', {})).toBe('400 Bad Request');
    expect(extractApiErrorDetail('x'.repeat(300))).toHaveLength(240);
  });
});
