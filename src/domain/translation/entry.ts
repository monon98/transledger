/**
 * 翻译领域：翻译条目、翻译结果与术语表相关的核心类型定义。
 * 本模块仅定义纯数据结构，不包含业务逻辑。
 */

/** 翻译条目的类型分类。 */
export type EntryKind =
  | 'normal' | 'placeholder' | 'code' | 'short' | 'long'
  | 'adult' | 'abnormal' | 'term' | 'number';

/** 待翻译的单条文本条目。 */
export interface Entry {
  /** 条目唯一标识。 */
  id: string;
  /** 原文文本。 */
  source: string;
  /** 条目分类。 */
  kind: EntryKind;
  /** 原文哈希，用于增量/去重。 */
  hash: string;
}

/** 单条翻译的执行结果。 */
export interface TranslationResult {
  /** 对应的条目 id。 */
  entryId: string;
  /** 翻译后的目标文本。 */
  target: string;
  /** 翻译通道：普通/术语表/固定译文。 */
  channel: 'plain' | 'glossary' | 'fixed';
  /** 尝试次数。 */
  attempts: number;
  /** 执行翻译的节点 id。 */
  nodeId: string;
  /** 耗时（毫秒）。 */
  durationMs: number;
  /** 是否成功。 */
  ok: boolean;
  /** 失败原因（失败时存在）。 */
  error?: string;
}

/** 术语表条目。 */
export interface GlossaryTerm {
  /** 术语原文。 */
  term: string;
  /** 术语类型：保留英文/固定译文/候选。 */
  type: 'keep_english' | 'fixed' | 'candidate';
  /** 固定译文（type=fixed 时使用）。 */
  fixedRendering?: string;
  /** 作用域：任务/档案/全局。 */
  scope: 'task' | 'profile' | 'global';
}
