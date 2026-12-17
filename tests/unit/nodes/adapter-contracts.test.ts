import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/infrastructure/proxy/proxy-fetch.js', () => ({ proxyFetch: vi.fn() }));

import { proxyFetch } from '../../../src/infrastructure/proxy/proxy-fetch.js';
import { GoogleFreeNode } from '../../../src/infrastructure/nodes/free/google-node.js';
import { GoogleInternalNode } from '../../../src/infrastructure/nodes/free/google-internal-node.js';
import { BingNode } from '../../../src/infrastructure/nodes/free/bing-node.js';

const mockFetch = vi.mocked(proxyFetch);

function res(json: unknown, status = 200): Response {
  return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => mockFetch.mockReset());

describe('google-free adapter contract', () => {
  it('joins translated segments from gtx shape', async () => {
    mockFetch.mockResolvedValue(res([[['你好', 'Hello', null, null, 1], ['世界', ' world', null, null, 1]], null, []]));
    const r = await new GoogleFreeNode().translate({ text: 'Hello world', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r).toEqual({ text: '你好世界', ok: true });
  });

  it('joins segments with real gtx trailing language code and extra fields', async () => {
    mockFetch.mockResolvedValue(res([
      [['你好', 'Hello', null, null, 1], ['世界', ' world', null, null, 1]],
      null,
      'en',
      null,
      null,
      null,
      1,
    ]));
    const r = await new GoogleFreeNode().translate({ text: 'Hello world', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r).toEqual({ text: '你好世界', ok: true });
  });

  it('HTTP error returns status', async () => {
    mockFetch.mockResolvedValue(res({}, 500));
    const r = await new GoogleFreeNode().translate({ text: 'x', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(500);
  });

  it('empty segments -> not ok', async () => {
    mockFetch.mockResolvedValue(res([null, null, []]));
    const r = await new GoogleFreeNode().translate({ text: 'x', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
  });

  it('invalid JSON body -> error', async () => {
    mockFetch.mockResolvedValue(new Response('not-json{', { status: 200 }));
    const r = await new GoogleFreeNode().translate({ text: 'x', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
});

describe('google-internal adapter contract', () => {
  it('joins data[0][0] string parts', async () => {
    mockFetch.mockResolvedValue(res([[['你好', '，世界']]]));
    const r = await new GoogleInternalNode().translate({ text: 'Hello world', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r).toEqual({ text: '你好，世界', ok: true });
  });

  it('bare string payload passthrough', async () => {
    mockFetch.mockResolvedValue(res('你好'));
    const r = await new GoogleInternalNode().translate({ text: 'Hello', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r).toEqual({ text: '你好', ok: true });
  });

  it('empty array -> empty response error', async () => {
    mockFetch.mockResolvedValue(res([]));
    const r = await new GoogleInternalNode().translate({ text: 'Hello', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('empty response');
  });

  it('HTTP 429 returns status', async () => {
    mockFetch.mockResolvedValue(res({}, 429));
    const r = await new GoogleInternalNode().translate({ text: 'Hello', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(429);
  });
});

describe('bing adapter contract', () => {
  const page = 'x IG:"IG123" data-iid="IID456" params_AbusePreventionHelper = ["KEY789","TOKEN000",0]; y';

  it('bad config page -> parse error', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>none</html>', { status: 200 }));
    const r = await new BingNode().translate({ text: 'Hello', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Failed to parse Bing translator config');
  });

  it('config fetch then ttranslatev3 flow, second call uses cache', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(page, { status: 200 }))
      .mockResolvedValueOnce(res([{ translations: [{ text: '你好' }] }]))
      .mockResolvedValueOnce(res([{ translations: [{ text: '世界' }] }]));
    const node = new BingNode();
    const r1 = await node.translate({ text: 'Hello', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r1).toEqual({ text: '你好', ok: true });
    const r2 = await node.translate({ text: 'World', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r2).toEqual({ text: '世界', ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('empty text short-circuits without fetch', async () => {
    const r = await new BingNode().translate({ text: '   ', sourceLang: 'en', targetLang: 'zh-CN' });
    expect(r).toEqual({ text: '', ok: true });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
