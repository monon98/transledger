/**
 * 术语多节点并行翻译的一致性优选。
 * 约定最多同时采样 3 个已启用节点（由路由层控制），按译文完全相同（trim 后）投票；
 * 得票最多者胜出，平票时按节点顺序（优先级）取最先出现的候选，便于可预期与测试。
 */

export interface TermTranslationCandidate {
  nodeId: string;
  translated: string;
}

export interface TermTranslationVote extends TermTranslationCandidate {
  votes: number;
}

export interface TermConsensusResult {
  translated: string;
  nodeId: string;
  votes: number;
  sampled: number;
  /** 胜出译文占总有效票数比例，>1/2 视为多数一致；单票也视为一致。 */
  unanimous: boolean;
  candidates: TermTranslationVote[];
}

/** 将多个节点返回的合法译文按票数聚合；空输入或多节点返回同一译文时合并为一组。 */
export function selectTermConsensus(input: TermTranslationCandidate[]): TermConsensusResult | null {
  const valid: TermTranslationCandidate[] = [];
  for (const c of input) {
    const translated = String(c.translated ?? '').trim();
    if (!translated || !c.nodeId) continue;
    valid.push({ nodeId: c.nodeId, translated });
  }
  if (!valid.length) return null;
  const groups = new Map<string, TermTranslationVote & { order: number }>();
  valid.forEach((c, index) => {
    const g = groups.get(c.translated);
    if (g) { g.votes += 1; return; }
    groups.set(c.translated, { nodeId: c.nodeId, translated: c.translated, votes: 1, order: index });
  });
  const candidates = [...groups.values()]
    .sort((a, b) => (b.votes - a.votes) || (a.order - b.order))
    .map(({ nodeId, translated, votes }) => ({ nodeId, translated, votes }));
  const top = candidates[0]!;
  const sampled = valid.length;
  return {
    translated: top.translated,
    nodeId: top.nodeId,
    votes: top.votes,
    sampled,
    unanimous: top.votes * 2 > sampled,
    candidates,
  };
}
