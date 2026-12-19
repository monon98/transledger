/**
 * 领域层：外部 API 响应的 Zod 架构定义。
 * 用于在边界处安全地解析和验证外部数据，替代强制类型转换。
 */

import { z } from 'zod';

/** 可空字符串：number 经 String() 归一，null 保持 null（transform 必须在 nullable 之前应用）。 */
const nullableString = z.union([z.string(), z.number(), z.null()]).transform(v => (v == null ? null : String(v)));
/** 可空数值：number.d.ts 兼容 sqlite 数值列。 */
const nullableNumber = z.union([z.string(), z.number(), z.null()]).transform(v => (v == null ? null : Number(v)));

/** 统一词条状态枚举（snake_case，与前端 CSS 类名、status-* 约定一致） */
export const ENTRY_STATES = [
  'untranslated',     // 从未译成功（待首次翻译）
  'translated',       // 首次翻译成功（或导入/复用带入、人工应用，门禁通过）
  'needs_retranslate',// 有译文但被设为需重译（人工/术语变更/门禁未过）
  'retranslated',     // 待选择：全部翻译节点串行遍历仍未过门禁，候选版本保留在 entry_versions 待用户选择（首译/重译同一终态；导出按未采纳用源文）
  'no_translation',   // 系统确定性判定无需翻译：纯数字/纯代码/命令词（规则注册表，导入时分类）
  'kept_original',    // 主动保留原文：keep 术语命中或人工「不翻译」决定不译（target=原文，可人工设为需重译）
  'failed',           // 翻译节点/传输失败（可经 retry-failed 重试）
] as const;

type EntryState = typeof ENTRY_STATES[number];

/**
 * 阿里翻译 API 响应架构
 */
export const AlibabaTranslateResponseSchema = z.object({
  translatedText: z.string().optional(),
  translation: z.string().optional(),
  result: z.string().optional(),
  responseData: z.object({
    translatedText: z.string().optional(),
  }).optional(),
}).passthrough();

export type AlibabaTranslateResponse = z.infer<typeof AlibabaTranslateResponseSchema>;

/**
 * Lara 翻译 API 响应架构
 */
export const LaraTranslateResponseSchema = z.object({
  translation: z.string().optional(),
  translatedText: z.string().optional(),
  result: z.string().optional(),
  responseData: z.object({
    translatedText: z.string().optional(),
  }).optional(),
}).passthrough();

export type LaraTranslateResponse = z.infer<typeof LaraTranslateResponseSchema>;

/**
 * Lingvanex 翻译 API 响应架构
 */
export const LingvanexTranslateResponseSchema = z.object({
  result: z.string().optional(),
  translatedText: z.string().optional(),
  translation: z.string().optional(),
  responseData: z.object({
    translatedText: z.string().optional(),
  }).optional(),
}).passthrough();

export type LingvanexTranslateResponse = z.infer<typeof LingvanexTranslateResponseSchema>;

/**
 * MyMemory 翻译 API 响应架构
 */
export const MyMemoryTranslateResponseSchema = z.object({
  responseData: z.object({
    translatedText: z.string().optional(),
  }).optional(),
  translatedText: z.string().optional(),
  translation: z.string().optional(),
  result: z.string().optional(),
}).passthrough();

export type MyMemoryTranslateResponse = z.infer<typeof MyMemoryTranslateResponseSchema>;

/**
 * Bing 翻译配置解析架构
 */
export const BingConfigParamsSchema = z.tuple([z.string(), z.string()]);

type BingConfigParams = z.infer<typeof BingConfigParamsSchema>;

/**
 * 代理池 YAML 解析架构
 */
const ClashOptionalText = z
  .union([z.string(), z.number(), z.boolean()])
  .nullish()
  .transform((v) => (v == null ? undefined : String(v)));

export const ClashProxySchema = z.object({
  server: z.union([z.string(), z.number()]).transform((v) => String(v)),
  port: z.number().or(z.string().transform(Number)),
  // 订阅里常混有 vless/vmess/trojan/ss/hysteria2 等协议；保留原始字符串，
  // 由导入器只接收 http/socks5，避免单个不支持条目导致整份订阅解析失败。
  // 部分订阅会把用户名/密码写成数字，type 大小写也不统一；这里统一转成
  // 字符串/小写，避免 YAML 字段类型或大小写差异让整份订阅解析失败。
  type: ClashOptionalText.transform((v) => v?.trim().toLowerCase() || undefined),
  name: ClashOptionalText,
  username: ClashOptionalText,
  password: ClashOptionalText,
});

export const ClashYamlSchema = z.object({
  proxies: z.array(ClashProxySchema).optional(),
}).passthrough();

type ClashProxy = z.infer<typeof ClashProxySchema>;
export type ClashYaml = z.infer<typeof ClashYamlSchema>;

/**
 * 数据库代理端点行架构
 */
export const ProxyEndpointRowSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  host: z.union([z.string(), z.number()]).transform(String),
  port: z.union([z.string(), z.number()]).transform(Number),
  protocol: z.union([z.literal('http'), z.literal('socks5'), z.string()]).transform(v => v === 'socks5' ? 'socks5' : 'http'),
  healthy: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)),
}).passthrough();

export type ProxyEndpointRow = z.infer<typeof ProxyEndpointRowSchema>;

/**
 * 数据库代理设置行架构
 */
export const ProxySettingRowSchema = z.object({
  value: z.union([z.string(), z.number()]).optional(),
}).passthrough();

export type ProxySettingRow = z.infer<typeof ProxySettingRowSchema>;

/**
 * Google 免费翻译 API 响应架构
 * 格式：[[["translated","original",...],...], null, "en", ...]
 * 仅校验首元素为段数组，其余顶层字段（源语言码、计数、扩展数组等）放宽为 unknown；
 * 实测段元素含 int（下标4）与数组（下标7/8），内层同样放宽为 unknown，提取仅用 seg[0]。
 */
const GoogleFreeSegmentsSchema = z.array(z.union([z.array(z.unknown()), z.null()])).nullable();
export const GoogleFreeTranslateResponseSchema = z.tuple([GoogleFreeSegmentsSchema]).rest(z.unknown()).optional();

export type GoogleFreeTranslateResponse = z.infer<typeof GoogleFreeTranslateResponseSchema>;

/**
 * Google 内部 translateHtml 响应架构
 * 多种可能结构，使用宽松解析
 */
export const GoogleInternalTranslateResponseSchema = z.unknown();

export type GoogleInternalTranslateResponse = z.infer<typeof GoogleInternalTranslateResponseSchema>;

/**
 * Bing ttranslatev3 响应架构
 */
export const BingTranslateResponseSchema = z.array(
  z.object({
    translations: z.array(
      z.object({
        text: z.string().optional(),
      })
    ).optional(),
  }).passthrough()
).optional();

export type BingTranslateResponse = z.infer<typeof BingTranslateResponseSchema>;

/**
 * 数据库 ledger 行架构
 */
export const LedgerRowSchema = z.object({
  task_id: z.union([z.string(), z.number()]).transform(String),
  idx: z.union([z.string(), z.number()]).transform(Number),
  source_hash: z.union([z.string(), z.number()]).transform(String),
  source: nullableString.optional(),
  target: nullableString.optional(),
  origin: nullableString.optional(),
  node_id: nullableString.optional(),
  attempts: z.union([z.string(), z.number()]).transform(Number).default(0),
  error: nullableString.optional(),
  duration_ms: nullableNumber.optional(),
  state: z.enum(ENTRY_STATES).default('untranslated'),
  state_reason: nullableString.optional(),
  created_at: z.union([z.string(), z.number()]).transform(Number).optional(),
}).passthrough();

export type LedgerRow = z.infer<typeof LedgerRowSchema>;

/**
 * 数据库 queue 行架构
 */
export const QueueRowSchema = z.object({
  task_id: z.union([z.string(), z.number()]).transform(String),
  idx: z.union([z.string(), z.number()]).transform(Number),
  source_hash: z.union([z.string(), z.number()]).transform(String),
  status: z.enum(['pending', 'claimed']),
  preferred_node: nullableString.optional(),
  priority: z.union([z.string(), z.number()]).transform(Number).default(0),
  avoid_node: nullableString.optional(),
  failed_source: nullableString.optional(),
}).passthrough();

type QueueRow = z.infer<typeof QueueRowSchema>;

/**
 * 数据库 entry_versions 行架构
 */
export const EntryVersionRowSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(Number),
  task_id: z.union([z.string(), z.number()]).transform(String),
  idx: z.union([z.string(), z.number()]).transform(Number),
  target: nullableString.optional(),
  node_id: nullableString.optional(),
  selected: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)).optional(),
  created_at: z.union([z.string(), z.number()]).transform(Number).optional(),
}).passthrough();

type EntryVersionRow = z.infer<typeof EntryVersionRowSchema>;

/**
 * 数据库 glossary 行架构
 */
export const GlossaryRowSchema = z.object({
  term: z.union([z.string(), z.number()]).transform(String),
  kind: z.union([z.string(), z.number()]).transform(String),
  target: nullableString.optional(),
  task_id: z.union([z.string(), z.number()]).transform(String),
  retranslate: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)).optional(),
  count: z.union([z.string(), z.number()]).transform(Number).optional(),
  source: z.union([z.string(), z.number()]).transform(String).optional(),
  normalized_key: nullableString.optional(),
  cluster_id: nullableString.optional(),
  target_source: z.union([z.string(), z.number()]).transform(String).optional(),
  target_node_id: nullableString.optional(),
  reviewed_at: z.union([z.string(), z.number()]).transform(Number).nullable().optional(),
  created_at: z.union([z.string(), z.number()]).transform(Number).optional(),
}).passthrough();

type GlossaryRow = z.infer<typeof GlossaryRowSchema>;

/**
 * 数据库 nodes 行架构
 */
export const NodeRowSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  type: z.union([z.string(), z.number()]).transform(String),
  enabled: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)),
  priority: z.union([z.string(), z.number()]).transform(Number).default(0),
  max_chars: z.union([z.string(), z.number()]).transform(Number).default(0),
  batch: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)),
  adult: z.union([z.boolean(), z.number()]).transform(v => Boolean(v)),
  max_concurrent: z.union([z.string(), z.number()]).transform(Number).default(5),
  failure_count: z.union([z.string(), z.number()]).transform(Number).default(0),
}).passthrough();

type NodeRow = z.infer<typeof NodeRowSchema>;

/**
 * 数据库 tasks 行架构
 */
export const TaskRowSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  profile: z.union([z.string(), z.number()]).transform(String),
  status: z.union([z.string(), z.number()]).transform(String),
  name: nullableString.optional(),
  display_name: nullableString.optional(),
  created_at: z.union([z.string(), z.number()]).transform(Number),
  updated_at: z.union([z.string(), z.number()]).transform(Number),
}).passthrough();

type TaskRow = z.infer<typeof TaskRowSchema>;

/** PRAGMA table_info 行架构（迁移期列探测，宽松解析）。 */
export const PragmaTableInfoRowSchema = z.object({
  name: z.union([z.string(), z.number()]).transform(String).optional(),
  notnull: z.union([z.string(), z.number()]).transform(Number).optional(),
}).passthrough();

type PragmaTableInfoRow = z.infer<typeof PragmaTableInfoRowSchema>;
