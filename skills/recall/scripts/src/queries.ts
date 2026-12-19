import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { statSync } from 'node:fs';
import { getSummary } from './knowledge.ts';
import { escapeLike, repoFilter } from './search.ts';

export type SessionSummary = {
  session_id: string;
  agent: string;
  title: string | null;
  repo: string | null;
  worktree: string | null;
  cwd: string | null;
  git_branch: string | null;
  first_at: string;
  last_at: string;
  message_count: number;
};

const SESSION_COLUMNS = `
  s.session_id, s.agent, COALESCE(s.custom_title, s.ai_title) AS title,
  l.repo, l.worktree, l.cwd, s.git_branch, s.first_at, s.last_at, s.message_count`;

export function listSessions(
  db: DatabaseSync,
  { repo, agent, since, limit = 20 }: { repo?: string; agent?: string; since?: string; limit?: number } = {},
): SessionSummary[] {
  const where = ['s.message_count > 0'];
  const params: SQLInputValue[] = [];
  if (repo) {
    const filter = repoFilter('l.repo', repo);
    where.push(filter.sql);
    params.push(...filter.params);
  }
  if (agent) {
    where.push('s.agent = ?');
    params.push(agent);
  }
  if (since) {
    where.push('s.last_at >= ?');
    params.push(since);
  }
  return db
    .prepare(
      `SELECT ${SESSION_COLUMNS}
       FROM sessions s LEFT JOIN locations l ON l.id = s.location_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.last_at DESC LIMIT ?`,
    )
    .all(...params, limit) as SessionSummary[];
}

export type SessionDetail = SessionSummary & {
  summary: ReturnType<typeof getSummary>;
  pr_links: Array<{ url: string; number: number | null; repo: string | null }>;
  issues: Array<{ repo: string; number: number }>;
  messages: Array<{
    uuid: string;
    timestamp: string;
    role: 'user' | 'assistant';
    tool_name: string | null;
    agent_id: string | null;
    text: string;
  }>;
};

export function showSession(
  db: DatabaseSync,
  idPrefix: string,
  {
    includeSubagents = false,
    limit = -1,
    offset = 0,
  }: { includeSubagents?: boolean; limit?: number; offset?: number } = {},
): SessionDetail | null {
  const matches = db
    .prepare(
      `SELECT ${SESSION_COLUMNS}
       FROM sessions s LEFT JOIN locations l ON l.id = s.location_id
       WHERE s.session_id LIKE ? ESCAPE '\\' LIMIT 2`,
    )
    .all(`${escapeLike(idPrefix)}%`) as SessionSummary[];
  if (matches.length > 1) throw new Error(`ambiguous session id prefix: ${idPrefix}`);
  const session = matches[0];
  if (!session) return null;

  const id = session.session_id;
  return {
    ...session,
    summary: getSummary(db, id),
    pr_links: db
      .prepare('SELECT url, number, repo FROM pr_links WHERE session_id = ? ORDER BY number')
      .all(id) as SessionDetail['pr_links'],
    issues: db
      .prepare('SELECT repo, number FROM issue_refs WHERE session_id = ? ORDER BY repo, number')
      .all(id) as SessionDetail['issues'],
    messages: db
      .prepare(
        `SELECT uuid, timestamp, role, tool_name, agent_id, text FROM messages
         WHERE session_id = ? ${includeSubagents ? '' : 'AND agent_id IS NULL'}
         ORDER BY timestamp, id LIMIT ? OFFSET ?`,
      )
      .all(id, limit, offset) as SessionDetail['messages'],
  };
}

export type Stats = {
  schema_version: number;
  sessions: number;
  messages: { total: number; user: number; assistant: number; tool: number; subagent: number };
  pr_links: number;
  issue_refs: number;
  repos: number;
  summaries: { sessions: number; decisions: number; cost_usd: number };
  files: { imported: number; source_bytes: number; bad_lines: number; last_import: string | null };
  db_bytes: number;
};

export function getStats(db: DatabaseSync, dbPath: string): Stats {
  const one = <T>(sql: string) => db.prepare(sql).get() as T;
  const count = (sql: string) => one<{ n: number }>(sql).n;
  const messages = one<Stats['messages']>(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(role = 'user'), 0) AS user,
           COALESCE(SUM(role = 'assistant' AND tool_name IS NULL), 0) AS assistant,
           COALESCE(SUM(tool_name IS NOT NULL), 0) AS tool,
           COALESCE(SUM(agent_id IS NOT NULL), 0) AS subagent
    FROM messages`);
  const files = one<Stats['files']>(`
    SELECT COUNT(*) AS imported,
           COALESCE(SUM(size), 0) AS source_bytes,
           COALESCE(SUM(bad_lines), 0) AS bad_lines,
           MAX(imported_at) AS last_import
    FROM imported_files`);
  return {
    schema_version: one<{ user_version: number }>('PRAGMA user_version').user_version,
    sessions: count('SELECT COUNT(*) AS n FROM sessions WHERE message_count > 0'),
    messages: { ...messages },
    pr_links: count('SELECT COUNT(*) AS n FROM pr_links'),
    issue_refs: count('SELECT COUNT(*) AS n FROM issue_refs'),
    repos: count('SELECT COUNT(DISTINCT repo) AS n FROM locations'),
    summaries: {
      sessions: count('SELECT COUNT(*) AS n FROM session_summaries'),
      decisions: count('SELECT COUNT(*) AS n FROM decisions'),
      cost_usd: one<{ n: number }>('SELECT COALESCE(SUM(cost_usd), 0) AS n FROM session_summaries').n,
    },
    files: { ...files },
    db_bytes: fileBytes(dbPath) + fileBytes(`${dbPath}-wal`),
  };
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
