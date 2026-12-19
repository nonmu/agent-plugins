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

export const DEFAULT_MODEL = 'haiku';
const MAX_BUDGET_USD = '1';
const MAX_ATTEMPTS = 2;
const STRUCTURED_OUTPUT_FAILURE = 'error_max_structured_output_retries';

export type ClaudeSummarizerOptions = {
  command?: string;
  model?: string;
};

export function claudeSummarizer({ command = 'claude', model = DEFAULT_MODEL }: ClaudeSummarizerOptions = {}): Summarizer {
  const cwd = summarizerCwd();
  const args = [
    '-p',
    '--model', model,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(SUMMARY_SCHEMA),
    '--system-prompt', SYSTEM_PROMPT,
    '--max-budget-usd', MAX_BUDGET_USD,
    '--tools', '',
    '--no-session-persistence',
    '--setting-sources', '',
    '--settings', '{"disableAllHooks":true}',
    '--strict-mcp-config',
    '--disable-slash-commands',
  ];

  return async (input) => {
    const prompt = renderPrompt(input);
    let spent = 0;
    for (let attempt = 1; ; attempt++) {
      const run = await runWithStdin(command, args, prompt, cwd);
      const report = parseReport(run.stdout);
      spent += report?.total_cost_usd ?? 0;
      if (run.code === 0) {
        const output = parseClaudeOutput(run.stdout);
        return { ...output, costUsd: output.costUsd === null ? null : spent };
      }
      if (report?.subtype === STRUCTURED_OUTPUT_FAILURE && attempt < MAX_ATTEMPTS) continue;
      const reason = report?.subtype ? `${report.subtype} ${JSON.stringify(report.errors ?? [])}` : run.stderr || run.stdout;
      throw new SummarizerFailure(`${command} exited with ${run.code}: ${reason.slice(0, MAX_ERROR_CHARS).trim()}`, spent);
    }
  };
}

type ClaudeReport = {
  is_error?: boolean;
  subtype?: string;
  errors?: unknown;
  structured_output?: unknown;
  total_cost_usd?: number;
  modelUsage?: Record<string, unknown>;
};

function parseReport(stdout: string): ClaudeReport | null {
  try {
    return JSON.parse(stdout) as ClaudeReport;
  } catch {
    return null;
  }
}

export function parseClaudeOutput(stdout: string): SummaryOutput {
  const report = parseReport(stdout);
  if (report === null) throw new Error('claude output is not JSON');
  if (report.is_error) throw new Error(`claude reported an error: ${report.subtype ?? 'unknown'}`);
  if (report.structured_output === undefined) throw new Error('claude output has no structured_output');
  return {
    summary: report.structured_output,
    model: Object.keys(report.modelUsage ?? {})[0] ?? null,
    costUsd: typeof report.total_cost_usd === 'number' ? report.total_cost_usd : null,
  };
}
