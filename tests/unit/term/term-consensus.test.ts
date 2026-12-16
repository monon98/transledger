import { describe, it, expect } from 'vitest';
import { selectTermConsensus } from '../../../src/application/term/term-consensus.js';

describe('selectTermConsensus 多节点译文一致性优选', () => {
  it('无有效候选返回 null（空数组/空译文/缺少节点 ID 均过滤）', () => {
    expect(selectTermConsensus([])).toBeNull();
    expect(selectTermConsensus([{ nodeId: 'bing', translated: '   ' }, { nodeId: '', translated: '甲' }])).toBeNull();
  });

  it('三个节点返回相同译文时合并为 3 票并标记 unanimous', () => {
    const r = selectTermConsensus([
      { nodeId: 'google-free', translated: '艾米' },
      { nodeId: 'bing', translated: ' 艾米 ' },
      { nodeId: 'google-internal', translated: '艾米' },
    ]);
    expect(r).not.toBeNull();
    expect(r!.translated).toBe('艾米');
    expect(r!.nodeId).toBe('google-free');
    expect(r!.votes).toBe(3);
    expect(r!.sampled).toBe(3);
    expect(r!.unanimous).toBe(true);
    expect(r!.candidates).toHaveLength(1);
  });

  it('多数票胜出，不受候选出现顺序影响', () => {
    const r = selectTermConsensus([
      { nodeId: 'google-free', translated: '甲' },
      { nodeId: 'bing', translated: '乙' },
      { nodeId: 'google-internal', translated: '乙' },
    ]);
    expect(r!.translated).toBe('乙');
    expect(r!.votes).toBe(2);
    expect(r!.sampled).toBe(3);
    expect(r!.unanimous).toBe(true);
    expect(r!.candidates.map((c) => [c.translated, c.votes])).toEqual([['乙', 2], ['甲', 1]]);
  });

  it('平票时按节点出现顺序取最先出现者，并按票数降序输出候选', () => {
    const r = selectTermConsensus([
      { nodeId: 'bing', translated: '甲' },
      { nodeId: 'google-free', translated: '乙' },
      { nodeId: 'google-internal', translated: '丙' },
    ]);
    expect(r!.translated).toBe('甲');
    expect(r!.nodeId).toBe('bing');
    expect(r!.votes).toBe(1);
    expect(r!.sampled).toBe(3);
    expect(r!.unanimous).toBe(false);
    expect(r!.candidates.map((c) => c.translated)).toEqual(['甲', '乙', '丙']);
  });

  it('仅一个节点成功（一个成功就采用）视为一致且 sampled=1', () => {
    const r = selectTermConsensus([{ nodeId: 'bing', translated: '甲' }]);
    expect(r!.translated).toBe('甲');
    expect(r!.votes).toBe(1);
    expect(r!.sampled).toBe(1);
    expect(r!.unanimous).toBe(true);
  });

  it('两个节点两票相同与两票不同均按规则判定 unanimous', () => {
    expect(selectTermConsensus([
      { nodeId: 'bing', translated: '甲' },
      { nodeId: 'google-free', translated: '甲' },
    ])!.unanimous).toBe(true);
    expect(selectTermConsensus([
      { nodeId: 'bing', translated: '甲' },
      { nodeId: 'google-free', translated: '乙' },
    ])!.unanimous).toBe(false);
  });
});
