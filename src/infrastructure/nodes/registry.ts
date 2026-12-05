/**
 * 基础设施层：节点注册表，管理翻译节点集合。
 */

import type { TranslationNode } from '../../domain/translation/node-port.js';

/** 节点注册表。 */
export class NodeRegistry {
  private nodes: TranslationNode[] = [];
  /** 添加节点。 */
  add(n: TranslationNode) { this.nodes.push(n); }
  /** 列出所有节点。 */
  list() { return [...this.nodes]; }
  /** 列出已启用节点。 */
  enabled() { return this.nodes.filter(n => n.enabled); }
  /** 按 id 查找节点。 */
  get(id: string) { return this.nodes.find(n => n.id === id); }
}
