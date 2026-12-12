/**
 * 发送形态适配（docs/design/27 §4）：条目原文与发往翻译节点的文本分离。
 *
 * - 字面 `\#` 直传节点会被吞（gtx 英文残裸 `#` 污染、Bing 全丢），故发送前
 *   把 `\#` 转真实换行；收方仅对原含 `\#` 的条目把真实换行转回 `\#`，
 *   再过 QA / 术语门禁，使门禁看到存储形态文本。原文（sourceText）由调用方
 *   另行保存用于 ledger source 与门禁，不得用发送后文本冒充原文。
 * - 批合并用独占一行 `####` 连接（`\n####\n`），按该行切分；含字面 `####`
 *   的条目禁止进批（整批改逐条），由调用方预检。
 */

/** 批合并分隔符：独占一行的 `####`（两侧换行）。 */
export const BATCH_SEPARATOR = '\n####\n';

/** 条目是否含字面 `\#`（决定收方是否需要还原换行）。 */
export const hasHashEscape = (text: string): boolean => /\\#/.test(text);

/** 发送预处理：字面 `\#` → 真实换行（批发与逐条共用一处）。 */
export const toSendText = (text: string): string => text.replace(/\\#/g, '\n');

/** 收方还原：段内真实换行 → 字面 `\#`（仅对原含 `\#` 的条目调用）。 */
export const restoreHashEscape = (text: string): string => text.replace(/\r\n|\n|\r/g, '\\#');

/** 按发送后文本拼批（字符预算应含每界 BATCH_SEPARATOR 的长度）。 */
export const joinBatch = (sendTexts: readonly string[]): string => sendTexts.join(BATCH_SEPARATOR);

/** 按独占行 `####` 切分回包，段不做 trim（保持现行行为）。 */
export const splitBatchResult = (result: string): string[] => result.split(/\r?\n####\r?\n/);
