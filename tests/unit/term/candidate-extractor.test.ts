import { describe, it, expect } from 'vitest';
import {
  extractCandidateTerms,
  extractCandidateTermFrequencies,
  filterCandidateTermsByFrequency,
  collectTermCaseCounts,
} from '../../../src/application/term/candidate-extractor.js';
import {
  processTerms,
  processTermsFromFrequencies,
  collectCandidateFrequencies,
} from '../../../src/application/term/term-normalizer.js';

/**
 * 大文件导入后术语未自动生成的回归测试：
 * - 自适应阈值改对数增长后，低频术语在大文件里不再被线性门槛（旧 5%：8000 条→400 次）过滤掉；
 * - 分片场景必须跨片聚合频次后再过滤，逐片过滤会丢掉跨片累计才达标的术语。
 */
describe('candidate extraction frequency threshold', () => {
  it('keeps small-file behavior: repeated term kept, singleton filtered', () => {
    const texts = ['the Zephyr flies', 'the Zephyr soars high', 'Quux appears once'];
    const terms = extractCandidateTerms(texts).map((t) => t.term);
    expect(terms).toContain('Zephyr');
    expect(terms).not.toContain('Quux');
  });

  it('large file: term far below the old linear 5% threshold is still extracted', () => {
    // 8000 条、Zephyr 出现 60 次：旧阈值 max(3, 8000*0.05)=400 会过滤掉；新对数阈值（base=5，单词 adj=6）保留
    const texts = Array.from({ length: 8000 }, (_, i) => (i < 60 ? `the Zephyr marker ${i}` : `plain filler text ${i}`));
    expect(extractCandidateTerms(texts).map((t) => t.term)).toContain('Zephyr');
  });

  it('multi-word terms need lower frequency than single words at the same scale', () => {
    const texts = [
      'Machine Learning and Zephyr together',
      'Machine Learning and Zephyr again',
      'Machine Learning and Zephyr once more',
      ...Array.from({ length: 97 }, (_, i) => `filler entry ${i}`),
    ];
    const terms = extractCandidateTerms(texts).map((t) => t.term);
    // 100 条：base=3；多词 adj=2（3 次保留），单词 adj=4（3 次过滤）
    expect(terms).toContain('Machine Learning');
    expect(terms).not.toContain('Zephyr');
  });

  it('frequencies are unfiltered; filtering is a separate step driven by total size', () => {
    const freqs = extractCandidateTermFrequencies(['the Zephyr flies once']);
    expect(freqs.find((f) => f.term === 'Zephyr')?.count).toBe(1);
    const single = [{ term: 'Zephyr', count: 1, kind: 'keep' as const }];
    expect(filterCandidateTermsByFrequency(single, 8000, 0)).toHaveLength(0);
    expect(filterCandidateTermsByFrequency([{ term: 'Zephyr', count: 10, kind: 'keep' as const }], 8000, 0)).toHaveLength(1);
  });
});

describe('cross-chunk frequency aggregation', () => {
  it('retains terms whose per-chunk frequency is below the per-chunk threshold', () => {
    // 40 片 × 200 条；Zephyr 每片 3 次、全量 120 次
    const chunks = Array.from({ length: 40 }, (_, c) =>
      Array.from({ length: 200 }, (_, i) => (i < 3 ? `the Zephyr chunk ${c} entry ${i}` : `filler entry ${c} ${i}`)),
    );
    const merged = new Map<string, { term: string; count: number; kind: 'keep' }>();
    for (const chunk of chunks) {
      for (const f of collectCandidateFrequencies(chunk)) {
        const key = f.term.toLowerCase();
        const existing = merged.get(key);
        if (existing) existing.count += f.count;
        else merged.set(key, { term: f.term, count: f.count, kind: f.kind });
      }
    }
    const all = chunks.flat();
    const aggregated = processTermsFromFrequencies([...merged.values()], all.length, 0);
    const zephyr = aggregated.find((t) => t.term === 'Zephyr');
    expect(zephyr).toBeDefined();
    expect(zephyr!.count).toBe(120);

    // 对照旧路径：逐片 processTerms 时每片 Zephyr 仅 3 次 < 片内 adj 阈值 4，全片丢失
    const perChunk = chunks.flatMap((ch) => processTerms(ch, 0));
    expect(perChunk.some((t) => t.term === 'Zephyr')).toBe(false);
  });

  it('processTermsFromFrequencies matches processTerms on the same texts', () => {
    const texts = [
      'Machine Learning is great. Machine Learning rocks.',
      'Deep Learning and Machine Learning are related.',
      'Zephyr flies over Machine Learning models.',
      'Zephyr soars.',
    ];
    const direct = processTerms(texts, 0).map((t) => `${t.term}:${t.count}`).sort();
    const staged = processTermsFromFrequencies(collectCandidateFrequencies(texts), texts.length, 0)
      .map((t) => `${t.term}:${t.count}`)
      .sort();
    expect(staged).toEqual(direct);
  });
});

describe('function-word stopwords', () => {
  it('excludes common pronouns/prepositions even when capitalized at sentence start', () => {
    // 句首大写的常见词此前会作为术语混入（如 She 在大文件里出现上万次）；he/she/we/so/it 等代词/介词/连词一律不入术语
    const words = ['He', 'She', 'We', 'So', 'It', 'Him', 'His', 'Her', 'Us', 'Them', 'They', 'At', 'By', 'In', 'Of', 'On', 'To', 'Up', 'As', 'Or', 'If', 'An', 'My', 'Me'];
    const suffixes = ['runs fast', 'walks home', 'talks loud', 'jumps high', 'sings well'];
    const texts = words.flatMap((w) => suffixes.map((s) => `${w} ${s}`));
    const terms = extractCandidateTerms(texts).map((t) => t.term.toLowerCase());
    for (const w of words) expect(terms).not.toContain(w.toLowerCase());
    // 对照：非常见词在同等频次下仍可入选
    const withZephyr = [...texts, ...suffixes.map((s) => `the Zephyr ${s}`)];
    expect(extractCandidateTerms(withZephyr).map((t) => t.term)).toContain('Zephyr');
  });

  it('excludes phrases headed by function words (Do I, Like I) and interjections (Oh)', () => {
    const heads = ['Do', 'Like', 'Oh', 'She', 'He', 'So', 'It', 'We', 'Well'];
    const tails = ['I Run', 'Run Fast Home', 'Go Home Now'];
    const texts = heads.flatMap((h) => tails.flatMap((t) => Array.from({ length: 5 }, () => `${h} ${t} Today`)));
    const terms = extractCandidateTerms(texts).map((t) => t.term.toLowerCase());
    for (const h of heads) {
      expect(terms.some((term) => term.split(/\s+/)[0] === h.toLowerCase())).toBe(false);
    }
    expect(terms).not.toContain('oh');
  });

  it('excludes adverbs (Always, Neither) and phrases with a function word mid-phrase (XXX I)', () => {
    const texts = [
      ...Array.from({ length: 5 }, () => 'Always Runs Fast'),
      ...Array.from({ length: 5 }, () => 'Neither Runs Fast'),
      ...Array.from({ length: 5 }, () => 'Zephyr I Run Fast'),
      ...Array.from({ length: 5 }, () => 'Julia You Said That'),
      ...Array.from({ length: 5 }, () => 'Zephyr Quantum Leap'),
    ];
    const terms = extractCandidateTerms(texts).map((t) => t.term.toLowerCase());
    expect(terms).not.toContain('always');
    expect(terms).not.toContain('neither');
    expect(terms.some((term) => term.split(/\s+/).includes('i'))).toBe(false);
    expect(terms.some((term) => term.split(/\s+/).includes('you'))).toBe(false);
    expect(terms).toContain('zephyr quantum leap');
  });
});

describe('sentence-initial single capitalized words', () => {
  it('does not count a lone capitalized word at sentence start, but counts it mid-sentence', () => {
    const initialOnly = Array.from({ length: 5 }, () => 'Rushing through the corridor');
    expect(extractCandidateTerms(initialOnly).map((t) => t.term)).not.toContain('Rushing');
    const midSentence = Array.from({ length: 5 }, () => 'the Rushing wind blew past');
    expect(extractCandidateTerms(midSentence).map((t) => t.term)).toContain('Rushing');
    // 句号后也算句首
    const afterPeriod = Array.from({ length: 5 }, () => 'he paused. Rushing footsteps echoed');
    expect(extractCandidateTerms(afterPeriod).map((t) => t.term)).not.toContain('Rushing');
  });

  it('keeps multi-word phrases at sentence start', () => {
    const texts = Array.from({ length: 5 }, () => 'Zephyr Quantum Leap slept soundly');
    expect(extractCandidateTerms(texts).map((t) => t.term)).toContain('Zephyr Quantum Leap');
  });

  it('single-word entries are exempt from the I-combination rule', () => {
    // 多词短语含独立 I → 整短语丢弃；单 token 词条（Li）不受 I 规则影响
    const phraseTexts = Array.from({ length: 5 }, () => 'Abby I Run Fast');
    expect(extractCandidateTerms(phraseTexts).map((t) => t.term.toLowerCase()).some((term) => term.split(/\s+/).includes('i'))).toBe(false);
    const singleTexts = Array.from({ length: 5 }, () => 'we met Li yesterday');
    expect(extractCandidateTerms(singleTexts).map((t) => t.term)).toContain('Li');
  });
});

describe('case consistency: words must always appear capitalized', () => {
  it('excludes a word that also appears all-lowercase somewhere in the texts', () => {
    const texts = [
      ...Array.from({ length: 5 }, () => 'the Sitting man paused'),
      ...Array.from({ length: 5 }, () => 'he was sitting quietly'),
      ...Array.from({ length: 5 }, () => 'the Zephyr gleamed brightly'),
    ];
    const terms = extractCandidateTerms(texts).map((t) => t.term);
    expect(terms).not.toContain('Sitting');
    expect(terms).toContain('Zephyr');
  });

  it('excludes a phrase when any constituent word appears lowercase', () => {
    const texts = [
      ...Array.from({ length: 5 }, () => 'the Quantum Leap hypothesis held'),
      ...Array.from({ length: 5 }, () => 'a quantum leap in thinking'),
    ];
    const terms = extractCandidateTerms(texts).map((t) => t.term);
    expect(terms).not.toContain('Quantum Leap');
  });

  it('filter step drops candidates whose words appear in the lowercase cache', () => {
    const freqs = [
      { term: 'Zephyr', count: 50, kind: 'keep' as const },
      { term: 'Sitting', count: 50, kind: 'keep' as const },
    ];
    const counts = {
      lowercase: new Map([['sitting', 5]]),
      capitalized: new Map([['Zephyr', 50], ['Sitting', 5]]),
    };
    const kept = filterCandidateTermsByFrequency(freqs, 100, 0, counts);
    expect(kept.map((t) => t.term)).toEqual(['Zephyr']);
  });

  it('keeps a high-frequency proper noun with sporadic lowercase occurrences (Katelyn/Valorn/Camilla)', () => {
    // 回归：全小写零星出现（错拼/对白/JSON 噪声）不再把 400+ 次的高频专名整条误杀。
    const texts = [
      ...Array.from({ length: 6 }, () => 'the Katelyn smiled'),
      ...Array.from({ length: 6 }, () => 'the Valorn rode on'),
      ...Array.from({ length: 6 }, () => 'the Camilla laughed'),
      ...Array.from({ length: 10 }, () => 'plain filler text'),
      'katelyn was wrong',
      'valorn was wrong',
      '---camilla---',
    ];
    const terms = extractCandidateTerms(texts).map((t) => t.term);
    expect(terms).toContain('Katelyn');
    expect(terms).toContain('Valorn');
    expect(terms).toContain('Camilla');
  });

  it('case counts ignore sentence-start single capitalized words but count mid-sentence occurrences', () => {
    const counts = collectTermCaseCounts(['the Katelyn smiled. Sitting down, Katelyn laughed. katelyn']);
    expect(counts.capitalized.get('Katelyn')).toBe(2);
    expect(counts.capitalized.get('Sitting')).toBeUndefined();
    expect(counts.lowercase.get('katelyn')).toBe(1);
  });

  it('extracted terms default to fixed (auto-translate pending; keep is explicit only)', () => {
    const ts = extractCandidateTerms(['the Zephyr flies with Quantum Leap daily']);
    expect(ts.length).toBeGreaterThan(0);
    expect(ts.every((t) => t.kind === 'fixed')).toBe(true);
  });

  it('excludes weekday and month noise words', () => {
    const ts = extractCandidateTerms([
      'Monday is cold', 'Tuesday is warm', 'Friday is nice', 'January was long', 'April is here', 'May is coming',
    ]).map((t) => t.term);
    for (const w of ['Monday', 'Tuesday', 'Friday', 'January', 'April', 'May']) {
      expect(ts).not.toContain(w);
    }
  });
});
