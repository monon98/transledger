/**
 * 术语与门禁只读质量报告。
 *
 * 用途：
 * 1. 对任务内 `state='retranslated'`（待选择候选译文）逐版本重新跑当前静态门禁，
 *    输出「最新候选/任一候选可通过」统计，供批量采纳前 dry-run 决策。
 * 2. 统计自动提取 fixed 术语的独立词频与词内嵌词频，标出疑似噪声术语供人工清理。
 *
 * 全程只读 SQLite，不修改任何数据。用法：
 *   npx tsx scripts/term-quality-report.ts [--db data/translate.sqlite] [--task <id>] [--out <json>] [--no-glossary]
 */
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { allowedResidueWordsFromTerms, buildSemanticCheckIndex, semanticChecks, structureChecks } from '../src/application/quality/qa-gate.js';
import { buildTermGateIndex, checkTermGateWithIndex, type TermEntry } from '../src/application/term/term-service.js';
import { isUntranslatableShape } from '../src/domain/text/special.js';
import { classifyEntryText } from '../src/domain/text/rules.js';

interface VersionRow {
  id: number;
  idx: number;
  target: string;
  node_id: string | null;
  selected: number;
  created_at: number;
}

interface LedgerRow {
  idx: number;
  source: string;
  target: string;
  error: string | null;
}

interface EffectiveTermRow {
  term: string;
  kind: 'keep' | 'fixed';
  translation: string;
  source: string;
  targetSource: string;
}

function argValue(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return '';
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`缺少 --${name} 的取值`);
  return v;
}

function csvList(value: string | null | undefined): string[] {
  return String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

const dbPath = argValue('db') || 'data/translate.sqlite';
const explicitTask = argValue('task');
const outPath = argValue('out');
const includeGlossary = !process.argv.includes('--no-glossary');
const db = new DatabaseSync(dbPath, { readOnly: true });

try {
  const taskRow = explicitTask
    ? { task_id: explicitTask }
    : (db.prepare("SELECT task_id, COUNT(*) AS c FROM ledger WHERE state='retranslated' GROUP BY task_id ORDER BY c DESC LIMIT 1").get() as { task_id?: string } | undefined);
  const taskId = String(taskRow?.task_id ?? '');
  if (!taskId) throw new Error('未找到 state=retranslated 的任务；可传 --task 指定任务');

  const stateRows = db.prepare('SELECT state, COUNT(*) AS c FROM ledger WHERE task_id=? GROUP BY state ORDER BY c DESC').all(taskId) as Array<{ state?: string; c?: number }>;
  const stateCounts = Object.fromEntries(stateRows.map((r) => [String(r.state ?? ''), Number(r.c ?? 0)]));

  // 与 run-translation 同一取数口径：任务级在前覆盖全局，精确同名去重（大小写不同保留）。
  const glossRows = db.prepare(
    "SELECT term, kind, target, source, target_source FROM glossary WHERE task_id='' OR task_id=? ORDER BY (task_id=?) DESC",
  ).all(taskId, taskId) as Array<{ term?: string; kind?: string; target?: string | null; source?: string; target_source?: string | null }>;
  const seenTerms = new Set<string>();
  const effectiveRows: EffectiveTermRow[] = [];
  for (const r of glossRows) {
    const term = String(r.term ?? '');
    if (!term || seenTerms.has(term)) continue;
    seenTerms.add(term);
    const kind: 'keep' | 'fixed' = r.kind === 'fixed' ? 'fixed' : 'keep';
    effectiveRows.push({
      term,
      kind,
      translation: String(r.target ?? term),
      source: String(r.source ?? 'extracted'),
      targetSource: String(r.target_source ?? 'auto'),
    });
  }
  const terms: TermEntry[] = effectiveRows.map((r) => ({ term: r.term, translation: r.translation, kind: r.kind }));
  const fixedTermsForQa = Object.fromEntries(
    terms.filter((t) => t.kind === 'fixed' && t.translation).map((t) => [t.term, [t.translation]]),
  );
  const coverageTerms = terms.filter((t) => t.kind === 'keep' || t.kind === 'fixed').map((t) => t.term);
  const allowedResidueWords = allowedResidueWordsFromTerms(terms);
  // 索引只建一次，逐版本复检复用（报告内术语固定不变）
  const qaOptions = { fixedTerms: fixedTermsForQa, coverageTerms, allowedResidueWords };
  const qaIndex = buildSemanticCheckIndex(qaOptions);
  const termGateIndex = buildTermGateIndex(terms);

  const evaluateCandidate = (source: string, target: string): { pass: boolean; failed: string[]; disposition?: string } => {
    const skipReason = classifyEntryText(source).skipReason;
    if (skipReason) return { pass: false, failed: [`text-rule:${skipReason}`], disposition: 'no_translation' };
    if (target === source && isUntranslatableShape(source)) return { pass: false, failed: ['untranslatable-echo'], disposition: 'kept_original' };
    const termResult = terms.length ? checkTermGateWithIndex(termGateIndex, source, target) : { ok: true, violations: [] as string[] };
    const qaResults = [
      ...structureChecks(source, target),
      ...semanticChecks(source, target, [], qaOptions, qaIndex),
    ];
    const failed = [...(termResult.ok ? [] : ['term-gate']), ...qaResults.filter((c) => !c.passed).map((c) => c.name)];
    return { pass: failed.length === 0, failed };
  };

  const rows = db.prepare("SELECT idx, source, target, error FROM ledger WHERE task_id=? AND state='retranslated' ORDER BY idx").all(taskId) as unknown as LedgerRow[];
  const versions = db.prepare('SELECT id, idx, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? ORDER BY idx, created_at, id').all(taskId) as unknown as VersionRow[];
  const versionsByIdx = new Map<number, VersionRow[]>();
  for (const v of versions) {
    const idx = Number(v.idx);
    const list = versionsByIdx.get(idx) ?? [];
    list.push(v);
    versionsByIdx.set(idx, list);
  }

  let withVersions = 0;
  let noVersions = 0;
  let selectedVersionCount = 0;
  let totalVersions = 0;
  let passVersions = 0;
  let latestPass = 0;
  let latestFail = 0;
  let anyVersionPass = 0;
  let earlierPassOnly = 0;
  let recoveredFromOldError = 0;
  const oldErrorCounts: Record<string, number> = {};
  const failCheckCounts: Record<string, number> = {};
  const dispositionCounts: Record<string, number> = {};
  const recoveredSamples: Array<Record<string, unknown>> = [];
  const failSamples: Array<Record<string, unknown>> = [];
  const earlierPassSamples: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    const idx = Number(row.idx);
    const source = String(row.source ?? '');
    const list = versionsByIdx.get(idx) ?? [];
    if (list.length === 0) { noVersions++; continue; }
    withVersions++;
    totalVersions += list.length;
    const selected = list.filter((v) => Number(v.selected) === 1);
    selectedVersionCount += selected.length;
    const evaluations = list.map((v) => ({ v, text: String(v.target ?? ''), result: evaluateCandidate(source, String(v.target ?? '')) }));
    const passing = evaluations.filter((e) => e.result.pass);
    passVersions += passing.length;
    const latest = evaluations[evaluations.length - 1]!;
    const oldError = String(row.error ?? '');
    for (const name of csvList(oldError)) oldErrorCounts[name] = (oldErrorCounts[name] ?? 0) + 1;
    if (latest.result.pass) {
      latestPass++;
      if (oldError) recoveredFromOldError++;
      if (recoveredSamples.length < 8) {
        recoveredSamples.push({ idx, oldError: oldError.slice(0, 220), source: source.slice(0, 140), target: latest.text.slice(0, 140) });
      }
    } else {
      latestFail++;
      for (const name of latest.result.failed) failCheckCounts[name] = (failCheckCounts[name] ?? 0) + 1;
      if (latest.result.disposition) dispositionCounts[latest.result.disposition] = (dispositionCounts[latest.result.disposition] ?? 0) + 1;
      if (failSamples.length < 8) {
        failSamples.push({ idx, oldError: oldError.slice(0, 220), failed: latest.result.failed, source: source.slice(0, 140), target: latest.text.slice(0, 140) });
      }
    }
    if (passing.length > 0) anyVersionPass++;
    if (!latest.result.pass && passing.length > 0) {
      earlierPassOnly++;
      if (earlierPassSamples.length < 5) {
        earlierPassSamples.push({
          idx,
          latestTarget: latest.text.slice(0, 100),
          passingTarget: passing[passing.length - 1]!.text.slice(0, 100),
          passingCount: passing.length,
          versionCount: list.length,
        });
      }
    }
  }

  const sortCounts = (obj: Record<string, number>): Array<[string, number]> => Object.entries(obj).sort((a, b) => b[1] - a[1]);
  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    db: dbPath,
    taskId,
    stateCounts,
    effectiveTerms: terms.length,
    glossary: includeGlossary ? 'see glossaryQuality' : 'skipped',
    retranslated: {
      total: rows.length,
      withVersions,
      noVersions,
      totalVersions,
      passVersions,
      selectedVersionCount,
      latestPass,
      latestFail,
      latestPassRate: withVersions ? latestPass / withVersions : 0,
      anyVersionPass,
      earlierPassOnly,
      recoveredFromOldError,
      oldErrorTop: sortCounts(oldErrorCounts).slice(0, 20),
      latestFailTop: sortCounts(failCheckCounts).slice(0, 20),
      latestFailDisposition: dispositionCounts,
      recoveredSamples,
      earlierPassSamples,
      failSamples,
    },
  };

  if (includeGlossary) {
    // 单 token 自动 fixed 术语的词频 vs 词内嵌词频（按本任务源文精确大小写统计）。
    const tokenCounts = new Map<string, number>();
    const sourceRows = db.prepare('SELECT DISTINCT source FROM ledger WHERE task_id=?').all(taskId) as Array<{ source?: string }>;
    for (const r of sourceRows) {
      for (const tok of String(r.source ?? '').match(/[A-Za-z0-9_]+/g) ?? []) {
        tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
      }
    }
    const tokens = [...tokenCounts.entries()];
    const glossaryQuality: Array<Record<string, unknown>> = [];
    for (const t of effectiveRows) {
      if (t.kind !== 'fixed' || !t.translation || !/^[A-Za-z0-9_]+$/.test(t.term)) continue;
      if (t.source === 'manual' || t.targetSource === 'manual') continue;
      const standalone = tokenCounts.get(t.term) ?? 0;
      let embedded = 0;
      for (const [tok, count] of tokens) {
        if (tok !== t.term && tok.includes(t.term)) embedded += count;
      }
      if (standalone === 0 && embedded === 0) continue;
      const suspicious = standalone === 0 || embedded > standalone;
      if (!suspicious) continue;
      let embeddedIn = '';
      for (const [tok] of tokens) {
        if (tok !== t.term && tok.includes(t.term)) { embeddedIn = tok; break; }
      }
      glossaryQuality.push({ term: t.term, target: t.translation, source: t.source, targetSource: t.targetSource, standalone, embedded, sampleToken: embeddedIn });
    }
    glossaryQuality.sort((a, b) => Number(b.embedded) - Number(a.embedded));
    report.glossaryQuality = {
      scope: 'single-token auto fixed terms (source/target_source not manual)',
      suspiciousCount: glossaryQuality.length,
      embeddedOnlyCount: glossaryQuality.filter((x) => Number(x.standalone) === 0).length,
      mostlyEmbeddedCount: glossaryQuality.filter((x) => Number(x.standalone) > 0).length,
      top: glossaryQuality.slice(0, 40),
    };
  }

  if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

  console.log(`任务 ${taskId} 状态: ${JSON.stringify(stateCounts)}；有效术语 ${terms.length}`);
  console.log(`retranslated=${rows.length} 有版本=${withVersions} 无版本=${noVersions} 版本行=${totalVersions} 通过版本=${passVersions}`);
  console.log(`最新候选通过=${latestPass} (${withVersions ? ((latestPass / withVersions) * 100).toFixed(1) : '0.0'}%) 失败=${latestFail}；任一版本通过条目=${anyVersionPass}；仅旧版本通过=${earlierPassOnly}`);
  console.log(`旧错误中可恢复=${recoveredFromOldError}；最新失败项 Top: ${JSON.stringify(sortCounts(failCheckCounts).slice(0, 12))}`);
  console.log(`旧错误 Top: ${JSON.stringify(sortCounts(oldErrorCounts).slice(0, 8))}`);
  if (includeGlossary) {
    const gq = report.glossaryQuality as { suspiciousCount: number; embeddedOnlyCount: number; mostlyEmbeddedCount: number; top: Array<Record<string, unknown>> };
    console.log(`自动 fixed 术语可疑=${gq.suspiciousCount}（仅词内嵌=${gq.embeddedOnlyCount}，以内嵌为主=${gq.mostlyEmbeddedCount}）`);
    console.log('可疑术语 Top:', JSON.stringify(gq.top.slice(0, 20)));
  }
  if (outPath) console.log(`JSON 报告: ${outPath}`);
} finally {
  db.close();
}
