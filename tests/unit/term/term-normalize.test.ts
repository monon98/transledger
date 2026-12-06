import { describe, it, expect } from 'vitest';
import {
  normalizeTermKey,
  editDistance,
  jaccardSimilarity,
  areNormalizedEqual,
  normalizeVariants,
} from '../../../src/domain/term/normalize.js';
import { clusterTerms, clusterCandidateTerms } from '../../../src/domain/term/cluster.js';
import { processTerms } from '../../../src/application/term/term-normalizer.js';

describe('term normalization', () => {
  it('normalizes case and whitespace', () => {
    expect(normalizeTermKey('  Machine   Learning  ')).toBe('machine learning');
    expect(normalizeTermKey('MACHINE LEARNING')).toBe('machine learning');
  });

  it('stems plurals', () => {
    expect(normalizeTermKey('Applications')).toBe('application');
    expect(normalizeTermKey('Boxes')).toBe('box');
  });

  it('expands abbreviations', () => {
    expect(normalizeTermKey('ML')).toBe('machine learning');
    expect(normalizeTermKey('AI')).toBe('artificial intelligence');
  });

  it('areNormalizedEqual detects variants', () => {
    expect(areNormalizedEqual('Machine Learning', 'machine learning')).toBe(true);
    expect(areNormalizedEqual('ML', 'machine learning')).toBe(true);
    expect(areNormalizedEqual('Hello', 'World')).toBe(false);
  });

  it('normalizeVariants picks best display', () => {
    const r = normalizeVariants(['machine learning', 'Machine Learning', 'ML']);
    expect(r.variants.length).toBe(3);
    expect(r.display).toBe('Machine Learning');
  });

  it('editDistance works', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('abc', 'abc')).toBe(0);
  });

  it('jaccardSimilarity works', () => {
    const sim = jaccardSimilarity('machine learning', 'machine learning');
    expect(sim).toBe(1);
    const sim2 = jaccardSimilarity('abc', 'xyz');
    expect(sim2).toBe(0);
  });
});

describe('term clustering', () => {
  it('clusters identical normalized terms', () => {
    const clusters = clusterTerms(['Machine Learning', 'machine learning', 'ML']);
    expect(clusters.length).toBe(1);
    expect(clusters[0].variants.length).toBe(3);
  });

  it('clusters fuzzy variants', () => {
    const clusters = clusterTerms(['Machine Learning', 'Machine Learnings', 'Machine Lerning']);
    expect(clusters.length).toBe(1);
  });

  it('keeps distinct terms separate', () => {
    const clusters = clusterTerms(['Machine Learning', 'Deep Learning', 'Natural Language Processing']);
    expect(clusters.length).toBe(3);
  });

  it('clusterCandidateTerms merges counts', () => {
    const result = clusterCandidateTerms([
      { term: 'Machine Learning', count: 5 },
      { term: 'machine learning', count: 3 },
    ]);
    expect(result.length).toBe(1);
    expect(result[0].count).toBe(8);
  });
});

describe('processTerms pipeline', () => {
  it('extracts, normalizes, and clusters', () => {
    const texts = [
      'Machine Learning is great. Machine Learning rocks.',
      'Deep Learning and Machine Learning are related.',
      'ML is an abbreviation for Machine Learning.',
    ];
    const result = processTerms(texts, 1);
    expect(result.length).toBeGreaterThan(0);
    const ml = result.find(r => r.term.toLowerCase().includes('machine') || r.term.toLowerCase().includes('ml'));
    expect(ml).toBeDefined();
  });

  it('deduplicates by normalized key', () => {
    const texts = ['Hello World. Hello World. Hello World.'];
    const result = processTerms(texts, 1);
    // Should not have duplicate normalized keys
    const keys = result.map(r => r.normalizedKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
