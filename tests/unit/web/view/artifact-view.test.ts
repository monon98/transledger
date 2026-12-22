import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_PREFS_KEY,
  DEFAULT_ARTIFACT_PREFS,
  artifactExpiryHint,
  artifactStatus,
  artifactSummaryText,
  artifactTaskText,
  artifactTypeLabel,
  formatArtifactTime,
  parseArtifactItem,
  parseArtifactListResponse,
  parseArtifactPrefs,
  parseArtifactRetentionResponse,
  serializeArtifactPrefs,
  validateArtifactRetentionInput,
} from '../../../../web/src/view/artifact-view.js';
import { parseContentDispositionFilename } from '../../../../web/src/format/download-format.js';

describe('artifact view preferences and retention validation', () => {
  it('serializes and restores whitelisted preferences only', () => {
    expect(ARTIFACT_PREFS_KEY).toBe('translate.artifactsPrefs.v1');
    const serialized = serializeArtifactPrefs({ pageSize: 50, format: 'zip' });
    expect(parseArtifactPrefs(serialized)).toEqual({ pageSize: 50, format: 'zip' });
    expect(parseArtifactPrefs('{"pageSize":333,"format":"exe"}')).toEqual(DEFAULT_ARTIFACT_PREFS);
    expect(parseArtifactPrefs('{"pageSize":"100","format":"txt"}')).toEqual({ pageSize: 100, format: 'txt' });
    expect(parseArtifactPrefs('not json')).toEqual(DEFAULT_ARTIFACT_PREFS);
    expect(parseArtifactPrefs(null)).toEqual(DEFAULT_ARTIFACT_PREFS);
    expect(parseArtifactPrefs('[]')).toEqual(DEFAULT_ARTIFACT_PREFS);
  });

  it('accepts integer retention days within 1..3650 only', () => {
    expect(validateArtifactRetentionInput('7')).toEqual({ ok: true, value: 7 });
    expect(validateArtifactRetentionInput(' 3650 ')).toEqual({ ok: true, value: 3650 });
    for (const bad of ['', '   ', '0', '-1', '1.5', '3651', '1e2', '7天', '99999999999999999999']) {
      const result = validateArtifactRetentionInput(bad);
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });

  it('rejects malformed retention responses', () => {
    expect(parseArtifactRetentionResponse({ ok: true, retentionDays: 14 })).toEqual({ saved: true, retentionDays: 14 });
    expect(parseArtifactRetentionResponse({ ok: false, retentionDays: 14 })).toEqual({ saved: false, retentionDays: 14 });
    for (const raw of [null, {}, { ok: true, retentionDays: 0 }, { ok: true, retentionDays: 'abc' }]) {
      const result = parseArtifactRetentionResponse(raw);
      expect(result.saved).toBe(false);
      expect(result.retentionDays).toBe(7);
    }
  });
});

describe('artifact list parsing and display rules', () => {
  it('normalizes items, drops malformed rows and keeps server pagination', () => {
    const parsed = parseArtifactListResponse({
      items: [
        {
          id: 'art-1', taskId: 'task-1', taskName: '报告任务', fileName: 'report.json', sizeBytes: 2048,
          targetLang: 'en', createdAt: 1000, expiresAt: 2000, available: true,
        },
        { id: '', fileName: 'bad.txt' },
        { id: 'art-2', fileName: 'missing.zip', available: false, sizeBytes: -9 },
      ],
      total: 8,
      limit: 2,
      offset: 4,
      page: 3,
      retentionDays: 10,
    });
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toMatchObject({
      id: 'art-1', taskId: 'task-1', taskName: '报告任务', fileName: 'report.json', sourceFileName: 'report.json',
      targetLang: 'en', sizeBytes: 2048, createdAt: 1000, expiresAt: 2000,
      downloadUrl: '/artifacts/art-1/download', available: true,
    });
    expect(parsed.items[1]).toMatchObject({ id: 'art-2', sourceFileName: 'missing.zip', sizeBytes: 0, available: false, createdAt: null });
    expect(parsed).toMatchObject({ total: 8, limit: 2, offset: 4, page: 3, pageSize: 2, hasMore: true, retentionDays: 10 });
  });

  it('falls back safely when the payload is incomplete', () => {
    const parsed = parseArtifactListResponse({ items: [{ id: 'x', fileName: 'x.txt' }] });
    expect(parsed).toMatchObject({ total: 1, limit: 20, offset: 0, page: 1, pageSize: 20, hasMore: false, retentionDays: 7 });
    expect(parseArtifactItem('bad')).toBeNull();
    expect(parseArtifactItem({ id: 'x' })).toBeNull();
    expect(parseArtifactListResponse(null)).toMatchObject({ items: [], total: 0, limit: 20, page: 1 });
  });

  it('formats type, status, expiry and summary consistently', () => {
    expect(artifactTypeLabel('bundle.tar.gz')).toBe('GZ');
    expect(artifactTypeLabel('README')).toBe('其他');
    expect(formatArtifactTime(null)).toBe('—');
    expect(formatArtifactTime(Number.NaN)).toBe('—');
    expect(formatArtifactTime(Date.UTC(2026, 0, 2, 3, 4, 5))).not.toBe('—');
    expect(artifactStatus({ available: true, expiresAt: 1001 }, 1000)).toMatchObject({ key: 'available', label: '可下载' });
    expect(artifactStatus({ available: false, expiresAt: 1001 }, 1000)).toMatchObject({ key: 'missing', label: '文件缺失' });
    expect(artifactStatus({ available: true, expiresAt: 1000 }, 1000)).toMatchObject({ key: 'expired', label: '已过期' });
    expect(artifactExpiryHint({ createdAt: 0, expiresAt: 1000 + 2 * 86400000 + 60000 }, 1000)).toBe('剩余约 2 天');
    expect(artifactExpiryHint({ createdAt: 0, expiresAt: 1000 + 3 * 3600000 }, 1000)).toBe('剩余约 3 小时');
    expect(artifactExpiryHint({ createdAt: 0, expiresAt: 1000 }, 1000)).toBe('已到期');
    expect(artifactExpiryHint({ createdAt: 0, expiresAt: null }, 1000)).toBe('到期时间未知');
    expect(artifactTaskText({ taskId: null, taskName: null })).toEqual({ name: '', id: '' });
    expect(artifactSummaryText({
      total: 3, items: [{ id: 'a' }, { id: 'b' }] as never, offset: 0, retentionDays: 7,
    }, true)).toBe('共 3 条匹配产物，当前显示 1–2 条；保留期 7 天');
    expect(artifactSummaryText({ total: 0, items: [], offset: 0, retentionDays: 7 }, true)).toBe('没有符合当前筛选条件的产物');
    expect(artifactSummaryText({ total: 0, items: [], offset: 0, retentionDays: 7 }, false)).toBe('当前没有保留中的产物');
  });
});

describe('download filename parsing', () => {
  it('prefers RFC 5987 filename* and decodes non-ASCII names', () => {
    const header = `attachment; filename="report.json"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%28%E7%BB%93%E6%9E%9C%29.json`;
    expect(parseContentDispositionFilename(header, 'fallback.json')).toBe('报告 (结果).json');
  });

  it('handles quoted and plain fallbacks and removes unsafe path/control characters', () => {
    expect(parseContentDispositionFilename('attachment; filename="a\\"b \\\\ c.txt"', 'x')).toBe('a"b _ c.txt');
    expect(parseContentDispositionFilename('attachment; filename=plain.txt', 'x')).toBe('plain.txt');
    expect(parseContentDispositionFilename('attachment; filename="../evil\n.txt"', 'x')).toBe('_evil.txt');
    expect(parseContentDispositionFilename('attachment; filename*=UTF-8\'\'%E0%A4%A', 'fallback.json')).toBe('fallback.json');
    expect(parseContentDispositionFilename('', '../bad/name.txt')).toBe('_bad_name.txt');
    expect(parseContentDispositionFilename(null, '...')).toBe('artifact');
  });
});
