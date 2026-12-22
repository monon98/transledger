import { basename as pathBasename, join as pathJoin } from 'node:path';

export type ExportRow = { idx?: unknown; source?: unknown; target?: unknown; state?: unknown; origin?: unknown };

// 导出格式：{原文: 译文} 映射对象（同原文后写覆盖先写；无原文的行跳过）
export const buildExportMap = (rows: ExportRow[]): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const r of rows) {
    if (!r.source || !r.target || r.state === 'untranslated' || r.state === 'failed') continue;
    // no_translation、kept_original、retranslated（待选择）也导出（target=原文）
    map[String(r.source)] = String(r.target);
  }
  return map;
};

// 普通 JSON 保形：清单 format=json 时按源骨架模板回填（与 ZIP 内 JSON 同一渲染）
export const readJsonSkeleton = async (taskId: string): Promise<{ kind: 'json-array' | 'json-map'; text: string; name: string } | null> => {
  try {
    const fsP = await import('node:fs/promises');
    const man = JSON.parse(await fsP.readFile(`data/tasks/${taskId}/manifest.json`, 'utf-8')) as { format?: unknown; files?: Array<{ kind?: unknown; skeletonFile?: unknown; name?: unknown }> };
    const rec = man.format === 'json' && Array.isArray(man.files) ? man.files[0] : undefined;
    if (!rec || (rec.kind !== 'json-array' && rec.kind !== 'json-map') || typeof rec.skeletonFile !== 'string') return null;
    const text = await fsP.readFile(pathJoin('data', 'tasks', taskId, pathBasename(rec.skeletonFile)), 'utf-8');
    return { kind: rec.kind, text, name: typeof rec.name === 'string' && rec.name ? rec.name : `${taskId}.json` };
  } catch { return null; }
};
