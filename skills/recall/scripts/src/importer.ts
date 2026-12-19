import type { DatabaseSync } from 'node:sqlite';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { extractIssueRefs, type MessageRecord, type RecordParser, type Source } from './record.ts';
import { readLines } from './jsonl.ts';
import { resolveLocation } from './location.ts';

export type ImportResult = {
  files: number;
  imported: number;
  skipped: number;
  failed: number;
  messagesAdded: number;
  badLines: number;
  elapsedMs: number;
};

export type ImportOptions = {
  onFileError?: (path: string, error: unknown) => void;
};

export type ImportTarget = { source: Source; root: string };

export function findLogFiles({ source, root }: ImportTarget): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .filter(source.isLogFile)
    .map((name) => join(root, name))
    .sort();
}

export async function importLogs(
  db: DatabaseSync,
  targets: ImportTarget[],
  { onFileError }: ImportOptions = {},
): Promise<ImportResult> {
  const startedAt = performance.now();
  const importer = new Importer(db);
  const result: ImportResult = {
    files: 0,
    imported: 0,
    skipped: 0,
    failed: 0,
    messagesAdded: 0,
    badLines: 0,
    elapsedMs: 0,
  };

  for (const target of targets) {
    for (const path of findLogFiles(target)) {
      result.files++;
      try {
        const counts = await importer.importFile(path, target.source);
        if (counts === null) {
          result.skipped++;
        } else {
          result.imported++;
          result.messagesAdded += counts.messagesAdded;
          result.badLines += counts.badLines;
        }
      } catch (error) {
        result.failed++;
        onFileError?.(path, error);
      }
    }
  }
  result.elapsedMs = Math.round(performance.now() - startedAt);
  return result;
}

class Importer {
  #db: DatabaseSync;
  #locationIds = new Map<string, number>();
  #selectFile;
  #upsertFile;
  #insertLocation;
  #selectLocation;
  #ensureSession;
  #setCustomTitle;
  #setAiTitle;
  #setBranch;
  #insertMessage;
  #insertPrLink;
  #insertIssueRef;
  #refreshSession;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#selectFile = db.prepare('SELECT size, mtime_ms FROM imported_files WHERE path = ?');
    this.#upsertFile = db.prepare(`
      INSERT INTO imported_files (path, size, mtime_ms, bad_lines, imported_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (path) DO UPDATE SET
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        bad_lines = excluded.bad_lines,
        imported_at = excluded.imported_at`);
    this.#insertLocation = db.prepare(
      'INSERT OR IGNORE INTO locations (cwd, repo, worktree) VALUES (?, ?, ?)',
    );
    this.#selectLocation = db.prepare('SELECT id FROM locations WHERE cwd = ?');
    this.#ensureSession = db.prepare('INSERT OR IGNORE INTO sessions (session_id, agent) VALUES (?, ?)');
    this.#setCustomTitle = db.prepare('UPDATE sessions SET custom_title = ? WHERE session_id = ?');
    this.#setAiTitle = db.prepare('UPDATE sessions SET ai_title = ? WHERE session_id = ?');
    this.#setBranch = db.prepare('UPDATE sessions SET git_branch = ? WHERE session_id = ?');
    this.#insertMessage = db.prepare(`
      INSERT OR IGNORE INTO messages
        (session_id, uuid, timestamp, role, tool_name, agent_id, location_id, text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    this.#insertPrLink = db.prepare(
      'INSERT OR IGNORE INTO pr_links (session_id, url, number, repo) VALUES (?, ?, ?, ?)',
    );
    this.#insertIssueRef = db.prepare(
      'INSERT OR IGNORE INTO issue_refs (session_id, repo, number) VALUES (?, ?, ?)',
    );
    this.#refreshSession = db.prepare(`
      UPDATE sessions SET
        first_at = (SELECT MIN(timestamp) FROM messages WHERE session_id = :id),
        last_at = (SELECT MAX(timestamp) FROM messages WHERE session_id = :id),
        message_count = (SELECT COUNT(*) FROM messages WHERE session_id = :id),
        location_id = (
          SELECT location_id FROM messages
          WHERE session_id = :id AND location_id IS NOT NULL
          GROUP BY location_id ORDER BY COUNT(*) DESC LIMIT 1
        )
      WHERE session_id = :id`);
  }

  async importFile(path: string, source: Source): Promise<{ messagesAdded: number; badLines: number } | null> {
    const { size, mtimeMs } = statSync(path);
    const known = this.#selectFile.get(path) as { size: number; mtime_ms: number } | undefined;
    if (known && known.size === size && known.mtime_ms === mtimeMs) return null;

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const counts = await this.#readFile(path, source);
      this.#upsertFile.run(path, size, mtimeMs, counts.badLines, new Date().toISOString());
      this.#db.exec('COMMIT');
      return counts;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async #readFile(path: string, source: Source): Promise<{ messagesAdded: number; badLines: number }> {
    let messagesAdded = 0;
    let badLines = 0;
    const touchedSessions = new Set<string>();
    const parse: RecordParser = source.createParser();

    for await (const line of readLines(path)) {
      const parsed = line === null ? undefined : parseObject(line);
      if (parsed === undefined) {
        badLines++;
        continue;
      }
      const record = parse(parsed);
      if (record === null) continue;

      this.#ensureSession.run(record.sessionId, source.agent);
      touchedSessions.add(record.sessionId);
      switch (record.kind) {
        case 'custom-title':
          this.#setCustomTitle.run(record.title, record.sessionId);
          break;
        case 'ai-title':
          this.#setAiTitle.run(record.title, record.sessionId);
          break;
        case 'pr-link':
          this.#insertPrLink.run(record.sessionId, record.url, record.number, record.repo);
          break;
        case 'message':
          if (this.#insertMessageRecord(record)) messagesAdded++;
          break;
      }
    }
    for (const sessionId of touchedSessions) this.#refreshSession.run({ id: sessionId });
    return { messagesAdded, badLines };
  }

  #insertMessageRecord(record: MessageRecord): boolean {
    const { changes } = this.#insertMessage.run(
      record.sessionId,
      record.uuid,
      record.timestamp,
      record.role,
      record.toolName,
      record.agentId,
      record.cwd === null ? null : this.#locationId(record.cwd),
      record.text,
    );
    if (changes === 0) return false;
    if (record.gitBranch) this.#setBranch.run(record.gitBranch, record.sessionId);
    for (const { repo, number } of extractIssueRefs(record.text)) {
      this.#insertIssueRef.run(record.sessionId, repo, number);
    }
    return true;
  }

  #locationId(cwd: string): number {
    const cached = this.#locationIds.get(cwd);
    if (cached !== undefined) return cached;
    const { repo, worktree } = resolveLocation(cwd);
    this.#insertLocation.run(cwd, repo, worktree);
    const { id } = this.#selectLocation.get(cwd) as { id: number };
    this.#locationIds.set(cwd, id);
    return id;
  }
}

function parseObject(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
