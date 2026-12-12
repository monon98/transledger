// DOM property convenience augmentations for the translate web client.
declare global {
  interface AppContext {
    state: unknown;
    api: (path: string, opts?: RequestInit) => Promise<unknown>;
    esc: (...args: unknown[]) => string;
    formatBytes: (n: unknown) => string;
    showToast: (...args: unknown[]) => void;
    pager: typeof import('../ui').pager;
    pageSizeFor: (key: string) => number;
    loadNodes: () => unknown;
    loadTasks: (force?: unknown) => unknown;
    loadGlossary: () => unknown;
    loadAudit: () => unknown;
    loadLogs: () => unknown;
    loadProxy: () => unknown;
    loadReview: (taskId?: unknown) => unknown;
    loadRetranslate: (taskId?: unknown) => unknown;
    loadArtifacts: () => unknown;
    loadAll: () => unknown;
    scheduleLoadAll: (delay?: number) => unknown;
  }
  interface HTMLElement {
    value?: string;
    checked?: boolean;
    files?: FileList | null;
    disabled?: boolean;
    _timer?: ReturnType<typeof setTimeout>;
  }
  interface Element {
    dataset: DOMStringMap;
    click(): void;
    disabled?: boolean;
  }
  interface EventTarget {
    value?: string;
    checked?: boolean;
    type?: string;
    key?: string;
    dataset?: DOMStringMap;
  }
  interface Event {
    key?: string;
    dataset?: DOMStringMap;
  }
}
export {};
