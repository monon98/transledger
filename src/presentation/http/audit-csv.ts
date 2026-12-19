/**
 * 审计日志 CSV 导出格式：全字段、RFC 4180 引号转义与 CRLF；
 * 对可能被表格软件当公式的文本前置单引号，纯数字时间戳保持原样。
 */
import type { AuditRow } from '../../infrastructure/storage/repositories/audit.js';

export const AUDIT_CSV_HEADER = ['id', 'ts', 'task_id', 'actor', 'action', 'target', 'result', 'meta'] as const;

const FORMULA_PREFIX = /^[\t\r ]*[=+\-@]/;

function csvCell(value: unknown, protectFormula: boolean): string {
  if (value === null || value === undefined) return '""';
  let text = String(value);
  if (protectFormula && FORMULA_PREFIX.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** 返回不含 BOM 的 CSV 文本（末尾带 CRLF），路由层负责加 UTF-8 BOM。 */
export function auditRowsToCsv(rows: AuditRow[]): string {
  const lines = [AUDIT_CSV_HEADER.map((h) => `"${h}"`).join(',')];
  for (const row of rows) {
    const ts = row.ts;
    const numericTs = typeof ts === 'number' && Number.isFinite(ts);
    lines.push([
      csvCell(row.id, true),
      numericTs ? `"${ts}"` : csvCell(ts, true),
      csvCell(row.task_id, true),
      csvCell(row.actor, true),
      csvCell(row.action, true),
      csvCell(row.target, true),
      csvCell(row.result, true),
      csvCell(row.meta, true),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
