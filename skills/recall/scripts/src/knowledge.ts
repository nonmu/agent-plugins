import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { escapeLike, parseTerms, repoFilter, snippetAround } from './search.ts';

export type Decision = { what: string; why: string; rejected: string[] };

export type Summary = {
  purpose: string;
  outcome: string;
  decisions: Decision[];
  pitfalls: string[];
  open_questions: string[];
  related: string[];
};

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`summary field "${field}" must be an array of strings`);
  }
  return value as string[];
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`summary field "${field}" must be a string`);
  return value;
}

export function parseSummary(value: unknown): Summary {
  if (typeof value !== 'object' || value === null) throw new Error('summary must be an object');
  const fields = value as Record<string, unknown>;
  if (!Array.isArray(fields['decisions'])) throw new Error('summary field "decisions" must be an array');
  return {
    purpose: requiredString(fields['purpose'], 'purpose'),
    outcome: requiredString(fields['outcome'], 'outcome'),
    decisions: fields['decisions'].map((entry) => {
      const decision = (entry ?? {}) as Record<string, unknown>;
      return {
        what: requiredString(decision['what'], 'decisions.what'),
        why: requiredString(decision['why'], 'decisions.why'),
        rejected: stringArray(decision['rejected'], 'decisions.rejected'),
      };
    }),
    pitfalls: stringArray(fields['pitfalls'], 'pitfalls'),
    open_questions: stringArray(fields['open_questions'], 'open_questions'),
    related: stringArray(fields['related'], 'related'),
  };
}

export type SummaryMeta = {
  sourceMessageCount: number;
  model: string | null;
  costUsd: number | null;
  inputChars: number;
};

export function saveSummary(db: DatabaseSync, sessionId: string, summary: Summary, meta: SummaryMeta): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO session_summaries
         (session_id, purpose, outcome, pitfalls, open_questions, related,
          source_message_count, model, cost_usd, input_chars, summarized_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE SET
         purpose = excluded.purpose,
         outcome = excluded.outcome,
         pitfalls = excluded.pitfalls,
         open_questions = excluded.open_questions,
         related = excluded.related,
         source_message_count = excluded.source_message_count,
         model = excluded.model,
         cost_usd = excluded.cost_usd,
         input_chars = excluded.input_chars,
         summarized_at = excluded.summarized_at`,
    ).run(
      sessionId,
      summary.purpose,
      summary.outcome,
      JSON.stringify(summary.pitfalls),
      JSON.stringify(summary.open_questions),
      JSON.stringify(summary.related),
      meta.sourceMessageCount,
      meta.model,
      meta.costUsd,
      meta.inputChars,
      new Date().toISOString(),
    );
    db.prepare('DELETE FROM decisions WHERE session_id = ?').run(sessionId);
    const insertDecision = db.prepare(
      'INSERT INTO decisions (session_id, position, what, why, rejected) VALUES (?, ?, ?, ?, ?)',
    );
    summary.decisions.forEach((decision, position) => {
      insertDecision.run(sessionId, position, decision.what, decision.why, JSON.stringify(decision.rejected));
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getSummary(db: DatabaseSync, sessionId: string): (Summary & { summarized_at: string; model: string | null }) | null {
  const row = db.prepare('SELECT * FROM session_summaries WHERE session_id = ?').get(sessionId) as
    | Record<string, string | null>
    | undefined;
  if (!row) return null;
  const decisions = db
    .prepare('SELECT what, why, rejected FROM decisions WHERE session_id = ? ORDER BY position')
    .all(sessionId) as Array<{ what: string; why: string; rejected: string }>;
  return {
    purpose: row['purpose']!,
    outcome: row['outcome']!,
    decisions: decisions.map((d) => ({ what: d.what, why: d.why, rejected: JSON.parse(d.rejected) })),
    pitfalls: JSON.parse(row['pitfalls']!),
    open_questions: JSON.parse(row['open_questions']!),
    related: JSON.parse(row['related']!),
    summarized_at: row['summarized_at']!,
    model: row['model'] ?? null,
  };
}

export type KnowledgeFilter = { repo?: string; agent?: string; since?: string; limit?: number };

type SessionContext = {
  session_id: string;
  agent: string;
  title: string | null;
  repo: string | null;
  worktree: string | null;
  last_at: string;
};

export type DecisionHit = SessionContext & Decision;
export type SummaryHit = SessionContext & { purpose: string; outcome: string; snippet: string };

const SESSION_CONTEXT = `
  x.session_id, s.agent, COALESCE(s.custom_title, s.ai_title) AS title, l.repo, l.worktree, s.last_at`;
const SESSION_JOIN = `
  JOIN sessions s ON s.session_id = x.session_id
  LEFT JOIN locations l ON l.id = s.location_id`;
const SUMMARY_TEXT = `x.purpose || ' ' || x.outcome || ' ' || x.pitfalls || ' ' || x.open_questions || ' ' || x.related`;
const DECISION_TEXT = `x.what || ' ' || x.why || ' ' || x.rejected`;

function buildWhere(textSql: string, terms: string[], { repo, agent, since }: KnowledgeFilter) {
  const where = ['1 = 1'];
  const params: SQLInputValue[] = [];
  for (const term of terms) {
    where.push(`${textSql} LIKE ? ESCAPE '\\'`);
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
    where.push('s.last_at >= ?');
    params.push(since);
  }
  return { where: where.join(' AND '), params };
}

export function searchDecisions(db: DatabaseSync, query: string, filter: KnowledgeFilter = {}): DecisionHit[] {
  const { where, params } = buildWhere(DECISION_TEXT, parseTerms(query), filter);
  const rows = db
    .prepare(
      `SELECT ${SESSION_CONTEXT}, x.what, x.why, x.rejected
       FROM decisions x ${SESSION_JOIN}
       WHERE ${where}
       ORDER BY s.last_at DESC, x.position LIMIT ?`,
    )
    .all(...params, filter.limit ?? 20) as Array<SessionContext & { what: string; why: string; rejected: string }>;
  return rows.map((row) => ({ ...row, rejected: JSON.parse(row.rejected) as string[] }));
}

export function searchSummaries(db: DatabaseSync, query: string, filter: KnowledgeFilter = {}): SummaryHit[] {
  const terms = parseTerms(query);
  const { where, params } = buildWhere(SUMMARY_TEXT, terms, filter);
  const rows = db
    .prepare(
      `SELECT ${SESSION_CONTEXT}, x.purpose, x.outcome, ${SUMMARY_TEXT} AS text
       FROM session_summaries x ${SESSION_JOIN}
       WHERE ${where}
       ORDER BY s.last_at DESC LIMIT ?`,
    )
    .all(...params, filter.limit ?? 20) as Array<SessionContext & { purpose: string; outcome: string; text: string }>;
  return rows.map(({ text, ...row }) => ({ ...row, snippet: snippetAround(text, terms) }));
}
