import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

const TRIGRAM_LENGTH = 3;
const MAX_HITS_PER_SESSION = 3;
const SNIPPET_RADIUS = 80;

export type SearchOptions = {
  repo?: string;
  agent?: string;
  since?: string;
  limit?: number;
  includeSubagents?: boolean;
};

export type SearchHit = {
  session_id: string;
  agent: string;
  uuid: string;
  timestamp: string;
  repo: string | null;
  worktree: string | null;
  cwd: string | null;
  title: string | null;
  role: 'user' | 'assistant';
  tool_name: string | null;
  agent_id: string | null;
  session_hits: number;
  snippet: string;
};

export function parseTerms(query: string): string[] {
  return [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((match) => (match[1] ?? match[2])!);
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function repoFilter(column: string, repo: string): { sql: string; params: string[] } {
  return {
    sql: `(${column} = ? COLLATE NOCASE OR ${column} LIKE ? ESCAPE '\\')`,
    params: [repo, `%/${escapeLike(repo)}`],
  };
}

export function search(db: DatabaseSync, query: string, options: SearchOptions = {}): SearchHit[] {
  const terms = parseTerms(query);
  if (terms.length === 0) throw new Error('empty search query');
  const { repo, agent, since, limit = 20, includeSubagents = true } = options;

  const indexed = terms.filter((term) => [...term].length >= TRIGRAM_LENGTH);
  const short = terms.filter((term) => [...term].length < TRIGRAM_LENGTH);

  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (indexed.length > 0) {
    where.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
    params.push(indexed.map((term) => `"${term.replaceAll('"', '""')}"`).join(' '));
  }
  for (const term of short) {
    where.push(`m.text LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(term)}%`);
  }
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
    where.push('m.timestamp >= ?');
    params.push(since);
  }
  if (!includeSubagents) where.push('m.agent_id IS NULL');

  const rows = db
    .prepare(
      `WITH matched AS (
         SELECT m.session_id, m.uuid, m.timestamp, m.role, m.tool_name, m.agent_id, m.text,
                s.agent, l.repo, l.worktree, l.cwd,
                COALESCE(s.custom_title, s.ai_title) AS title,
                ROW_NUMBER() OVER (PARTITION BY m.uuid ORDER BY s.first_at, m.id) AS copy
         FROM messages m
         JOIN sessions s ON s.session_id = m.session_id
         LEFT JOIN locations l ON l.id = m.location_id
         WHERE ${where.join(' AND ')}
       ),
       ranked AS (
         SELECT *,
                COUNT(*) OVER (PARTITION BY session_id) AS session_hits,
                ROW_NUMBER() OVER (
                  PARTITION BY session_id ORDER BY agent_id IS NOT NULL, timestamp DESC
                ) AS nth
         FROM matched WHERE copy = 1
       )
       SELECT * FROM ranked WHERE nth <= ${MAX_HITS_PER_SESSION}
       ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(...params, limit) as Array<SearchHit & { text: string; copy: number; nth: number }>;

  return rows.map(({ text, copy: _copy, nth: _nth, ...hit }) => ({
    ...hit,
    snippet: snippetAround(text, terms),
  }));
}

export function snippetAround(text: string, terms: string[]): string {
  const pattern = new RegExp(terms.map(escapeRegExp).join('|'), 'iu');
  const match = pattern.exec(text);
  const at = match?.index ?? 0;
  const end = at + (match?.[0].length ?? 0);
  const from = Math.max(0, at - SNIPPET_RADIUS);
  const to = Math.min(text.length, end + SNIPPET_RADIUS);
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return `${from > 0 ? '…' : ''}${body}${to < text.length ? '…' : ''}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
