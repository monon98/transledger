/**
 * 术语翻译的节点调用层：候选节点筛选、单节点超时重试、多节点并行一致优选与自动补译。
 * 由术语路由通过工厂注入存储与适配器，保留原有的超时/重试/并发采样的全部行为。
 */

import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { DEFAULT_TARGET_LANG } from '../../../../domain/translation/languages.js';
import { listEnabledNodeIds, listNodes } from '../../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../../infrastructure/nodes/factory.js';
import type { TranslationNode } from '../../../../domain/translation/node-port.js';
import { selectTermConsensus, type TermTranslationVote } from '../../../../application/term/term-consensus.js';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { errMsg } from './glossary-change-helpers.js';

const log = childLogger('daemon');

/** 术语翻译一致性优选时同时采样的翻译节点数上限。 */
const TERM_CONSENSUS_SAMPLE = 3;

export function validTermTranslation(txt: string, term: string): boolean {
  const t = txt.trim();
  if (!t || t === term.trim()) return false;
  if (t.includes('⟦')) return false;
  if (t.length > Math.max(120, term.length * 5 + 40)) return false;
  return true;
}

export interface GlossaryTermTranslatorDeps {
  storage: Storage;
  /** 测试可注入的翻译节点适配器集合；缺省按基础设施工厂构建。 */
  buildAdapters?: (() => Map<string, TranslationNode>) | undefined;
  /** 单个翻译节点术语翻译超时（毫秒），默认 15000；测试可注入短超时。 */
  termTranslateTimeoutMs?: number | undefined;
  /** 单个翻译节点术语翻译最大尝试次数（含首次），默认 5，上限 5，仅对失败/超时重试。 */
  termTranslateMaxAttempts?: number | undefined;
}

export function createGlossaryTermTranslator({ storage, buildAdapters: buildAdaptersOverride, termTranslateTimeoutMs, termTranslateMaxAttempts }: GlossaryTermTranslatorDeps) {
  const getAdapterMap = (): Map<string, TranslationNode> => (buildAdaptersOverride ? buildAdaptersOverride() : buildNodeAdapterMap());
  const TERM_TRANSLATE_TIMEOUT_MS = Math.max(1, Math.floor(termTranslateTimeoutMs ?? 15000));
  const attemptsInput = Number(termTranslateMaxAttempts ?? 5);
  const TERM_TRANSLATE_MAX_ATTEMPTS = Number.isFinite(attemptsInput)
    ? Math.max(1, Math.min(5, Math.floor(attemptsInput)))
    : 5;

  /**
   * 解析可用翻译节点顺序：优先 enabled 且未熔断/冷却的翻译节点；全部处于冷却时不拿 OPEN 翻译节点硬试，
   * 返回空让上层快速失败；数据库无匹配行时回退适配器全集顺序（测试/自定义翻译节点）。
   */
  const resolveEnabledNodeIds = (adapterMap: Map<string, TranslationNode>): string[] => {
    let matched: Array<{ id: unknown; enabled?: unknown; circuit?: unknown; cooldown_until?: unknown }> = [];
    try {
      matched = listNodes(storage.db).filter((r) => Number(r.enabled) === 1 && adapterMap.has(String(r.id)));
    } catch (e) { logSwallowed('glossary-term-translator.ts', e); }
    if (matched.length) {
      const now = Date.now();
      const available = matched.filter((r) => {
        if (String(r.circuit ?? 'CLOSED').toUpperCase() === 'OPEN') return false;
        return Number(r.cooldown_until ?? 0) <= now;
      });
      return available.map((r) => String(r.id));
    }
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db).filter((id) => adapterMap.has(id)); } catch (e) { logSwallowed('glossary-term-translator.ts', e); }
    return enabledIds.length ? enabledIds : [...adapterMap.keys()];
  };

  /** 鉴权/请求错误等不可重试错误：立即失败，避免 5 次无效重试挂起单术语翻译。 */
  const isNonRetryableTermError = (message: string): boolean => /\b(?:400|401|403|404|405|422)\b|bad request|invalid (?:input|request|param|argument|api)|unsupported|not supported|unauthorized|forbidden|not found|api[-_ ]?key|credential|authentication|鉴权|密钥|不支持/i.test(message);

  /**
   * 单个翻译节点术语翻译：统一加超时与有限重试，避免某个慢翻译节点无限挂起整个补译任务。
   * 仅对抛错、超时或适配器返回 !ok 重试；返回空译文交给上层做有效性校验。
   */
  const translateOnNode = async (adapter: TranslationNode, term: string, targetLang: string = DEFAULT_TARGET_LANG): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
    let lastErr = 'translate failed';
    for (let attempt = 1; attempt <= TERM_TRANSLATE_MAX_ATTEMPTS; attempt++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout after ${TERM_TRANSLATE_TIMEOUT_MS}ms`)), TERM_TRANSLATE_TIMEOUT_MS);
        });
        const r = await Promise.race([adapter.translate({ text: term, targetLang }), timeoutPromise]);
        if (r.ok) return { ok: true, text: r.text ?? '' };
        lastErr = r.error ?? 'translate failed';
        if (isNonRetryableTermError(lastErr)) break;
      } catch (e) {
        lastErr = errMsg(e);
        if (isNonRetryableTermError(lastErr)) break;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { ok: false, error: lastErr };
  };

  /**
   * 多个翻译节点并行翻译并按票数优选：最多采样 3 个已启用翻译节点，全部返回后按译文完全一致投票，
   * 最高票获胜；平票按翻译节点顺序取最先出现者。仅保留通过 validTermTranslation 的结果。
   */
  const translateTermConsensus = async (term: string, adapterMap?: Map<string, TranslationNode>, nodeIds?: string[], targetLang: string = DEFAULT_TARGET_LANG): Promise<
    | { ok: true; translated: string; nodeId: string; votes: number; sampled: number; unanimous: boolean; candidates: TermTranslationVote[]; attempted: string[]; errors: string[] }
    | { ok: false; error: string }
  > => {
    const map = adapterMap ?? getAdapterMap();
    const ids = (nodeIds ?? resolveEnabledNodeIds(map)).slice(0, TERM_CONSENSUS_SAMPLE);
    if (!ids.length) return { ok: false, error: 'no enabled node' };
    const errors: string[] = [];
    const results = await Promise.all(ids.map(async (nid) => {
      const ad = map.get(nid);
      if (!ad) return null;
      const tr = await translateOnNode(ad, term, targetLang);
      if (!tr.ok) { errors.push(`${nid}: ${tr.error}`); return null; }
      const translated = tr.text.trim();
      if (!validTermTranslation(translated, term)) { errors.push(`${nid}: invalid translation`); return null; }
      return { nodeId: nid, translated };
    }));
    const consensus = selectTermConsensus(results.filter((r): r is { nodeId: string; translated: string } => !!r));
    if (!consensus) return { ok: false, error: errors[0] ?? 'translate failed' };
    if (consensus.sampled > 1 && !consensus.unanimous) {
      log.info({ term, candidates: consensus.candidates, sampled: consensus.sampled }, 'term translation disagreement; picked highest votes by node order');
    }
    if (errors.length) log.warn({ term, attempted: ids, sampled: consensus.sampled, errors }, 'term translation partial failure');
    return { ok: true, ...consensus, attempted: ids, errors };
  };

  /** 服务端术语自动补译：并行采样最多 3 个已启用翻译节点并取最高票译文。 */
  const autoTranslateTerm = async (term: string, targetLang: string = DEFAULT_TARGET_LANG): Promise<
    | { ok: true; translated: string; nodeId: string; votes: number; sampled: number; unanimous: boolean; candidates: TermTranslationVote[] }
    | { ok: false; error: string }
  > => {
    const r = await translateTermConsensus(term, undefined, undefined, targetLang);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, translated: r.translated, nodeId: r.nodeId, votes: r.votes, sampled: r.sampled, unanimous: r.unanimous, candidates: r.candidates };
  };

  return { getAdapterMap, resolveEnabledNodeIds, translateOnNode, translateTermConsensus, autoTranslateTerm };
}

export type GlossaryTermTranslator = ReturnType<typeof createGlossaryTermTranslator>;
