import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TARGET_LANG,
  TARGET_LANGS,
  normalizeTargetLang,
  isSupportedTargetLang,
  targetLangLabel,
  unsupportedTargetLangMessage,
} from '../../../src/domain/translation/languages.js';
import { mapLang } from '../../../src/infrastructure/nodes/free/bing-node.js';

describe('target language whitelist', () => {
  it('contains 19 languages including zh-CN first and defaults to zh-CN', () => {
    expect(TARGET_LANGS).toHaveLength(19);
    expect(TARGET_LANGS[0]).toEqual({ code: 'zh-CN', label: '简体中文' });
    expect(DEFAULT_TARGET_LANG).toBe('zh-CN');
  });

  it('normalizes case and historical Chinese aliases to the whitelist codes', () => {
    expect(normalizeTargetLang('zh')).toBe('zh-CN');
    expect(normalizeTargetLang('ZH-HANS')).toBe('zh-CN');
    expect(normalizeTargetLang('zh-sg')).toBe('zh-CN');
    expect(normalizeTargetLang('zh-TW')).toBe('zh-TW');
    expect(normalizeTargetLang('zh-hant')).toBe('zh-TW');
    expect(normalizeTargetLang('zh-hk')).toBe('zh-TW');
    expect(normalizeTargetLang('JA')).toBe('ja');
    expect(normalizeTargetLang('  en  ')).toBe('en');
  });

  it('returns null for unsupported or non-string values instead of silently falling back', () => {
    expect(normalizeTargetLang('xx-XX')).toBeNull();
    expect(normalizeTargetLang('')).toBeNull();
    expect(normalizeTargetLang(null)).toBeNull();
    expect(normalizeTargetLang({ targetLang: 'ja' })).toBeNull();
    expect(isSupportedTargetLang('fr')).toBe(true);
    expect(isSupportedTargetLang('fr-CA')).toBe(false);
  });

  it('labels known codes and preserves unknown codes for display', () => {
    expect(targetLangLabel('ja')).toBe('日本語');
    expect(targetLangLabel('zh-hans')).toBe('简体中文');
    expect(targetLangLabel('legacy-x')).toBe('legacy-x');
    expect(targetLangLabel(undefined)).toBe('');
  });

  it('unsupported language message lists the supported codes', () => {
    const msg = unsupportedTargetLangMessage('xx');
    expect(msg).toContain('不支持的目标语言：xx');
    expect(msg).toContain('zh-CN');
    expect(msg).toContain('hi');
  });
});

describe('Bing language mapping', () => {
  it('maps simplified and traditional Chinese variants to Bing-ready codes', () => {
    expect(mapLang('zh')).toBe('zh-Hans');
    expect(mapLang('zh-CN')).toBe('zh-Hans');
    expect(mapLang('zh-Hans')).toBe('zh-Hans');
    expect(mapLang('zh-sg')).toBe('zh-Hans');
    expect(mapLang('zh-TW')).toBe('zh-Hant');
    expect(mapLang('zh-Hant')).toBe('zh-Hant');
    expect(mapLang('zh-HK')).toBe('zh-Hant');
    expect(mapLang('zh-MO')).toBe('zh-Hant');
  });

  it('passes non-Chinese languages through and falls back to auto-detect when empty', () => {
    expect(mapLang('ja')).toBe('ja');
    expect(mapLang('pt')).toBe('pt');
    expect(mapLang('')).toBe('auto-detect');
    expect(mapLang('auto')).toBe('auto-detect');
  });
});
