/**
 * 领域层：术语聚类 —— 将相似术语归并为同一簇。
 *
 * 聚类策略（多层）：
 *  1. 归一化键相等 → 同一簇（精确归一化）
 *  2. 编辑距离 ≤ 2 且长度 ≥ 4 → 可能是拼写变体（fuzzy）
 *  3. Jaccard bigram 相似度 ≥ 0.7 → 可能是短语重排/缩写
 *  4. 共享 token 集合 ≥ 50% → 语义相关
 *
 * 每个簇有一个 canonical（规范代表）术语，其他为变体。
 */

import { normalizeTermKey, editDistance, jaccardSimilarity } from './normalize.js';

/** 术语簇。 */
export interface TermCluster {
  /** 簇 ID。 */
  clusterId: string;
  /** 规范代表术语。 */
  canonical: string;
  /** 簇内所有变体术语。 */
  variants: string[];
  /** 簇内术语的归一化键集合。 */
  keys: string[];
}

/** 聚类配置。 */
export interface ClusterConfig {
  /** 编辑距离阈值（默认 2）。 */
  maxEditDistance?: number;
  /** Jaccard 相似度阈值（默认 0.7）。 */
  minJaccard?: number;
  /** token 重叠最低比例（默认 0.5）。 */
  minTokenOverlap?: number;
  /** 最小术语长度才启用 fuzzy 聚类（默认 4）。 */
  minFuzzyLength?: number;
}

const DEFAULT_CONFIG: Required<ClusterConfig> = {
  maxEditDistance: 2,
  minJaccard: 0.7,
  minTokenOverlap: 0.5,
  minFuzzyLength: 4,
};

/**
 * 计算两个术语的 token 重叠比例。
 */
function tokenOverlap(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().split(/\s+/).filter(Boolean));
  const tb = new Set(b.toLowerCase().split(/\s+/).filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

/**
 * 判断两个术语是否应归入同一簇。
 */
function shouldMerge(a: string, b: string, cfg: Required<ClusterConfig>): boolean {
  const ka = normalizeTermKey(a);
  const kb = normalizeTermKey(b);
  if (ka === kb) return true;
  if (ka.length < cfg.minFuzzyLength || kb.length < cfg.minFuzzyLength) {
    // 短术语只允许精确归一化匹配
    return false;
  }
  // 编辑距离
  if (editDistance(ka, kb) <= cfg.maxEditDistance) return true;
  // Jaccard bigram
  if (jaccardSimilarity(ka, kb) >= cfg.minJaccard) return true;
  const ta = new Set(ka.split(/\s+/).filter(Boolean));
  const tb = new Set(kb.split(/\s+/).filter(Boolean));
  // token 重叠：需要至少 2 个共享 token 或重叠比例 ≥ 0.8
  const sharedTokens = [...ta].filter(t => tb.has(t)).length;
  if (sharedTokens >= 2 && tokenOverlap(ka, kb) >= 0.5) return true;
  if (tokenOverlap(ka, kb) >= 0.8) return true;
  return false;
}

/**
 * 对术语列表进行聚类，返回簇列表。
 * 使用 Union-Find 算法。
 */
export function clusterTerms(terms: string[], config?: ClusterConfig): TermCluster[] {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const n = terms.length;
  if (n === 0) return [];

  // Union-Find
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (shouldMerge(terms[i]!, terms[j]!, cfg)) union(i, j);
    }
  }

  // 分组
  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(i);
  }

  // 为每个簇选择 canonical（最短的归一化键对应的原始术语）
  const clusters: TermCluster[] = [];
  let clusterIdx = 0;
  for (const [, members] of groups) {
    const memberTerms = members.map(i => terms[i]!);
    const memberKeys = memberTerms.map(t => normalizeTermKey(t));
    let bestIdx = 0;
    let bestKeyLen = Infinity;
    for (let i = 0; i < memberKeys.length; i++) {
      if (memberKeys[i]!.length < bestKeyLen) {
        bestKeyLen = memberKeys[i]!.length;
        bestIdx = i;
      }
    }
    clusters.push({
      clusterId: `cluster-${clusterIdx++}`,
      canonical: memberTerms[bestIdx]!,
      variants: memberTerms,
      keys: memberKeys,
    });
  }
  return clusters;
}

/**
 * 将聚类结果扁平化为"术语 → 簇 ID"映射。
 */
export function buildClusterMap(clusters: TermCluster[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of clusters) {
    for (const v of c.variants) map.set(v, c.clusterId);
    for (const k of c.keys) map.set(k, c.clusterId);
  }
  return map;
}

/**
 * 为一组候选术语生成聚类后的术语列表（去重 + 合并变体）。
 * 返回的每个术语附带其簇 ID 和变体列表。
 */
export interface ClusteredTerm {
  term: string;
  clusterId: string;
  variants: string[];
  count: number;
}

export function clusterCandidateTerms(
  candidates: { term: string; count: number }[],
  config?: ClusterConfig,
): ClusteredTerm[] {
  const terms = candidates.map(c => c.term);
  const clusters = clusterTerms(terms, config);
  const countMap = new Map(candidates.map(c => [c.term, c.count]));
  return clusters.map(c => ({
    term: c.canonical,
    clusterId: c.clusterId,
    variants: c.variants,
    count: c.variants.reduce((sum, v) => sum + (countMap.get(v) ?? 0), 0),
  }));
}
