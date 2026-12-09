/**
 * 应用层：术语归一化服务 —— 整合提取、归一化、聚类为统一管线。
 */

import { extractCandidateTerms, extractCandidateTermFrequencies, filterCandidateTermsByFrequency, collectLowercaseWordSet, type CandidateTerm } from './candidate-extractor.js';
import { normalizeTermKey, normalizeVariants, areNormalizedEqual } from '../../domain/term/normalize.js';
import { clusterCandidateTerms, clusterOnlyExtraction, type ClusteredTerm } from '../../domain/term/cluster.js';

/** 聚类配置（processTerms / processTermsFromFrequencies 共用）。 */
export type TermClusterConfig = { maxEditDistance?: number; minJaccard?: number; minTokenOverlap?: number; minFuzzyLength?: number; dbscanEps?: number; dbscanMinPts?: number; enableDbscan?: boolean; canonicalStrategy?: 'shortest' | 'mostFrequent' | 'longest' };

/**
 * 分片聚合用：收集未过滤的候选频次（不应用阈值）。
 * 调用方对全量文本分片逐片调用此函数并按术语归并 count，最后用 processTermsFromFrequencies 收尾。
 */
export function collectCandidateFrequencies(texts: string[]): CandidateTerm[] {
  return extractCandidateTermFrequencies(texts);
}

/**
 * 分片聚合用：收集本片文本中出现过全小写形式的单词（缓存）。
 * 调用方跨片并集后传入 processTermsFromFrequencies，排除既大写开头又出现过全小写的词。
 */
export function collectLowercaseWords(texts: string[]): Set<string> {
  return collectLowercaseWordSet(texts);
}

export interface NormalizedCandidate extends CandidateTerm {
  /** 归一化键。 */
  normalizedKey: string;
  /** 所属簇 ID。 */
  clusterId: string;
  /** 簇内变体。 */
  variants: string[];
}

/**
 * 完整的术语处理管线：提取 → 归一化 → 去重 → 聚类。
 *
 * @param texts 输入文本列表。
 * @param minCount 最小出现次数。0 或未传入时使用自适应策略。
 * @param clusterConfig 聚类配置。
 * @returns 归一化+聚类后的术语列表。
 */
export function processTerms(
  texts: string[],
  minCount = 0,
  clusterConfig?: TermClusterConfig,
): NormalizedCandidate[] {
  // 1. 提取候选术语（全量一次性）
  const raw = extractCandidateTerms(texts, minCount);
  return normalizeAndCluster(raw, clusterConfig);
}

/**
 * 归一化去重 + 聚类（processTerms 管线的后半段，processTermsFromFrequencies 共用）。
 */
function normalizeAndCluster(raw: CandidateTerm[], clusterConfig?: TermClusterConfig): NormalizedCandidate[] {
  // 2. 归一化去重：相同 normalizedKey 的术语合并
  const byKey = new Map<string, NormalizedCandidate>();
  for (const c of raw) {
    const key = normalizeTermKey(c.term);
    const existing = byKey.get(key);
    if (existing) {
      existing.count += c.count;
      if (!existing.variants) existing.variants = [existing.term];
      existing.variants.push(c.term);
      existing.variants = [...new Set(existing.variants)];
    } else {
      byKey.set(key, { ...c, normalizedKey: key, variants: [c.term], clusterId: key });
    }
  }
  const deduped = [...byKey.values()];

  // 3. 聚类（传入 countMap 用于频次加权 canonical 选择）
  const clustered = clusterCandidateTerms(
    deduped.map(d => ({ term: d.term, count: d.count })),
    clusterConfig,
  );

  // 4. 合并聚类结果回 NormalizedCandidate
  const clusterMap = new Map(clustered.map(c => [c.term, c]));
  return deduped.map(d => {
    const cl = clusterMap.get(d.term);
    return {
      ...d,
      clusterId: cl?.clusterId ?? d.term,
      variants: cl?.variants ?? d.variants ?? [d.term],
      count: cl?.count ?? d.count,
    };
  });
}

/**
 * 从未过滤频次列表构建术语（大文件分片聚合管线的收尾步骤）。
 * 先按全量文本规模做频次过滤（而非逐片过滤），再归一化/聚类；
 * 聚类前按频次保留前 1000 个候选，限制两两相似度比较的计算量。
 *
 * @param freqs 跨片聚合后的候选频次列表（collectCandidateFrequencies 的归并结果）。
 * @param totalTexts 全量文本条目数（自适应阈值依据）。
 * @param minCount 最小出现次数。0 时使用自适应策略。
 */
export function processTermsFromFrequencies(
  freqs: CandidateTerm[],
  totalTexts: number,
  minCount = 0,
  clusterConfig?: TermClusterConfig,
  lowercaseWords?: ReadonlySet<string>,
): NormalizedCandidate[] {
  const filtered = filterCandidateTermsByFrequency(freqs, totalTexts, minCount, lowercaseWords);
  const capped = [...filtered].sort((a, b) => b.count - a.count).slice(0, 1000);
  return normalizeAndCluster(capped, clusterConfig);
}

/**
 * 纯聚类抽取模式：不依赖频次阈值，完全基于字符串相似度聚类。
 * 适用于短文本或需要发现所有潜在术语的场景。
 */
export function processTermsClusterOnly(
  texts: string[],
  clusterConfig?: { maxEditDistance?: number; minJaccard?: number; minTokenOverlap?: number; minFuzzyLength?: number; dbscanEps?: number; dbscanMinPts?: number; enableDbscan?: boolean; canonicalStrategy?: 'shortest' | 'mostFrequent' | 'longest' },
): NormalizedCandidate[] {
  const clustered = clusterOnlyExtraction(texts, clusterConfig);
  return clustered.map(c => ({
    term: c.term,
    count: c.count,
    kind: 'candidate' as const,
    normalizedKey: normalizeTermKey(c.term),
    clusterId: c.clusterId,
    variants: c.variants,
  }));
}

/**
 * 检查两个术语是否归一化等价（供外部调用）。
 */
export function termsEquivalent(a: string, b: string): boolean {
  return areNormalizedEqual(a, b);
}
