import { describe, it, expect, beforeEach, vi } from 'vitest';

// DOM stub harness for loading real browser modules in Node/vitest.
function makeEl() {
  const el: any = {
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    files: [],
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    _listeners: {},
    addEventListener(type: string, fn: any) {
      (this._listeners[type] ||= []).push(fn);
    },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
    appendChild() {},
    remove() {},
  };
  return el;
}

const elements = new Map<string, any>();
function getElementById(id: string) {
  if (!elements.has(id)) elements.set(id, makeEl());
  return elements.get(id);
}

(globalThis as any).document = {
  getElementById,
  createElement: () => makeEl(),
  querySelectorAll: () => [],
  addEventListener: () => {},
  body: makeEl(),
  activeElement: null,
};
(globalThis as any).window = globalThis;
(globalThis as any).addEventListener = () => {};
(globalThis as any).removeEventListener = () => {};
(globalThis as any).location = { protocol: 'http:', host: 'localhost', hash: '#/tasks' };
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
(globalThis as any).WebSocket = class { onmessage: any = null; };
(globalThis as any).confirm = () => true;
(globalThis as any).alert = () => {};
(globalThis as any).setInterval = () => 0 as any;
(globalThis as any).clearInterval = () => {};
(globalThis as any).URL = { createObjectURL: () => '', revokeObjectURL: () => {} };

let fetchImpl: (url: any, opts?: any) => Promise<any> = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] });
(globalThis as any).fetch = (url: any, opts?: any) => fetchImpl(url, opts);

function setFetch(impl: any) { fetchImpl = impl; }

const stateMod = await import('../../../web/src/state');
const appMod = await import('../../../web/src/main');
const tasksPage = await import('../../../web/src/pages/tasks');
const state = stateMod.state;
const runtimeCtx = { state } as any;

function resetState() {
  state.loadAllTimer = null;
  state.loadAllRunning = false;
  state.loadAllQueued = false;
  state.PAGE_SIZE = 10;
  state.pageState = { tasks: 1, terms: 1, audit: 1, logs: 1, review: 1, retranslate: 1 };
  state.importJob = null;
  tasksPage.leaveTasks();
  elements.clear();
}

beforeEach(() => {
  resetState();
});

describe('frontend runtime smoke', () => {
  it('scheduleLoadAll coalesces and runs loadAll once per window', async () => {
    let fetchCalls = 0;
    setFetch(async (url: string) => {
      fetchCalls++;
      if (String(url).includes('/auth/login')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 't' }) };
      if (String(url).includes('entry-concurrency')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ value: 5 }) };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
    });

    // multiple schedules while timer pending should not create multiple timers
    appMod.scheduleLoadAll(0);
    const firstTimer = state.loadAllTimer;
    appMod.scheduleLoadAll(0);
    appMod.scheduleLoadAll(0);
    expect(state.loadAllTimer).toBe(firstTimer);

    // 轮询等待定时器执行完（固定睡眠在重载下可能假阴性）
    await vi.waitFor(() => expect(state.loadAllTimer).toBeNull(), { timeout: 5000, interval: 10 });

    const afterFirst = fetchCalls;
    // a new schedule after completion runs again
    appMod.scheduleLoadAll(0);
    await vi.waitFor(() => expect(fetchCalls).toBeGreaterThan(afterFirst), { timeout: 5000, interval: 10 });
  });

  it('loadTasks same JSON different page re-renders new page', async () => {
    const tasks = [{ id: 'task-one', status: 'pending', progress: '0/1' }, { id: 'task-two', status: 'pending', progress: '0/1' }];
    setFetch(async (url: string) => {
      if (String(url).includes('/auth/login')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 't' }) };
      if (String(url).includes('/tasks')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => tasks };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
    });

    state.PAGE_SIZE = 1;
    state.pageState.tasks = 1;
    tasksPage.enterTasks(runtimeCtx);
    const body = getElementById('tasksBody');
    await vi.waitFor(() => expect(body.innerHTML).toContain('task-two'));
    state.pageState.tasks = 2;
    await appMod.loadTasks();
    expect(body.innerHTML).toContain('task-one');
    expect(body.innerHTML).not.toContain('task-two');
    tasksPage.leaveTasks();
  });

  it('unchanged data skips rendering while a forced load restores the rows', async () => {
    const tasks = [{ id: 'task-fixed', status: 'pending', progress: '0/1' }];
    setFetch(async (url: string) => {
      if (String(url).includes('/auth/login')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 't' }) };
      if (String(url).includes('/tasks')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => tasks };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
    });

    state.pageState.tasks = 1;
    tasksPage.enterTasks(runtimeCtx);
    const body = getElementById('tasksBody');
    await vi.waitFor(() => expect(body.innerHTML).toContain('task-fixed'));
    body.innerHTML = 'unchanged-marker';
    await appMod.loadTasks();
    expect(body.innerHTML).toBe('unchanged-marker');
    await appMod.loadTasks(true);
    expect(body.innerHTML).toContain('task-fixed');
    tasksPage.leaveTasks();
  });

  it('waitForImportCompletion returns when task not importing', async () => {
    state.importJob = { taskId: 'imp-1', done: false, failed: false };
    setFetch(async (url: string) => {
      if (String(url).includes('/auth/login')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 't' }) };
      if (String(url).includes('/tasks/imp-1/progress')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
      if (String(url).includes('/tasks')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [{ id: 'imp-1', status: 'pending' }] };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
    });

    const res = await appMod.waitForImportCompletion('imp-1');
    expect(res).toBeTruthy();
    expect((res as any).ok).toBe(true);
  });

  it('waitForImportCompletion returns immediately when importJob.done', async () => {
    state.importJob = { taskId: 'imp-2', done: true, failed: false };
    setFetch(async (url: string) => {
      if (String(url).includes('/auth/login')) return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ token: 't' }) };
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => [] };
    });

    const res = await appMod.waitForImportCompletion('imp-2');
    expect((res as any).ok).toBe(true);
  });
});
