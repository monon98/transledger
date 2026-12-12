/**
 * 应用层：任务默认命名规则。
 *
 * 默认任务名 = 原文件名（不含后缀）+ `-YYMMDD.hhmmss`（本地时间）；
 * 无文件名时以 `task` 为基名。显式传入的 name/taskName 优先，不走本规则。
 */

/** 去除文件名后缀：保留最后一个点之前的部分；点在首字符（隐藏文件）或无点时原样。 */
export const stripFileExtension = (fileName: string): string => {
  const base = String(fileName ?? '').trim();
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
};

/** YYMMDD.hhmmss 时间戳（本地时间，恒定 13 字符）。 */
export const formatTaskStamp = (date: Date): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const ymd = `${pad(date.getFullYear() % 100)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const hms = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${ymd}.${hms}`;
};

/** 构建默认任务名：`<原文件名（不含后缀）>-YYMMDD.hhmmss`，无文件名时基名为 `task`。 */
export function buildDefaultTaskName(fileName: unknown, date: Date = new Date()): string {
  const base = stripFileExtension(String(fileName ?? '')) || 'task';
  return `${base}-${formatTaskStamp(date)}`;
}
