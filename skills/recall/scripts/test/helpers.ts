import { mkdirSync, mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';

export const REPO_CWD = '/home/test/ghq/github.com/acme/widget';

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'recall-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function setup(): { projects: string; dbPath: string; db: DatabaseSync } {
  const root = tempDir();
  const projects = join(root, 'projects');
  mkdirSync(projects);
  const dbPath = join(root, 'recall.db');
  const db = openDb(dbPath, { create: true });
  after(() => db.close());
  return { projects, dbPath, db };
}

export function writeJsonl(projects: string, relative: string, lines: Array<unknown>): string {
  const path = join(projects, relative);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return path;
}

let counter = 0;
const base = (sessionId: string, overrides: object) => ({
  uuid: `uuid-${++counter}`,
  sessionId,
  timestamp: '2026-01-15T03:00:00.000Z',
  cwd: REPO_CWD,
  gitBranch: 'main',
  isSidechain: false,
  ...overrides,
});

export const user = (sessionId: string, content: unknown, overrides: object = {}) => ({
  ...base(sessionId, overrides),
  type: 'user',
  message: { role: 'user', content },
});

export const assistant = (sessionId: string, content: unknown[], overrides: object = {}) => ({
  ...base(sessionId, overrides),
  type: 'assistant',
  message: { role: 'assistant', content },
});

export const text = (value: string) => ({ type: 'text', text: value });
export const toolUse = (name: string, input: object) => ({ type: 'tool_use', id: 'toolu_x', name, input });
