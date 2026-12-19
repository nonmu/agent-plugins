import type { DatabaseSync } from 'node:sqlite';
import { canAutoSummarize } from './auto-summary.ts';
import { parseSummary, saveSummary, type Summary } from './knowledge.ts';

export type SummaryInput = {
  sessionId: string;
  title: string | null;
  repo: string | null;
  prLinks: string[];
  issues: string[];
  transcript: string;
};

export type SummaryOutput = {
  summary: Summary | unknown;
  model: string | null;
  costUsd: number | null;
};

export type Summarizer = (input: SummaryInput) => Promise<SummaryOutput>;

const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
const MIN_USER_MESSAGES_WITHOUT_EDITS = 5;
const MIN_MAIN_MESSAGES = 5;

const TRANSCRIPT_TOOLS = new Set([
  ...EDIT_TOOLS,
  'Bash',
  'Agent',
  'Task',
  'ExitPlanMode',
  'AskUserQuestion',
  'WebSearch',
  'WebFetch',
]);

export const MAX_TRANSCRIPT_CHARS = 120_000;

const CAP_TIERS = [
  { user: 4000, assistant: 3000, tool: 300 },
  { user: 2000, assistant: 1500, tool: 200 },
  { user: 1000, assistant: 800, tool: 0 },
  { user: 500, assistant: 400, tool: 0 },
  { user: 200, assistant: 200, tool: 0 },
];

type TranscriptRow = { role: 'user' | 'assistant'; tool_name: string | null; text: string };

export function buildTranscript(rows: TranscriptRow[], maxChars = MAX_TRANSCRIPT_CHARS): string {
  const kept = rows.filter((row) => row.tool_name === null || TRANSCRIPT_TOOLS.has(row.tool_name));
  let lines: string[] = [];
  for (const caps of CAP_TIERS) {
    lines = kept.flatMap((row) => renderRow(row, caps));
    if (totalLength(lines) <= maxChars) return lines.join('\n');
  }
  return keepHeadAndTail(lines, maxChars).join('\n');
}

function renderRow(row: TranscriptRow, caps: (typeof CAP_TIERS)[number]): string[] {
  if (row.tool_name !== null) {
    return caps.tool === 0 ? [] : [clip(row.text, caps.tool)];
  }
  return [`[${row.role}] ${clip(row.text, caps[row.role])}`];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function totalLength(lines: string[]): number {
  return lines.reduce((sum, line) => sum + line.length + 1, 0);
}

function keepHeadAndTail(lines: string[], maxChars: number): string[] {
  const takeWithin = (source: string[], budget: number) => {
    const taken: string[] = [];
    let used = 0;
    for (const line of source) {
      used += line.length + 1;
      if (used > budget) break;
      taken.push(line);
    }
    return taken;
  };
  const head = takeWithin(lines, maxChars * 0.25);
  const tail = takeWithin([...lines].reverse(), maxChars * 0.7).reverse();
  const omitted = lines.length - head.length - tail.length;
  return [...head, `[... ${omitted} messages omitted ...]`, ...tail];
}

export type SessionStatus = 'too-short' | 'up-to-date' | 'stale';

type SessionStats = {
  session_id: string;
  main_count: number;
  user_count: number;
  edit_count: number;
  source_message_count: number | null;
};

export function classify(stats: SessionStats, force = false): SessionStatus {
  const tooFewMessages = stats.main_count < MIN_MAIN_MESSAGES;
  const chatOnly = stats.edit_count === 0 && stats.user_count < MIN_USER_MESSAGES_WITHOUT_EDITS;
  if (tooFewMessages || chatOnly) return 'too-short';
  if (force || stats.source_message_count === null) return 'stale';
  return stats.main_count === stats.source_message_count ? 'up-to-date' : 'stale';
}

function sessionStats(db: DatabaseSync, sessionId?: string): SessionStats[] {
  const placeholders = EDIT_TOOLS.map(() => '?').join(', ');
  return db
    .prepare(
      `WITH stats AS (
         SELECT session_id,
                COUNT(*) AS main_count,
                SUM(role = 'user') AS user_count,
                SUM(tool_name IN (${placeholders})) AS edit_count
         FROM messages
         WHERE agent_id IS NULL ${sessionId !== undefined ? 'AND session_id = ?' : ''}
         GROUP BY session_id
       )
       SELECT stats.*, ss.source_message_count
       FROM stats
       JOIN sessions s ON s.session_id = stats.session_id
       LEFT JOIN session_summaries ss ON ss.session_id = stats.session_id
       ORDER BY s.last_at DESC`,
    )
    .all(...EDIT_TOOLS, ...(sessionId !== undefined ? [sessionId] : [])) as SessionStats[];
}

function buildInput(db: DatabaseSync, sessionId: string): (SummaryInput & { messageCount: number }) | undefined {
  const session = db
    .prepare(
      `SELECT COALESCE(s.custom_title, s.ai_title) AS title, l.repo
       FROM sessions s LEFT JOIN locations l ON l.id = s.location_id
       WHERE s.session_id = ?`,
    )
    .get(sessionId) as { title: string | null; repo: string | null };
  if (!session) return;
  const rows = db
    .prepare(
      `SELECT role, tool_name, text FROM messages
       WHERE session_id = ? AND agent_id IS NULL
       ORDER BY timestamp, id`,
    )
    .all(sessionId) as TranscriptRow[];
  const prLinks = db.prepare('SELECT url FROM pr_links WHERE session_id = ? ORDER BY url').all(sessionId) as Array<{ url: string }>;
  const issues = db
    .prepare('SELECT repo, number FROM issue_refs WHERE session_id = ? ORDER BY repo, number')
    .all(sessionId) as Array<{ repo: string; number: number }>;
  return {
    sessionId,
    title: session.title,
    repo: session.repo,
    prLinks: prLinks.map((row) => row.url),
    issues: issues.map((row) => `${row.repo}#${row.number}`),
    transcript: buildTranscript(rows),
    messageCount: rows.length,
  };
}

function scopedInput(db: DatabaseSync, id: string, cwd?: string) {
  db.exec('BEGIN');
  try {
    if (cwd === undefined || canAutoSummarize(db, id, cwd)) return buildInput(db, id);
  } finally {
    db.exec('ROLLBACK');
  }
}

export type SummarizeOptions = {
  sessionId?: string;
  autoCwd?: string;
  limit?: number;
  force?: boolean;
  dryRun?: boolean;
  onFailure?: (sessionId: string, error: unknown) => void;
};

export type SummarizeResult = {
  summarized: number;
  failed: number;
  upToDate: number;
  tooShort: number;
  remaining: number;
  costUsd: number;
  elapsedMs: number;
};

export async function summarizeSessions(
  db: DatabaseSync,
  summarizer: Summarizer,
  { sessionId, autoCwd, limit = 10, force = false, dryRun = false, onFailure }: SummarizeOptions = {},
): Promise<SummarizeResult> {
  if ((autoCwd !== undefined || sessionId !== undefined) && !sessionId?.trim()) throw new Error('Missing session ID');
  const startedAt = performance.now();
  const result: SummarizeResult = {
    summarized: 0,
    failed: 0,
    upToDate: 0,
    tooShort: 0,
    remaining: 0,
    costUsd: 0,
    elapsedMs: 0,
  };

  const stale: string[] = [];
  for (const stats of sessionStats(db, sessionId)) {
    const status = classify(stats, force);
    if (status === 'too-short') result.tooShort++;
    else if (status === 'up-to-date') result.upToDate++;
    else stale.push(stats.session_id);
  }
  const targets = dryRun ? [] : stale.slice(0, limit);
  result.remaining = stale.length - targets.length;

  for (const id of targets) {
    try {
      const prepared = scopedInput(db, id, autoCwd);
      if (!prepared) continue;
      const { messageCount, ...input } = prepared;
      const output = await summarizer(input);
      saveSummary(db, id, parseSummary(output.summary), {
        sourceMessageCount: messageCount,
        model: output.model,
        costUsd: output.costUsd,
        inputChars: input.transcript.length,
      });
      result.summarized++;
      result.costUsd += output.costUsd ?? 0;
    } catch (error) {
      result.failed++;
      result.costUsd += (error as { costUsd?: number }).costUsd ?? 0;
      onFailure?.(id, error);
    }
  }
  result.elapsedMs = Math.round(performance.now() - startedAt);
  return result;
}
