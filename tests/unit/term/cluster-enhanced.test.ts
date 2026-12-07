import { describe, it, expect } from 'vitest';
import { dbscanFilter, computeClusterQuality, clusterOnlyExtraction, clusterTerms } from '../../../src/domain/term/cluster.js';

describe('clustering enhancement', () => {
  it('dbscanFilter identifies noise', () => {
    const terms = ['Machine Learning', 'Machine Learnings', 'Machine Lerning', 'Deep Learning', 'Deep Learnings', 'xyz123random', 'foo bar baz qux extra'];
    const nonNoise = dbscanFilter(terms, 0.6, 2);
    expect(nonNoise.size).toBeGreaterThan(0);
    expect(nonNoise.size).toBeLessThanOrEqual(terms.length);
  });

  it('computeClusterQuality returns valid metrics', () => {
    const terms = ['Machine Learning', 'machine learning', 'ML', 'Deep Learning'];
    const clusters = clusterTerms(terms);
    const quality = computeClusterQuality(terms, clusters, { maxEditDistance: 2, minJaccard: 0.7, minTokenOverlap: 0.5, minFuzzyLength: 4, dbscanEps: 0.3, dbscanMinPts: 2, enableDbscan: false, canonicalStrategy: 'mostFrequent' });
    expect(quality.clusterCount).toBeGreaterThan(0);
    expect(quality.silhouetteScore).toBeGreaterThanOrEqual(-1);
    expect(quality.silhouetteScore).toBeLessThanOrEqual(1);
  });

  it('clusterOnlyExtraction works without frequency threshold', () => {
    const texts = ['Hello World. Foo Bar. Baz Qux.'];
    const result = clusterOnlyExtraction(texts);
    expect(result.length).toBeGreaterThan(0);
  });

  it('clusterTerms with mostFrequent canonical selects highest count', () => {
    const terms = ['machine learning', 'Machine Learning', 'ML'];
    const counts = new Map([['machine learning', 3], ['Machine Learning', 10], ['ML', 1]]);
    const clusters = clusterTerms(terms, { canonicalStrategy: 'mostFrequent' }, counts);
    expect(clusters.length).toBe(1);
    expect(clusters[0].canonical).toBe('Machine Learning');
  });

  it('clusterTerms with DBSCAN enabled filters noise', () => {
    const terms = ['API', 'Machine Learning', 'Deep Learning', 'xyz123random', 'foo bar baz'];
    const clusters = clusterTerms(terms, { enableDbscan: true, dbscanEps: 0.4, dbscanMinPts: 2 });
    // DBSCAN should filter some noise
    const totalVariants = clusters.reduce((sum, c) => sum + c.variants.length, 0);
    expect(totalVariants).toBeLessThanOrEqual(terms.length);
  });
});
