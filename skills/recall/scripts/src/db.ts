import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE imported_files (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    bad_lines INTEGER NOT NULL,
    imported_at TEXT NOT NULL
  );

  CREATE TABLE locations (
    id INTEGER PRIMARY KEY,
    cwd TEXT NOT NULL UNIQUE,
    repo TEXT,
    worktree TEXT
  );
  CREATE INDEX locations_repo ON locations (repo);

  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    custom_title TEXT,
    ai_title TEXT,
    location_id INTEGER REFERENCES locations (id),
    git_branch TEXT,
    first_at TEXT,
    last_at TEXT,
    message_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX sessions_last_at ON sessions (last_at);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    uuid TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    tool_name TEXT,
    agent_id TEXT,
    location_id INTEGER REFERENCES locations (id),
    text TEXT NOT NULL,
    UNIQUE (session_id, uuid)
  );
  CREATE INDEX messages_uuid ON messages (uuid);
  CREATE INDEX messages_timestamp ON messages (timestamp);

  CREATE VIRTUAL TABLE messages_fts USING fts5 (
    text,
    content = 'messages',
    content_rowid = 'id',
    tokenize = 'trigram'
  );
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TABLE pr_links (
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    url TEXT NOT NULL,
    number INTEGER,
    repo TEXT,
    PRIMARY KEY (session_id, url)
  );

  CREATE TABLE issue_refs (
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    PRIMARY KEY (session_id, repo, number)
  );
  `,
  `
  CREATE TABLE session_summaries (
    session_id TEXT PRIMARY KEY REFERENCES sessions (session_id),
    purpose TEXT NOT NULL,
    outcome TEXT NOT NULL,
    pitfalls TEXT NOT NULL,
    open_questions TEXT NOT NULL,
    related TEXT NOT NULL,
    source_message_count INTEGER NOT NULL,
    model TEXT,
    cost_usd REAL,
    input_chars INTEGER NOT NULL,
    summarized_at TEXT NOT NULL
  );

  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (session_id),
    position INTEGER NOT NULL,
    what TEXT NOT NULL,
    why TEXT NOT NULL,
    rejected TEXT NOT NULL
  );
  CREATE INDEX decisions_session ON decisions (session_id);
  `,
  `
  ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
  `,
];

export function migrate(db: DatabaseSync, migrations: readonly string[] = MIGRATIONS): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (current > migrations.length) {
    throw new Error(`DB schema v${current} is newer than this recall (v${migrations.length})`);
  }
  for (let version = current; version < migrations.length; version++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migrations[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function openDb(path: string, { create }: { create: boolean }): DatabaseSync {
  if (!existsSync(path)) {
    if (!create) throw new Error(`DB not found: ${path} (run \`recall import\` first)`);
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}
