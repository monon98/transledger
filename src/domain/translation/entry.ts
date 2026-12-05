export type EntryKind =
  | 'normal' | 'placeholder' | 'code' | 'short' | 'long'
  | 'adult' | 'abnormal' | 'term' | 'number';

export interface Entry {
  id: string;
  source: string;
  kind: EntryKind;
  hash: string;
}

export interface TranslationResult {
  entryId: string;
  target: string;
  channel: 'plain' | 'glossary' | 'fixed';
  attempts: number;
  nodeId: string;
  durationMs: number;
  ok: boolean;
  error?: string;
}

export interface GlossaryTerm {
  term: string;
  type: 'keep_english' | 'fixed' | 'candidate';
  fixedRendering?: string;
  scope: 'task' | 'profile' | 'global';
}
