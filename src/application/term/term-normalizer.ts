/**
 * 应用层：术语归一化服务 —— 整合提取、归一化、聚类为统一管线。
 */

import { extractCandidateTerms, type CandidateTerm } from './candidate-extractor.js';
import { normalizeTermKey, normalizeVariants, areNormalizedEqual } from '../../domain/term/normalize.js';
import { clusterCandidateTerms, clusterOnlyExtraction, type ClusteredTerm } from '../../domain/term/cluster.js';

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
  clusterConfig?: { maxEditDistance?: number; minJaccard?: number; minTokenOverlap?: number; minFuzzyLength?: number; dbscanEps?: number; dbscanMinPts?: number; enableDbscan?: boolean; canonicalStrategy?: 'shortest' | 'mostFrequent' | 'longest' },
): NormalizedCandidate[] {
  // 1. 提取候选术语
  const raw = extractCandidateTerms(texts, minCount);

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
  const countMap = new Map(deduped.map(d => [d.term, d.count]));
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
