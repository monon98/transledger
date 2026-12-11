import { describe, it, expect } from 'vitest';
import { buildNodeAdapterMap, createNodeById, createNodeRegistry, listNodeIds } from '../../../src/infrastructure/nodes/factory.js';

const CANONICAL_IDS = ['google-free', 'google-internal', 'mymemory', 'bing', 'alibaba', 'lara', 'lingvanex', 'bilibili', 'local-llama'];

describe('node factory', () => {
  it('lists known node ids in canonical order', () => {
    expect(listNodeIds()).toEqual(CANONICAL_IDS);
  });

  it('creates a node whose id matches the requested key', () => {
    for (const id of CANONICAL_IDS) {
      expect(createNodeById(id)?.id).toBe(id);
    }
  });

  it('returns undefined for unknown ids and fresh instances per call', () => {
    expect(createNodeById('no-such-node')).toBeUndefined();
    expect(createNodeById('bing')).not.toBe(createNodeById('bing'));
  });

  it('builds a registry containing every known node', () => {
    const registry = createNodeRegistry();
    expect(registry.list().map((n) => n.id)).toEqual(CANONICAL_IDS);
    expect(registry.get('google-free')?.id).toBe('google-free');
    expect(registry.get('no-such-node')).toBeUndefined();
  });

  it('builds adapter maps in canonical or requested order, skipping unknown ids', () => {
    expect([...buildNodeAdapterMap().keys()]).toEqual(CANONICAL_IDS);
    const subset = buildNodeAdapterMap(['bing', 'no-such-node', 'google-free']);
    expect([...subset.keys()]).toEqual(['bing', 'google-free']);
    expect(buildNodeAdapterMap().get('bing')).not.toBe(buildNodeAdapterMap().get('bing'));
  });
});
