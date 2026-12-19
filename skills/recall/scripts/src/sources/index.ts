import type { Source } from '../record.ts';
import { claudeSource } from './claude.ts';
import { codexSource } from './codex.ts';

export const SOURCES: readonly Source[] = [claudeSource, codexSource];

export function sourceFor(agent: string): Source {
  const source = SOURCES.find((candidate) => candidate.agent === agent);
  if (!source) throw new Error(`unknown agent: ${agent}`);
  return source;
}
