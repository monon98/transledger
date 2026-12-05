import type { TranslationNode } from '../../domain/translation/node-port.js';

export class NodeRegistry {
  private nodes: TranslationNode[] = [];
  add(n: TranslationNode) { this.nodes.push(n); }
  list() { return [...this.nodes]; }
  enabled() { return this.nodes.filter(n => n.enabled); }
  get(id: string) { return this.nodes.find(n => n.id === id); }
}
