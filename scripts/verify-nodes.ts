import { mkdirSync, writeFileSync } from 'node:fs';
import { GoogleFreeNode } from '../src/infrastructure/nodes/free/google-node.js';
import { AlibabaNode } from '../src/infrastructure/nodes/free/alibaba-node.js';
import { BilibiliNode } from '../src/infrastructure/nodes/free/bilibili-node.js';
import { BingNode } from '../src/infrastructure/nodes/free/bing-node.js';
import { LaraNode } from '../src/infrastructure/nodes/free/lara-node.js';
import { LingvanexNode } from '../src/infrastructure/nodes/free/lingvanex-node.js';
import { MyMemoryNode } from '../src/infrastructure/nodes/free/mymemory-node.js';
import { LocalLlamaNode } from '../src/infrastructure/nodes/local/llama-node.js';
import { verifyNode } from '../src/application/nodes/verifier.js';
import type { TranslationNode } from '../src/domain/translation/node-port.js';

const nodes: TranslationNode[] = [new GoogleFreeNode(), new AlibabaNode(), new BilibiliNode(), new BingNode(), new LaraNode(), new LingvanexNode(), new MyMemoryNode(), new LocalLlamaNode()];
mkdirSync('tests/results', { recursive: true });
for (const n of nodes) {
  const r = await verifyNode(n);
  const md = `# API Verification Report: ${r.nodeId}\n\n` + r.steps.map(s => `- [${s.passed ? 'x' : ' '}] ${s.name}: ${s.detail ?? ''}`).join('\n') + `\n\n**Result: ${r.ok ? 'PASS' : 'FAIL'}**\n`;
  writeFileSync(`tests/results/verification-${r.nodeId}.md`, md);
  console.log(r.nodeId, r.ok ? 'PASS' : 'FAIL');
}
