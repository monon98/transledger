import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import type { Logger } from 'pino';
import type { createTaskImportService } from '../../../application/task/task-import-service.js';
import type { createRunTranslationService } from '../../../application/translation/run-translation.js';
import { buildDefaultTaskName } from '../../../application/task/task-name.js';
import { processZipBuffer, ZipImportError, type ZipFileRecord, type ZipManifest, type ZipSkippedFileRecord } from '../../../application/format/zip.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join as pathJoin } from 'node:path';

type ImportBody = { entries?: unknown; baseTaskId?: unknown; base_task_id?: unknown; targetLang?: unknown; skipTermAnalysis?: unknown; forceReanalyzeTerms?: unknown; fileName?: unknown; sourceFileName?: unknown; filename?: unknown; source_file_name?: unknown; name?: unknown; taskName?: unknown; id?: unknown; profile?: unknown; format?: unknown; rvpackerTemplate?: unknown; jsonSkeleton?: unknown; jsonKind?: unknown };
import { insertImportingTask, getTaskStatus, getTaskTargetLang } from '../../../infrastructure/storage/repositories/tasks.js';
import { normalizeTargetLang, unsupportedTargetLangMessage, type TargetLangCode } from '../../../domain/translation/languages.js';
import { getDefaultTargetLang } from '../../../infrastructure/storage/repositories/settings.js';
import { listLedgerSourcesByTask } from '../../../infrastructure/storage/repositories/ledger.js';
import { getCheckpointData } from '../../../infrastructure/storage/repositories/checkpoint.js';
import { CheckpointPayloadSchema, type CheckpointPayload } from '../../../infrastructure/storage/checkpoint.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { pathParamsSchema } from '../schemas/common.js';

export interface TaskImportRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  log: Logger;
  sanitizeName: (value: unknown) => string;
  errMsg: (e: unknown) => string;
  importingTasks: Set<string>;
  runningTasks: Set<string>;
  runTaskImport: ReturnType<typeof createTaskImportService>['runTaskImport'];
  runTermExtraction: ReturnType<typeof createTaskImportService>['runTermExtraction'];
  runTranslationService: ReturnType<typeof createRunTranslationService>;
  broadcastImportProgress: (id: string, stage: string, done: number, total: number) => void;
  setImportCheckpoint: (id: string, stage: string, data: unknown) => void;
}

export const registerTaskImportRoutes = (ctx: TaskImportRouteDeps): void => {
  const {
    app, storage, broadcast, log, sanitizeName, errMsg,
    importingTasks, runningTasks, runTaskImport, runTermExtraction, runTranslationService, broadcastImportProgress, setImportCheckpoint,
  } = ctx;

    app.post('/tasks', { schema: { tags: ['任务'], summary: '创建任务并导入词条', body: { type: 'object', properties: { entries: { type: 'array', items: { type: 'object' }, description: '待导入词条数组；每项可含 idx（序号）、source（原文，须非空）、target（已有译文）、kind（文本类型）、inGame（布尔，文本分类提示）' }, baseTaskId: { type: 'string', description: '基任务 ID，用于增量复用译文并约束目标语言' }, base_task_id: { type: 'string', description: 'baseTaskId 的 snake_case 别名' }, targetLang: { type: 'string', description: '目标语言码（须受支持）；显式传入时须与基任务一致，缺省取基任务语言或全局默认' }, skipTermAnalysis: { type: 'boolean', description: 'true 时跳过导入后的自动术语提取' }, forceReanalyzeTerms: { type: 'boolean', description: 'true 时即使已有术语分析结果也强制重新提取' }, fileName: { type: 'string', description: '源文件名（用于生成默认任务名与导出骨架名，优先级最高）' }, sourceFileName: { type: 'string', description: 'fileName 的兼容别名' }, filename: { type: 'string', description: 'fileName 的兼容别名' }, source_file_name: { type: 'string', description: 'sourceFileName 的 snake_case 别名' }, name: { type: 'string', description: '任务显示名；缺省由源文件名加时间戳生成' }, taskName: { type: 'string', description: 'name 的兼容别名' }, id: { type: 'string', description: '显式任务 ID（经清洗）；缺省由默认任务名生成，重复返回 409' }, profile: { type: 'string', description: '处理配置名，缺省 default' }, format: { type: 'string', description: '源格式提示：json（默认）/txt/rvpacker-txt；影响文本分类与模板导出' }, rvpackerTemplate: { type: 'object', description: 'RV 提取模板对象（含 separator 等分隔配置）；txt 格式导出时用于按原结构回填' }, jsonSkeleton: { type: 'string', description: 'JSON 源文件骨架原文；json 格式下用于保结构回填导出' }, jsonKind: { type: 'string', description: 'JSON 骨架类型：json-array 或 json-map' } } } } }, async (req, reply) => {
      const body = req.body as ImportBody | null;
      const rawTargetLang = body?.targetLang;
      const hasExplicitTargetLang = rawTargetLang !== undefined && rawTargetLang !== null && String(rawTargetLang).trim() !== '';
      const explicitTargetLang = hasExplicitTargetLang ? normalizeTargetLang(rawTargetLang) : null;
      if (hasExplicitTargetLang && !explicitTargetLang) {
        return reply.code(400).send({ ok: false, error: 'unsupported-target-lang', message: unsupportedTargetLangMessage(rawTargetLang) });
      }
      const baseTaskId = typeof (body?.baseTaskId ?? body?.base_task_id) === 'string' && String(body?.baseTaskId ?? body?.base_task_id).trim() ? String(body?.baseTaskId ?? body?.base_task_id) : undefined;
      const baseTaskTargetLang = baseTaskId ? normalizeTargetLang(getTaskTargetLang(storage.db, baseTaskId)) : null;
      if (explicitTargetLang && baseTaskTargetLang && explicitTargetLang !== baseTaskTargetLang) {
        return reply.code(400).send({ ok: false, error: 'base-task-lang-mismatch', message: `基于任务创建时目标语言必须与基任务一致（基任务为 ${baseTaskTargetLang}）` });
      }
      const targetLang: TargetLangCode = explicitTargetLang ?? baseTaskTargetLang ?? getDefaultTargetLang(storage.db);
      const sourceFileName = sanitizeName(body?.fileName ?? body?.sourceFileName ?? body?.filename ?? body?.source_file_name ?? '');
      // 默认任务名：原文件名（不含后缀）-YYMMDD.hhmmss；显式 name/taskName 优先（见下行）
      const defaultName = buildDefaultTaskName(sourceFileName);
      const name = sanitizeName(body?.name ?? body?.taskName ?? defaultName) || defaultName;
      const id = sanitizeName(body?.id ?? defaultName) || defaultName;
      try {
        insertImportingTask(storage.db, { id, profile: typeof body?.profile === 'string' && body.profile ? body.profile : 'default', name, now: Date.now(), targetLang });
      } catch (e) {
        if (errMsg(e).includes('UNIQUE') || errMsg(e).includes('constraint')) {
          return reply.code(409).send({ ok: false, error: 'task already exists', id });
        }
        throw e;
      }
      importingTasks.add(id);
      const total = Array.isArray(body?.entries) ? body.entries.length : 0;
      broadcastImportProgress(id, 'started', 0, total);
      // 快速返回任务 id：重活在响应发出后再启动（setImmediate），前端凭 id + WS 进度感知导入状态
      setImmediate(() => { void runTaskImport(id, name, body ?? {}); });
      log.info({ taskId: id, name, targetLang, entries: total, baseTaskId: baseTaskId ?? null, skipTermAnalysis: body?.skipTermAnalysis === true }, 'task import accepted');
      return { id, name, importing: true };
    });

    app.post('/tasks/import-zip', { schema: { tags: ['任务'], summary: '从 ZIP 导入任务（multipart）', description: 'multipart/form-data，含一个 zip 文件（.txt/.json 词条）与可选字段 name/taskName/目标 id/profile/targetLang/baseTaskId/skipTermAnalysis/forceReanalyzeTerms；目标语言必须与 baseTaskId 一致。成功返回 {id,name,importing:true,report}，重名/冲突 409、包体非法或无可解析文件 400。' } }, async (req, reply) => {
      // 用 parts() 顺序无关地收集字段与文件：req.file() 只保证 file 之前的字段进 fields，
      // 浏览器 FormData 先 append 文件时 baseTaskId 等字段会落在文件之后，必须遍历全部分片。
      const fields = new Map<string, string>();
      let buffer: Buffer | null = null;
      let zipFilename = '';
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const buf = await part.toBuffer().catch(() => null);
          if (buffer === null) { buffer = buf; zipFilename = part.filename; }
        } else {
          fields.set(part.fieldname, typeof part.value === 'string' ? part.value : String(part.value ?? ''));
        }
      }
      if (!zipFilename && buffer === null) return reply.code(400).send({ ok: false, error: 'missing file', message: '未收到 zip 文件' });
      if (!buffer) return reply.code(400).send({ ok: false, error: 'read-failed', message: '读取上传文件失败' });
      let result: ReturnType<typeof processZipBuffer>;
      try {
        result = processZipBuffer(buffer);
      } catch (e) {
        if (e instanceof ZipImportError) return reply.code(400).send({ ok: false, error: e.code, message: e.message });
        throw e;
      }
      if (result.totalEntries === 0) {
        return reply.code(400).send({ ok: false, error: 'no-matching-files', message: '压缩包内没有可解析的 txt/json 词条文件', report: result.report });
      }
      const fieldVal = (key: string): string | undefined => {
        const v = fields.get(key);
        return typeof v === 'string' && v ? v : undefined;
      };
      const rawTargetLang = fieldVal('targetLang');
      const explicitTargetLang = rawTargetLang ? normalizeTargetLang(rawTargetLang) : null;
      if (rawTargetLang && !explicitTargetLang) {
        return reply.code(400).send({ ok: false, error: 'unsupported-target-lang', message: unsupportedTargetLangMessage(rawTargetLang) });
      }
      const baseTaskIdField = fieldVal('baseTaskId') ?? fieldVal('base_task_id');
      const baseTaskTargetLang = baseTaskIdField ? normalizeTargetLang(getTaskTargetLang(storage.db, baseTaskIdField)) : null;
      if (explicitTargetLang && baseTaskTargetLang && explicitTargetLang !== baseTaskTargetLang) {
        return reply.code(400).send({ ok: false, error: 'base-task-lang-mismatch', message: `基于任务创建时目标语言必须与基任务一致（基任务为 ${baseTaskTargetLang}）` });
      }
      const targetLang: TargetLangCode = explicitTargetLang ?? baseTaskTargetLang ?? getDefaultTargetLang(storage.db);
      const zipBase = sanitizeName(String(zipFilename ?? '').replace(/\.zip$/i, ''));
      const defaultName = buildDefaultTaskName(zipBase);
      const name = sanitizeName(fieldVal('name') ?? fieldVal('taskName') ?? defaultName) || defaultName;
      const id = sanitizeName(fieldVal('id') ?? defaultName) || defaultName;
      try {
        insertImportingTask(storage.db, { id, profile: fieldVal('profile') ?? 'default', name, now: Date.now(), targetLang });
      } catch (e) {
        if (errMsg(e).includes('UNIQUE') || errMsg(e).includes('constraint')) {
          return reply.code(409).send({ ok: false, error: 'task already exists', id });
        }
        throw e;
      }
      const dir = pathJoin('data', 'tasks', id);
      await mkdir(dir, { recursive: true });
      const manifestFiles: ZipFileRecord[] = [];
      for (let i = 0; i < result.files.length; i++) {
        const f = result.files[i];
        if (!f) continue;
        const rec: ZipFileRecord = { ...f.record };
        if (f.template) {
          rec.templateFile = `f${i}.template.json`;
          await writeFile(pathJoin(dir, rec.templateFile), JSON.stringify(f.template));
        }
        if (f.skeleton !== undefined) {
          rec.skeletonFile = `f${i}.source.json`;
          // JSON 骨架为源文件原文（导出按模板回填保格式/键序），原样落盘不做 JSON.stringify；
          // 旧形态的非字符串骨架仍序列化保存以兼容。
          await writeFile(pathJoin(dir, rec.skeletonFile), typeof f.skeleton === 'string' ? f.skeleton : JSON.stringify(f.skeleton));
        }
        manifestFiles.push(rec);
      }
      // 跳过文件原始字节扁平落盘（skipped<i>.bin），导出时按 manifest 中的原路径完整还原。
      const skippedFiles: ZipSkippedFileRecord[] = [];
      const skippedList = result.skipped ?? [];
      for (let i = 0; i < skippedList.length; i++) {
        const s = skippedList[i];
        if (!s) continue;
        const dataFile = `skipped${i}.bin`;
        await writeFile(pathJoin(dir, dataFile), s.data);
        skippedFiles.push({ name: s.name, reason: s.reason, dataFile });
      }
      const manifest: ZipManifest = { format: 'zip', files: manifestFiles, skippedFiles };
      await writeFile(pathJoin(dir, 'manifest.json'), JSON.stringify(manifest));
      importingTasks.add(id);
      const entries = result.files.flatMap((f) => f.entries);
      broadcastImportProgress(id, 'started', 0, entries.length);
      const skipTermAnalysis = fieldVal('skipTermAnalysis') === 'true';
      const forceReanalyzeTermsField = fieldVal('forceReanalyzeTerms') === 'true';
      setImmediate(() => { void runTaskImport(id, name, { entries, format: 'zip', skipTermAnalysis, ...(baseTaskIdField ? { baseTaskId: baseTaskIdField } : {}), ...(forceReanalyzeTermsField ? { forceReanalyzeTerms: true } : {}) }); });
      log.info({ taskId: id, name, targetLang, entries: entries.length, files: manifestFiles.length }, 'zip task import accepted');
      return { id, name, importing: true, report: { files: result.report, totalEntries: result.totalEntries } };
    });

    // 重新术语分析：对存量任务（旧导入阈值等问题导致术语过少/缺失）按当前提取器重新生成术语，并更新 checkpoint 术语状态
    app.post('/tasks/:id/terms/extract', { schema: { tags: ['任务'], summary: '重新提取或补充术语', params: pathParamsSchema('id') } }, async (req: FastifyRequest<{ Params: { id: string } }>) => {
      const id = sanitizeName(req.params?.id);
      if (importingTasks.has(id)) return { ok: false, error: 'importing', message: '任务正在导入，请等待导入完成后再进行术语分析' };
      if (runningTasks.has(id)) return { ok: false, error: 'already running', message: '任务正在翻译，请先暂停后再重新进行术语分析' };
      const curStatus = getTaskStatus(storage.db, id);
      const cur = curStatus !== undefined ? { status: curStatus } : undefined;
      if (!cur) return { ok: false, error: 'not found' };
      const rows = listLedgerSourcesByTask(storage.db, id);
      const sources = rows.map((r) => String(r.source ?? ''));
      if (!sources.length) return { ok: false, error: 'no-entries', message: '任务没有可分析的源文本，无法进行术语分析' };
      // 先保留既有 checkpoint（done 时含导入计数）；提取过程中的进度广播会临时覆盖，结束后合并写回
      let prevData: CheckpointPayload | null = null;
      try { const r = getCheckpointData(storage.db, id); if (r?.data != null) { const parsed = CheckpointPayloadSchema.safeParse(JSON.parse(String(r.data))); if (parsed.success) prevData = parsed.data; } } catch (e) { logSwallowed('task-import-routes.ts', e); }
      try {
        broadcastImportProgress(id, 'terms', 0, sources.length);
        const { termCount, derivedCount } = await runTermExtraction(id, sources, (doneCount, tot) => broadcastImportProgress(id, 'terms', doneCount, tot));
        const data: CheckpointPayload = prevData && prevData.stage === 'done' ? { ...prevData } : { stage: 'done', done: sources.length, total: sources.length };
        data.stage = 'done';
        data.terms = termCount;
        data.termSkipped = false;
        delete data.termsError;
        setImportCheckpoint(id, 'imported', data);
        log.info({ taskId: id, terms: termCount, derived: derivedCount }, 'term re-extraction done');
        broadcast({ type: 'task-term-done', id, terms: termCount, derived: derivedCount });
        return { ok: true, terms: termCount, derived: derivedCount };
      } catch (e) {
        const message = errMsg(e);
        log.error({ taskId: id, error: message }, 'term re-extraction failed');
        broadcast({ type: 'task-term-error', id, error: message });
        return { ok: false, error: 'term-extract-failed', message };
      }
    });

    app.post('/tasks/:id/run', { schema: { tags: ['任务'], summary: '开始或恢复翻译', params: pathParamsSchema('id'), body: { type: 'object', properties: { targetLang: { type: 'string', description: '本次运行的目标语言码；缺省沿用任务当前目标语言' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const body = req.body as { targetLang?: unknown } | null;
      const raw = typeof body?.targetLang === 'string' ? body.targetLang.trim() : '';
      const requestedTargetLang = raw ? normalizeTargetLang(raw) : undefined;
      if (raw && !requestedTargetLang) {
        return reply.code(400).send({ ok: false, error: 'unsupported-target-lang', message: unsupportedTargetLangMessage(raw) });
      }
      return runTranslationService.runTask(String(req.params?.id ?? ''), requestedTargetLang ?? undefined);
    });
};
