import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { claudeSummarizer } from './claude-summarizer.ts';
import { codexSummarizer } from './codex-summarizer.ts';
import { scopeDatabase } from './workspace.ts';
import { openDb } from './db.ts';
import { importLogs, type ImportTarget } from './importer.ts';
import { searchDecisions, searchSummaries, type DecisionHit } from './knowledge.ts';
import { getStats, listSessions, showSession } from './queries.ts';
import { search } from './search.ts';
import { SOURCES, sourceFor } from './sources/index.ts';
import { summarizeSessions, type Summarizer } from './summarize.ts';

const USAGE = `recall - search coding agent conversation history (Claude Code, Codex)

Usage:
  recall import [--agent <name>] [--dir <path>] [--json]
  recall search <query...> [--repo <name>] [--agent <name>] [--since <when>] [--limit <n>] [--no-subagents] [--json]
  recall list [--repo <name>] [--agent <name>] [--since <when>] [--limit <n>] [--json]
  recall show <session_id> [--subagents] [--limit <n>] [--offset <n>] [--json]
  recall stats [--json]
  recall summarize [--session <id>] [--limit <n>] [--force] [--dry-run] [--summarizer <name>] [--model <name>] [--json]
  recall decisions [query...] [--repo <name>] [--agent <name>] [--since <when>] [--limit <n>] [--json]

Options:
  --workspace <name>   Read a named workspace with a matching grant (search, decisions, list, show)
  --db <path>          DB file (env RECALL_DB, default $XDG_DATA_HOME/recall/recall.db or ~/.local/share/recall/recall.db)
  --agent <name>       claude or codex. Default: all
  --dir <path>         Log directory to import instead of the agent's default. Needs --agent
  --summarizer <name>  claude or codex (env RECALL_SUMMARIZER, default claude)
  --model <name>       Model for summarize (env RECALL_SUMMARY_MODEL)
  --since <when>       7d, 12h, 2w, 2026-10-01 (local midnight), or an ISO timestamp
`;

class UsageError extends Error {}

const { values, positionals, tokens } = parseCliArgs();
const [command, ...rest] = positionals;
const dataDir = process.env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share');
const dbPath = values.db ?? process.env['RECALL_DB'] ?? join(dataDir, 'recall', 'recall.db');

function parseCliArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      tokens: true,
      options: {
        workspace: { type: 'string' },
        db: { type: 'string' },
        agent: { type: 'string' },
        dir: { type: 'string' },
        summarizer: { type: 'string' },
        repo: { type: 'string' },
        since: { type: 'string' },
        limit: { type: 'string' },
        offset: { type: 'string' },
        subagents: { type: 'boolean', default: false },
        'no-subagents': { type: 'boolean', default: false },
        session: { type: 'string' },
        'auto-cwd': { type: 'string' },
        model: { type: 'string' },
        force: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    console.error(`recall: ${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
}

const options = new Map<string, string[]>([
  ['import', ['agent', 'dir']],
  ['search', ['workspace', 'repo', 'agent', 'since', 'limit', 'no-subagents']],
  ['decisions', ['workspace', 'repo', 'agent', 'since', 'limit']],
  ['show', ['workspace', 'subagents', 'limit', 'offset']],
  ['list', ['workspace', 'repo', 'agent', 'since', 'limit']],
  ['summarize', ['session', 'auto-cwd', 'limit', 'force', 'dry-run', 'summarizer', 'model']],
  ['stats', []],
]);

function validateOptions(name: string): void {
  const allowed = new Set(['db', 'json', ...(options.get(name) ?? [])]);
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (!allowed.has(token.name)) throw new UsageError(`${name} does not support --${token.name}`);
    if (seen.has(token.name)) throw new UsageError(`duplicate --${token.name}`);
    if (token.value?.trim() === '') throw new UsageError(`--${token.name} cannot be empty`);
    seen.add(token.name);
  }
  if (name !== 'search' && name !== 'decisions' && rest.length > (name === 'show' ? 1 : 0)) {
    throw new UsageError(`unexpected argument for ${name}`);
  }
}

async function run(): Promise<void> {
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  validateOptions(command);
  switch (command) {
    case 'import':
      return runImport();
    case 'search':
      return runSearch();
    case 'list':
      return runList();
    case 'show':
      return runShow();
    case 'stats':
      return runStats();
    case 'summarize':
      return runSummarize();
    case 'decisions':
      return runDecisions();
    default:
      throw new UsageError(`unknown command: ${command}\n\n${USAGE}`);
  }
}

function scopedDb() {
  const db = openDb(dbPath, { create: false });
  if (command !== 'summarize') db.exec('BEGIN');
  const access = scopeDatabase(db, values.workspace);
  if (access === 'summaries' && command !== 'search' && command !== 'decisions') {
    throw new Error('Grant permits summaries and decisions only');
  }
  return { db, access };
}

async function runImport(): Promise<void> {
  const targets = importTargets();
  const db = openDb(dbPath, { create: true });
  const result = await importLogs(db, targets, {
    onFileError: (path, error) => console.error(`recall: failed ${path}: ${String(error)}`),
  });
  if (result.failed > 0) process.exitCode = 1;
  if (values.json) return printJson(result);
  console.log(
    `files: ${result.files} (imported ${result.imported}, skipped ${result.skipped}, failed ${result.failed})\n` +
      `messages added: ${result.messagesAdded}\n` +
      `bad lines: ${result.badLines}\n` +
      `elapsed: ${(result.elapsedMs / 1000).toFixed(1)}s`,
  );
}

function runSearch(): void {
  if (rest.length === 0) throw new UsageError('search needs a query');
  const { db, access } = scopedDb();
  const query = rest.join(' ');
  const filter = {
    repo: values.repo,
    agent: agentOption(),
    since: parseSince(values.since),
    limit: parseCount('limit', values.limit) ?? 20,
  };
  const decisions = searchDecisions(db, query, filter);
  const summaries = searchSummaries(db, query, filter);
  if (access === 'summaries') {
    for (const hit of [...decisions, ...summaries]) hit.title = null;
  }
  const messages = access === 'summaries' ? [] : search(db, query, { ...filter, includeSubagents: !values['no-subagents'] });
  if (values.json) return printJson({ decisions, summaries, messages });

  if (decisions.length + summaries.length + messages.length === 0) console.log('no matches');
  if (decisions.length > 0) console.log('== decisions ==\n');
  decisions.forEach(printDecision);
  if (summaries.length > 0) console.log('== summaries ==\n');
  for (const hit of summaries) {
    console.log(`${formatTime(hit.last_at)}  ${place(hit)}  ${hit.session_id}  ${hit.title ?? '-'}`);
    console.log(`  ${hit.snippet}\n`);
  }
  if (messages.length > 0) console.log('== messages ==\n');
  for (const hit of messages) {
    console.log(`${formatTime(hit.timestamp)}  ${place(hit)}  ${hit.session_id}  ${hit.title ?? '-'}`);
    const who = [hit.role, hit.tool_name, hit.agent_id && 'subagent'].filter(Boolean).join('/');
    console.log(`  [${who}] ${hit.snippet}  (${hit.session_hits} hits in session)\n`);
  }
}

function runDecisions(): void {
  const { db, access } = scopedDb();
  const hits = searchDecisions(db, rest.join(' '), {
    repo: values.repo,
    agent: agentOption(),
    since: parseSince(values.since),
    limit: parseCount('limit', values.limit) ?? 20,
  });
  if (access === 'summaries') {
    for (const hit of hits) hit.title = null;
  }
  if (values.json) return printJson(hits);
  if (hits.length === 0) console.log('no matches');
  hits.forEach(printDecision);
}

function printDecision(hit: DecisionHit): void {
  console.log(`${formatTime(hit.last_at)}  ${place(hit)}  ${hit.session_id}  ${hit.title ?? '-'}`);
  console.log(`  what: ${hit.what}\n  why:  ${hit.why}`);
  if (hit.rejected.length > 0) console.log(`  rejected: ${hit.rejected.join(' / ')}`);
  console.log();
}

function importTargets(): ImportTarget[] {
  const chosen = agentOption();
  if (values.dir) {
    if (!chosen) throw new UsageError('--dir needs --agent');
    return [{ source: sourceFor(chosen), root: values.dir }];
  }
  const sources = chosen ? [sourceFor(chosen)] : SOURCES;
  return sources.flatMap((source) =>
    source
      .defaultRoots(process.env, homedir())
      .filter((root) => existsSync(root))
      .map((root) => ({ source, root })),
  );
}

function agentOption(): string | undefined {
  const agent = values.agent;
  if (agent !== undefined && !SOURCES.some((source) => source.agent === agent)) {
    throw new UsageError(`unknown agent: ${agent}`);
  }
  return agent;
}

function place(hit: { agent: string; repo: string | null; worktree: string | null }): string {
  return [hit.agent, hit.repo ?? '-', hit.worktree && `(${hit.worktree})`].filter(Boolean).join(' ');
}

function pickSummarizer(): Summarizer {
  const name = values.summarizer ?? process.env['RECALL_SUMMARIZER'] ?? 'claude';
  const model = values.model ?? process.env['RECALL_SUMMARY_MODEL'];
  switch (name) {
    case 'claude':
      return claudeSummarizer({ command: process.env['RECALL_CLAUDE_BIN'] ?? 'claude', model });
    case 'codex':
      return codexSummarizer({ command: process.env['RECALL_CODEX_BIN'] ?? 'codex', model });
    default:
      throw new UsageError(`unknown summarizer: ${name}`);
  }
}

async function runSummarize(): Promise<void> {
  const { db } = scopedDb();
  const autoCwd = values['auto-cwd'];
  if (autoCwd !== undefined && !values.session) throw new UsageError('--auto-cwd requires --session');
  const result = await summarizeSessions(db, autoCwd ? input => pickSummarizer()(input) : pickSummarizer(), {
    autoCwd,
    sessionId: values.session,
    limit: parseCount('limit', values.limit) ?? 10,
    force: values.force,
    dryRun: values['dry-run'],
    onFailure: (id, error) => console.error(`recall: failed to summarize ${id}: ${String(error)}`),
  });
  if (result.failed > 0) process.exitCode = 1;
  if (values.json) return printJson(result);
  console.log(
    `summarized: ${result.summarized}, failed: ${result.failed}, remaining: ${result.remaining}\n` +
      `up to date: ${result.upToDate}, too short: ${result.tooShort}\n` +
      `api-equivalent cost: $${result.costUsd.toFixed(4)}, elapsed: ${(result.elapsedMs / 1000).toFixed(1)}s`,
  );
}

function runList(): void {
  const { db } = scopedDb();
  const sessions = listSessions(db, {
    repo: values.repo,
    agent: agentOption(),
    since: parseSince(values.since),
    limit: parseCount('limit', values.limit) ?? 20,
  });
  if (values.json) return printJson(sessions);
  for (const session of sessions) {
    console.log(
      `${formatTime(session.last_at)}  ${session.session_id}  ${String(session.message_count).padStart(6)}  ${place(session)}  ${session.title ?? '-'}`,
    );
  }
}

function runShow(): void {
  const id = rest[0];
  if (!id) throw new UsageError('show needs a session id');
  const { db } = scopedDb();
  const session = showSession(db, id, {
    includeSubagents: values.subagents,
    limit: parseCount('limit', values.limit),
    offset: parseCount('offset', values.offset),
  });
  if (!session) throw new Error(`session not found: ${id}`);
  if (values.json) return printJson(session);

  console.log(`session: ${session.session_id}`);
  console.log(`agent:   ${session.agent}`);
  console.log(`title:   ${session.title ?? '-'}`);
  console.log(`repo:    ${session.repo ?? '-'}${session.worktree ? ` (${session.worktree})` : ''}`);
  console.log(`cwd:     ${session.cwd ?? '-'}`);
  console.log(`period:  ${formatTime(session.first_at)} - ${formatTime(session.last_at)}`);
  if (session.pr_links.length > 0) console.log(`prs:     ${session.pr_links.map((pr) => pr.url).join(' ')}`);
  if (session.issues.length > 0) {
    console.log(`issues:  ${session.issues.map((issue) => `${issue.repo}#${issue.number}`).join(' ')}`);
  }
  if (session.summary) printSummary(session.summary);
  for (const message of session.messages) {
    const who = [message.role, message.agent_id && `subagent:${message.agent_id}`].filter(Boolean).join(' ');
    console.log(`\n--- ${formatTime(message.timestamp)} ${who}\n${message.text}`);
  }
}

function printSummary(summary: NonNullable<ReturnType<typeof showSession>>['summary'] & object): void {
  console.log(`\n== summary (${formatTime(summary.summarized_at)}) ==`);
  console.log(`purpose: ${summary.purpose}\noutcome: ${summary.outcome}`);
  for (const decision of summary.decisions) {
    const rejected = decision.rejected.length > 0 ? ` (rejected: ${decision.rejected.join(' / ')})` : '';
    console.log(`decision: ${decision.what} - ${decision.why}${rejected}`);
  }
  for (const pitfall of summary.pitfalls) console.log(`pitfall: ${pitfall}`);
  for (const question of summary.open_questions) console.log(`open: ${question}`);
  if (summary.related.length > 0) console.log(`related: ${summary.related.join(' ')}`);
}

function runStats(): void {
  const stats = getStats(scopedDb().db);
  if (values.json) return printJson(stats);
  const { messages } = stats;
  console.log(
    `schema: v${stats.schema_version}\n` +
      `sessions: ${stats.sessions} (repos: ${stats.repos})\n` +
      `messages: ${messages.total} (user ${messages.user}, assistant ${messages.assistant}, tool ${messages.tool}; subagent ${messages.subagent})\n` +
      `pr links: ${stats.pr_links}, issue refs: ${stats.issue_refs}\n` +
      `summaries: ${stats.summaries.sessions}, decisions: ${stats.summaries.decisions}, api-equivalent cost: $${stats.summaries.cost_usd.toFixed(4)}`,
  );
}

function parseCount(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  return Number(value);
}

function parseSince(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const relative = value.match(/^(\d+)([hdw])$/);
  if (relative) {
    const unitMs = { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[relative[2] as 'h' | 'd' | 'w'];
    return new Date(Date.now() - Number(relative[1]) * unitMs).toISOString();
  }
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  if (Number.isNaN(date.getTime())) throw new UsageError(`invalid --since: ${value}`);
  return date.toISOString();
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

try {
  await run();
} catch (error) {
  console.error(`recall: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
