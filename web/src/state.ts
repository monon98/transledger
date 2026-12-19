// Shared mutable state for the web client.
interface AppState {
  routes: string[];
  termScopeFilter: string;
  PAGE_SIZE: number;
  pageState: Record<string, number>;
  pageSizes: Record<string, number>;
  logsPageSize: number;
  auditPageSize: number;
  proxyEditing: boolean;
  lastTasksSig: string;
  forceTaskRender: boolean;
  loadAllTimer: ReturnType<typeof setTimeout> | null;
  loadAllRunning: boolean;
  loadAllQueued: boolean;
  importJob: Record<string, unknown> | null;
  notifyTaskId: string | null;
  notifyKind: string;
  wsConnected: boolean;
  hasActiveTasks: boolean;
}
export const state: AppState = {
  routes: ['tasks', 'terms', 'review', 'retranslate', 'artifacts', 'nodes', 'proxy', 'logs', 'audit'],
  termScopeFilter: 'global',
  PAGE_SIZE: 10,
  pageState: { tasks: 1, terms: 1, review: 1, retranslate: 1, nodes: 1, subs: 1, cand: 1, full: 1, artifacts: 1, logs: 1, audit: 1 },
  pageSizes: { terms: 10, review: 10, retranslate: 10 },
  logsPageSize: 20,
  auditPageSize: 20,
  proxyEditing: false,
  lastTasksSig: '',
  forceTaskRender: false,
  loadAllTimer: null,
  loadAllRunning: false,
  loadAllQueued: false,
  importJob: null,
  notifyTaskId: null,
  notifyKind: '',
  wsConnected: false,
  hasActiveTasks: false,
};

export function pageSizeFor(key: string) {
  const v = parseInt(String(state.pageSizes[key]), 10);
  return Number.isFinite(v) && v >= 1 ? Math.min(200, v) : 10;
}
