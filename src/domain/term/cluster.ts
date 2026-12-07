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

/** 聚类质量指标。 */
export interface ClusterQuality {
  /** 簇数量。 */
  clusterCount: number;
  /** 噪声点数量（DBSCAN）。 */
  noiseCount: number;
  /** 平均簇大小。 */
  avgClusterSize: number;
  /** 最大簇大小。 */
  maxClusterSize: number;
  /** 轮廓系数（-1 ~ 1，越高越好）。 */
  silhouetteScore: number;
}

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
  /** DBSCAN epsilon：邻域半径（默认 0.3，基于 Jaccard 距离 1-sim）。 */
  dbscanEps?: number;
  /** DBSCAN minPts：核心点最小邻居数（默认 2）。 */
  dbscanMinPts?: number;
  /** 是否启用 DBSCAN 噪声过滤（默认 false）。 */
  enableDbscan?: boolean;
  /** 规范代表选择策略：'shortest' | 'mostFrequent' | 'longest'（默认 'mostFrequent'）。 */
  canonicalStrategy?: 'shortest' | 'mostFrequent' | 'longest';
}

const DEFAULT_CONFIG: Required<ClusterConfig> = {
  maxEditDistance: 2,
  minJaccard: 0.7,
  minTokenOverlap: 0.5,
  minFuzzyLength: 4,
  dbscanEps: 0.3,
  dbscanMinPts: 2,
  enableDbscan: false,
  canonicalStrategy: 'mostFrequent',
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
 * DBSCAN 噪声过滤：基于 Jaccard 距离识别噪声点。
 * 返回非噪声点的索引集合。
 */
export function dbscanFilter(
  terms: string[],
  eps: number = 0.3,
  minPts: number = 2,
): Set<number> {
  const n = terms.length;
  if (n === 0) return new Set();

  // 计算距离矩阵（Jaccard 距离 = 1 - similarity）
  const dist = (i: number, j: number): number => {
    const sim = jaccardSimilarity(terms[i]!, terms[j]!);
    return 1 - sim;
  };

  // 邻域
  const neighbors = (i: number): number[] => {
    const result: number[] = [];
    for (let j = 0; j < n; j++) {
      if (i !== j && dist(i, j) <= eps) result.push(j);
    }
    return result;
  };

  const labels = new Array<number>(n).fill(-2); // -2=unvisited, -1=noise, >=0=cluster
  let clusterId = 0;

  for (let i = 0; i < n; i++) {
    if (labels[i] !== -2) continue;
    const nbrs = neighbors(i);
    if (nbrs.length < minPts) {
      labels[i] = -1; // noise
      continue;
    }
    // 核心点，扩展簇
    labels[i] = clusterId;
    const queue = [...nbrs];
    const visited = new Set<number>([i]);
    while (queue.length > 0) {
      const j = queue.shift()!;
      if (visited.has(j)) continue;
      visited.add(j);
      if (labels[j] === -1) labels[j] = clusterId; // 边界点
      if (labels[j] !== -2) continue;
      labels[j] = clusterId;
      const jNbrs = neighbors(j);
      if (jNbrs.length >= minPts) {
        for (const k of jNbrs) if (!visited.has(k)) queue.push(k);
      }
    }
    clusterId++;
  }

  // 返回非噪声点索引
  const nonNoise = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (labels[i] !== -1) nonNoise.add(i);
  }
  return nonNoise;
}

/**
 * 计算聚类质量指标。
 */
export function computeClusterQuality(
  terms: string[],
  clusters: TermCluster[],
  cfg: Required<ClusterConfig>,
): ClusterQuality {
  const n = terms.length;
  if (n === 0) return { clusterCount: 0, noiseCount: 0, avgClusterSize: 0, maxClusterSize: 0, silhouetteScore: 0 };

  const clusterSizes = clusters.map(c => c.variants.length);
  const maxClusterSize = Math.max(...clusterSizes, 0);
  const avgClusterSize = clusterSizes.reduce((a, b) => a + b, 0) / Math.max(clusters.length, 1);

  // 轮廓系数（简化版：基于簇内/簇间距离）
  let silhouetteSum = 0;
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    // 找到 term i 所属的簇
    const ownCluster = clusters.find(c => c.variants.includes(terms[i]!));
    if (!ownCluster || ownCluster.variants.length <= 1) continue;

    // a(i): 簇内平均距离
    const ownMembers = ownCluster.variants.filter(v => v !== terms[i]!);
    const a = ownMembers.length > 0
      ? ownMembers.reduce((sum, v) => sum + (1 - jaccardSimilarity(terms[i]!, v)), 0) / ownMembers.length
      : 0;

    // b(i): 最近邻簇的平均距离
    let minB = Infinity;
    for (const c of clusters) {
      if (c.clusterId === ownCluster.clusterId) continue;
      const avgDist = c.variants.reduce((sum, v) => sum + (1 - jaccardSimilarity(terms[i]!, v)), 0) / c.variants.length;
      if (avgDist < minB) minB = avgDist;
    }
    if (minB === Infinity) continue;

    const s = (minB - a) / Math.max(a, minB);
    silhouetteSum += s;
    validCount++;
  }
  const silhouetteScore = validCount > 0 ? silhouetteSum / validCount : 0;

  return {
    clusterCount: clusters.length,
    noiseCount: 0,
    avgClusterSize,
    maxClusterSize,
    silhouetteScore: Math.round(silhouetteScore * 1000) / 1000,
  };
}

/**
 * 对术语列表进行聚类，返回簇列表。
 * 使用 Union-Find 算法。
 */
export function clusterTerms(terms: string[], config?: ClusterConfig, counts?: Map<string, number>): TermCluster[] {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const n = terms.length;
  if (n === 0) return [];

  // DBSCAN 噪声过滤（可选）
  let activeIndices = new Set<number>(Array.from({ length: n }, (_, i) => i));
  if (cfg.enableDbscan) {
    activeIndices = dbscanFilter(terms, cfg.dbscanEps, cfg.dbscanMinPts);
  }

  const activeTerms = [...activeIndices].map(i => terms[i]!);
  const activeN = activeTerms.length;
  if (activeN === 0) return [];

  // Union-Find（仅对非噪声点）
  const idxMap = [...activeIndices]; // original index → position in activeTerms
  const posOf = new Map<number, number>();
  idxMap.forEach((origIdx, pos) => posOf.set(origIdx, pos));

  const parent = Array.from({ length: activeN }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  for (let i = 0; i < activeN; i++) {
    for (let j = i + 1; j < activeN; j++) {
      if (shouldMerge(activeTerms[i]!, activeTerms[j]!, cfg)) union(i, j);
    }
  }

  // 分组
  const groups = new Map<number, number[]>();
  for (let i = 0; i < activeN; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(i);
  }

  // 为每个簇选择 canonical
  const clusters: TermCluster[] = [];
  let clusterIdx = 0;
  for (const [, members] of groups) {
    const memberTerms = members.map(i => activeTerms[i]!);
    const memberKeys = memberTerms.map(t => normalizeTermKey(t));

    let bestIdx = 0;
    if (cfg.canonicalStrategy === 'mostFrequent' && counts) {
      let bestCount = -1;
      for (let i = 0; i < memberTerms.length; i++) {
        const c = counts.get(memberTerms[i]!) ?? 0;
        if (c > bestCount) { bestCount = c; bestIdx = i; }
      }
    } else if (cfg.canonicalStrategy === 'longest') {
      let bestLen = -1;
      for (let i = 0; i < memberKeys.length; i++) {
        if (memberKeys[i]!.length > bestLen) { bestLen = memberKeys[i]!.length; bestIdx = i; }
      }
    } else {
      // shortest
      let bestKeyLen = Infinity;
      for (let i = 0; i < memberKeys.length; i++) {
        if (memberKeys[i]!.length < bestKeyLen) { bestKeyLen = memberKeys[i]!.length; bestIdx = i; }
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
  const countMap = new Map(candidates.map(c => [c.term, c.count]));
  const clusters = clusterTerms(terms, config, countMap);
  return clusters.map(c => ({
    term: c.canonical,
    clusterId: c.clusterId,
    variants: c.variants,
    count: c.variants.reduce((sum, v) => sum + (countMap.get(v) ?? 0), 0),
  }));
}

/**
 * 纯聚类抽取：不依赖频次阈值，完全基于字符串相似度聚类。
 * 适用于短文本或需要发现所有潜在术语的场景。
 */
export function clusterOnlyExtraction(
  texts: string[],
  config?: ClusterConfig,
): ClusteredTerm[] {
  // 从文本中提取所有大写开头短语（无频次过滤）
  const allTerms: string[] = [];
  const freq = new Map<string, number>();
  for (const t of texts) {
    const matches = t.match(/\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b/g) ?? [];
    for (const raw of matches) {
      const m = raw.trim().replace(/\s+/g, ' ');
      if (m.length < 2) continue;
      allTerms.push(m);
      freq.set(m, (freq.get(m) ?? 0) + 1);
    }
  }
  if (allTerms.length === 0) return [];

  // 去重
  const unique = [...new Set(allTerms)];
  const candidates = unique.map(t => ({ term: t, count: freq.get(t) ?? 1 }));

  // 聚类（默认不启用 DBSCAN，因为纯聚类抽取需要保留所有候选）
  return clusterCandidateTerms(candidates, { ...config, enableDbscan: config?.enableDbscan ?? false });
}
