import { describe, it, expect } from 'vitest';
import { verifyNode } from '../../../src/application/nodes/verifier.js';

describe('node verifier', () => {
  it('runs all steps on a mock node', async () => {
    const mock = {
      id: 'mock', type: 'free', enabled: true, maxChars: 100, adult: false,
      async translate(req: any) { return { text: req.text, ok: true }; },
    } as any;
    const r = await verifyNode(mock);
    expect(r.steps.length).toBe(10);
    expect(r.ok).toBe(true);
  });
});
