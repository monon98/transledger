import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerRoutes, type RouteContext } from '../../../src/presentation/http/routes.js';
import { parseRvpackerTxt } from '../../../src/application/format/rvpacker-txt.js';

function fakeReply() {
  const r: any = {
    status: 200,
    payload: undefined,
    code(c: number) { r.status = c; return r; },
    send(p: any) { r.payload = p; return r; },
    header() { return r; },
    type() { return r; },
  };
  return r;
}

describe('rvpacker-txt import/export integration', () => {
  let tmpDir: string;
  let storage: ReturnType<typeof createStorage>;
  let ctx: RouteContext;
  let handlers: Map<string, any>;
  const createdFiles: string[] = [];

  const track = (p: string) => createdFiles.push(p);

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'rvpacker-int-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    handlers = new Map();
    const capture = (method: string) => (path: string, ...args: any[]) => {
      handlers.set(`${method} ${path}`, args[args.length - 1]);
    };
    const fakeApp: any = { get: capture('GET'), post: capture('POST'), delete: capture('DELETE') };
    ctx = registerRoutes(fakeApp, storage);
    mkdirSync(join(process.cwd(), 'data', 'tasks'), { recursive: true });
    mkdirSync(join(process.cwd(), 'data', 'output'), { recursive: true });
  });

  afterAll(() => {
    for (const f of createdFiles) { try { if (existsSync(f)) unlinkSync(f); } catch {} }
    try { storage.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips comments, multi-slot, escapes and simulated translations', async () => {
    const sample = [
      '<!>注释行',
      '<!>IN-GAME DISPLAYED NAME: Sword<#>剑',
      'A<#>一<#><#>三',
      'NoSep',
      'Esc<#>target with \\# escape',
    ].join('\r\n') + '\r\n';

    const parsed = parseRvpackerTxt(sample);
    const id = `rvp-int-${Date.now()}`;
    track(join(process.cwd(), 'data', 'tasks', `${id}.json`));
    track(join(process.cwd(), 'data', 'tasks', `${id}.rvpacker.json`));
    track(join(process.cwd(), 'data', 'output', `${id}.txt`));

    const post = handlers.get('POST /tasks');
    const reply = fakeReply();
    const res = await post({ body: { id, entries: parsed.entries, format: 'rvpacker-txt', rvpackerTemplate: parsed.template, skipTermAnalysis: true } }, reply);
    const payload = res === reply ? reply.payload : res;
    expect(payload.id).toBe(id);
    await ctx.whenImportSettled(id);

    const db = storage.db as any;
    // 模拟翻译回填：A 目标更新为新译文；Esc 目标含真实换行，导出时应转义为 \#
    db.prepare('UPDATE ledger SET target=?, ok=1 WHERE task_id=? AND idx=?').run('新三', id, 1);
    db.prepare('UPDATE ledger SET target=?, ok=1 WHERE task_id=? AND idx=?').run('新\n行', id, 3);

    const exportHandler = handlers.get('GET /tasks/:id/export');
    const exportReply = fakeReply();
    const exportRes = await exportHandler({ params: { id }, query: { format: 'rvpacker-txt' } }, exportReply);
    const text = (exportRes === exportReply ? exportReply.payload : exportRes) as string;
    expect(typeof text).toBe('string');

    const outLines = text.split(/\r\n|\n|\r/);
    const srcLines = sample.split(/\r\n|\n|\r/);
    expect(outLines).toHaveLength(srcLines.length);

    // 注释行字节级不变
    expect(text).toContain('<!>注释行\r\n');

    // 多槽位：仅最后一槽被回填，前面槽位保留
    const aLine = outLines.find((l: string) => l.startsWith('A<#>'))!;
    expect(aLine).toBe('A<#>一<#><#>新三');

    // IN-GAME 前缀保留
    const inGameLine = outLines.find((l: string) => l.startsWith('<!>IN-GAME'))!;
    expect(inGameLine.startsWith('<!>IN-GAME DISPLAYED NAME: Sword<#>')).toBe(true);

    // 真实换行被转义，不产生额外行
    const escLine = outLines.find((l: string) => l.startsWith('Esc<#>'))!;
    expect(escLine).toBe('Esc<#>新\\#行');
    expect(escLine).not.toContain('\n');

    // 无分隔符行保持原样（未翻译）
    expect(outLines).toContain('NoSep');

    // 导出文件已落盘
    expect(existsSync(join(process.cwd(), 'data', 'output', `${id}.txt`))).toBe(true);
  });
});
