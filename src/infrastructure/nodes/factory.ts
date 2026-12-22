/**
 * 基础设施层：翻译节点工厂，按 id 创建节点实例，并组装 NodeRegistry / adapter 映射。
 * presentation/http 路由不直接 import 具体节点实现（ESLint Rule C），统一经本工厂
 * 获取节点；运行引擎等应用层代码亦可经 createNodeRegistry 复用同一节点集合。
 */

import type { TranslationNode } from '../../domain/translation/node-port.js';
import { NodeRegistry } from './registry.js';
import { GoogleFreeNode } from './free/google-node.js';
import { GoogleInternalNode } from './free/google-internal-node.js';
import { MyMemoryNode } from './free/mymemory-node.js';
import { BingNode } from './free/bing-node.js';
import { AlibabaNode } from './free/alibaba-node.js';
import { LaraNode } from './free/lara-node.js';
import { LingvanexNode } from './free/lingvanex-node.js';
import { BilibiliNode } from './free/bilibili-node.js';
import { LocalLlamaNode } from './local/llama-node.js';

type NodeCtor = new () => TranslationNode;

/**
 * 节点 id → 构造器。键必须与各节点类 `id` 字段一致（tests/unit/nodes/node-factory.test.ts 校验）；
 * 顺序与历史路由 adapterMap 保持一致（google-free 在首位，路由以其为回退节点）。
 */
const NODE_CTORS: ReadonlyMap<string, NodeCtor> = new Map<string, NodeCtor>([
  ['google-free', GoogleFreeNode],
  ['google-internal', GoogleInternalNode],
  ['mymemory', MyMemoryNode],
  ['bing', BingNode],
  ['alibaba', AlibabaNode],
  ['lara', LaraNode],
  ['lingvanex', LingvanexNode],
  ['bilibili', BilibiliNode],
  ['local-llama', LocalLlamaNode],
]);

/** 已知节点 id（工厂规范顺序）。 */
export function listNodeIds(): string[] {
  return [...NODE_CTORS.keys()];
}

/** 按 id 创建全新节点实例；未知 id 返回 undefined。 */
export function createNodeById(id: string): TranslationNode | undefined {
  const ctor = NODE_CTORS.get(id);
  return ctor ? new ctor() : undefined;
}

/** 组装包含全部已知节点的注册表（规范顺序，每次调用均为新实例）。 */
export function createNodeRegistry(): NodeRegistry {
  const registry = new NodeRegistry();
  for (const ctor of NODE_CTORS.values()) registry.add(new ctor());
  return registry;
}

/**
 * 组装 id → 节点实例映射（每次调用均为新实例，与此前路由按请求构造的行为一致）。
 * 给定 ids 时按其顺序建映射并跳过未知 id；省略时包含全部已知节点（规范顺序）。
 */
export function buildNodeAdapterMap(ids?: readonly string[]): Map<string, TranslationNode> {
  const registry = createNodeRegistry();
  const wanted = ids ?? registry.list().map((n) => n.id);
  const adapters = new Map<string, TranslationNode>();
  for (const id of wanted) {
    const node = registry.get(id);
    if (node) adapters.set(id, node);
  }
  return adapters;
}
