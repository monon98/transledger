/**
 * 应用层：运行级术语快照的派生数据（术语门禁索引、QA 语义检查索引与选项、批术语、keep 术语）。
 *
 * 设计：术语快照按 5s TTL 重查，但术语内容（term/kind/translation 及顺序）未变时调用方复用同一
 * GlossarySnapshot（只刷新 at），派生索引只在术语变化时重建一次；同一快照内所有条目、所有批次
 * 共享这些不可变结构，避免逐条重建索引（术语表 500 条时两项索引构建合计约 10ms）。
 */
import { buildTermGateIndex, type TermEntry, type TermGateIndex } from '../term/term-service.js';
import { allowedResidueWordsFromTerms, buildSemanticCheckIndex, type SemanticCheckIndex, type SemanticCheckOptions } from '../quality/qa-gate.js';

/** 批术语（认领组批时判断条目是否命中术语、以及发送前占位替换用）。 */
export interface GlossaryBatchTerm { term: string; kind: 'keep' | 'fixed'; translation: string; }

/** 术语快照及其派生数据（at/terms 来自本次读取；派生结构与 terms 绑定）。 */
export interface GlossarySnapshot {
  at: number;
  terms: TermEntry[];
  batchTerms: GlossaryBatchTerm[];
  keepTerms: string[];
  /** 术语门禁预计算索引（与 terms 绑定）。 */
  gateIndex: TermGateIndex;
  /** QA 语义检查选项（fixedTerms/coverageTerms/allowedResidueWords）。 */
  qaOptions: SemanticCheckOptions;
  /** QA 语义检查预计算索引（与 qaOptions 绑定，作为 semanticChecks 第五个参数传入）。 */
  qaIndex: SemanticCheckIndex;
}

/** 两份术语列表是否逐项相同（含顺序）：term/kind/translation 全等才可复用上一快照的派生索引。 */
export function sameGlossaryTerms(a: readonly TermEntry[], b: readonly TermEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (x.term !== y.term || x.kind !== y.kind || x.translation !== y.translation) return false;
  }
  return true;
}

/** 构建术语快照派生数据：门禁索引与 QA 索引各建一次（判据与旧路径一致，仅提前计算）。 */
export function buildGlossarySnapshot(terms: TermEntry[], at: number): GlossarySnapshot {
  const qaOptions: SemanticCheckOptions = {
    fixedTerms: Object.fromEntries(terms.filter((x) => x.kind === 'fixed' && x.translation).map((x) => [x.term, [x.translation]])),
    coverageTerms: terms.filter((x) => x.kind === 'keep' || x.kind === 'fixed').map((x) => x.term),
    allowedResidueWords: allowedResidueWordsFromTerms(terms),
  };
  return {
    at,
    terms,
    batchTerms: terms.map((t) => ({ term: t.term, kind: t.kind, translation: t.translation })),
    keepTerms: terms.filter((t) => t.kind === 'keep' && t.term).map((t) => t.term),
    gateIndex: buildTermGateIndex(terms),
    qaOptions,
    qaIndex: buildSemanticCheckIndex(qaOptions),
  };
}
