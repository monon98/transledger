/**
 * 基础设施层：默认节点种子数据。
 */
export const DEFAULT_NODES: { id: string; type: string; enabled: number; priority: number; maxChars: number; batch: number; adult: number }[] = [
  { id: 'google-free', type: 'free', enabled: 1, priority: 10, maxChars: 2500, batch: 1, adult: 1 },
  { id: 'mymemory', type: 'free', enabled: 1, priority: 8, maxChars: 90, batch: 0, adult: 0 },
  { id: 'bing', type: 'free', enabled: 1, priority: 30, maxChars: 5000, batch: 1, adult: 1 },
  { id: 'bilibili', type: 'free', enabled: 0, priority: 4, maxChars: 450, batch: 0, adult: 0 },
  { id: 'alibaba', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'lara', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'lingvanex', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'local-llama', type: 'local', enabled: 0, priority: 1, maxChars: 1000, batch: 0, adult: 1 },
  { id: 'paid-api', type: 'paid', enabled: 0, priority: 1, maxChars: 4000, batch: 1, adult: 1 },
  { id: 'google-internal', type: 'free', enabled: 1, priority: 20, maxChars: 4000, batch: 1, adult: 1 },
];
