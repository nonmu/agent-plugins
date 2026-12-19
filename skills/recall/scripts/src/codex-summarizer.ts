import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Summarizer, SummaryOutput } from './summarize.ts';
import {
  MAX_ERROR_CHARS,
  renderPrompt,
  runWithStdin,
  SUMMARY_SCHEMA,
  SummarizerFailure,
  summarizerCwd,
  SYSTEM_PROMPT,
} from './summarizer-call.ts';

export type CodexSummarizerOptions = {
  command?: string;
  model?: string;
};

export function codexSummarizer({ command = 'codex', model }: CodexSummarizerOptions = {}): Summarizer {
  const cwd = summarizerCwd();
  const schemaPath = join(cwd, 'summary-schema.json');
  writeFileSync(schemaPath, JSON.stringify(SUMMARY_SCHEMA));
  const args = [
    'exec',
    '--json',
    '--output-schema', schemaPath,
    '--ephemeral',
    '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '--disable', 'hooks',
    ...(model ? ['--model', model] : []),
    '-',
  ];

  return async (input) => {
    const run = await runWithStdin(command, args, `${SYSTEM_PROMPT}\n\n${renderPrompt(input)}`, cwd);
    if (run.code !== 0) {
      const reason = lastError(run.stdout) ?? (run.stderr || run.stdout);
      throw new SummarizerFailure(`${command} exited with ${run.code}: ${reason.slice(0, MAX_ERROR_CHARS).trim()}`, 0);
    }
    return { ...parseCodexOutput(run.stdout), model: model ?? null };
  };
}

function parseEvents(stdout: string): Array<Record<string, any>> {
  return stdout.split('\n').flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return typeof event === 'object' && event !== null ? [event as Record<string, any>] : [];
    } catch {
      return [];
    }
  });
}

function lastError(stdout: string): string | null {
  const event = parseEvents(stdout).findLast((e) => e['type'] === 'error' || e['type'] === 'turn.failed');
  if (!event) return null;
  const message: unknown = event['message'] ?? event['error']?.message;
  return typeof message === 'string' ? message : JSON.stringify(event);
}

export function parseCodexOutput(stdout: string): SummaryOutput {
  const message = parseEvents(stdout).findLast(
    (event) => event['type'] === 'item.completed' && event['item']?.type === 'agent_message',
  );
  const text: unknown = message?.['item']?.text;
  if (typeof text !== 'string') throw new Error('codex output has no agent message');
  try {
    return { summary: JSON.parse(text), model: null, costUsd: null };
  } catch {
    throw new Error('codex agent message is not JSON');
  }
}
