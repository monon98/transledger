import { describe, it } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { verifyNode } from '../../../src/application/nodes/verifier.js';

describe('verification report generation', () => {
  it('writes verification-mock.md', async () => {
    const mock = {
      id: 'mock', type: 'free', enabled: true, maxChars: 100, adult: false,
      async translate(req: any) { return { text: req.text, ok: true }; },
    } as any;
    const r = await verifyNode(mock);
    mkdirSync('tests/results', { recursive: true });
    const md = `# API Verification Report: ${r.nodeId}\n\n` +
      r.steps.map(s => `- [${s.passed ? 'x' : ' '}] ${s.name}: ${s.detail ?? ''}`).join('\n') +
      `\n\n**Result: ${r.ok ? 'PASS' : 'FAIL'}**\n`;
    writeFileSync('tests/results/verification-mock.md', md);
  });
});
