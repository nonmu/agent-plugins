import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { gitDirectory, githubRepo } from './repository.ts';

type Grant = {
  from: string;
  to: string;
  access: 'summaries' | 'full';
  expiresAt: string;
};

const namePattern = /^[a-zA-Z0-9_-]+$/;
const repoPattern = /^[\w-]+\/(?:[\w.-]+|\*)$/;
const invalid = 'Invalid recall workspace configuration';

function loadPolicy() {
  const members = new Map<string, string>();
  const grants = new Map<string, Grant>();
  let raw: string;
  try {
    raw = readFileSync(join(homedir(), '.config', 'recall', 'workspaces.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { members, grants };
    throw new Error('Cannot read recall workspace configuration');
  }
  try {
    const config = JSON.parse(raw);
    const groups = config.workspaces;
    if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw new Error();
    for (const [name, entries] of Object.entries(groups)) {
      if (!namePattern.test(name) || !Array.isArray(entries) || !entries.length) throw new Error();
      for (const entry of entries) {
        if (typeof entry !== 'string') throw new Error();
        const key = isAbsolute(entry)
          ? existsSync(join(entry, '.git')) && gitDirectory(entry)
          : repoPattern.test(entry) && entry.toLowerCase();
        if (!key || members.has(key)) throw new Error();
        members.set(key, name);
      }
    }
    if (config.grants !== undefined && !Array.isArray(config.grants)) throw new Error();
    for (const grant of config.grants ?? []) {
      const { from, to, access, expiresAt } = grant;
      const key = from + ':' + to;
      if (typeof from !== 'string' || typeof to !== 'string' || from === to ||
          !Object.hasOwn(groups, from) || !Object.hasOwn(groups, to) || grants.has(key) ||
          (access !== 'summaries' && access !== 'full') ||
          (expiresAt !== 'never' && (typeof expiresAt !== 'string' ||
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expiresAt) ||
            new Date(expiresAt).toISOString() !== expiresAt.replace('Z', '.000Z')))) throw new Error();
      grants.set(key, grant);
    }
  } catch {
    throw new Error(invalid);
  }
  return { members, grants };
}

function checkoutRoot(cwd: string): string | undefined {
  try {
    for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) return dir;
      if (dir === dirname(dir)) return;
    }
  } catch {
    return;
  }
}

export function scopeDatabase(db: DatabaseSync, target?: string): 'summaries' | 'full' {
  const { members, grants } = loadPolicy();
  const directory = gitDirectory(process.cwd());
  if (!directory) throw new Error('Run recall inside a Git repository');
  const groups = new Map<string, string | undefined>();
  const origins = new Map<string, string | undefined>();
  function group(dir: string, cwd: string): string | undefined {
    if (!groups.has(dir)) {
      const repo = githubRepo(cwd);
      origins.set(dir, repo);
      const matches = new Set([members.get(dir), repo && members.get(repo),
        repo && members.get(repo.split('/')[0] + '/*')].filter(Boolean));
      if (matches.size > 1) throw new Error('Repository belongs to multiple workspaces');
      groups.set(dir, matches.values().next().value);
    }
    return groups.get(dir);
  }

  const source = group(directory, process.cwd());
  const grant = source && target ? grants.get(source + ':' + target) : undefined;
  if (target !== undefined && source !== target &&
      (!grant || (grant.expiresAt !== 'never' && Date.parse(grant.expiresAt) <= Date.now()))) {
    throw new Error('Workspace access denied');
  }

  const selected = target ?? source;
  db.exec('CREATE TEMP TABLE allowed_locations (id INTEGER PRIMARY KEY)');
  const add = db.prepare('INSERT INTO allowed_locations VALUES (?)');
  const locations = db.prepare('SELECT id, cwd, repo FROM locations').all() as
    { id: number; cwd: string; repo: string | null }[];
  const checkouts = new Map<string, string | undefined>();
  for (const { id, cwd, repo } of locations) {
    if (!repo || !isAbsolute(cwd)) continue;
    const root = checkoutRoot(cwd);
    if (!root) continue;
    if (!checkouts.has(root)) checkouts.set(root, gitDirectory(root));
    const dir = checkouts.get(root);
    if (!dir || (selected ? group(dir, root) !== selected : dir !== directory)) continue;
    const origin = origins.get(dir);
    if (origin && repo.toLowerCase() !== origin) continue;
    add.run(id);
  }

  db.exec(`
    CREATE TEMP ${db.isTransaction ? 'TABLE' : 'VIEW'} sessions AS
      SELECT s.* FROM main.sessions s
      WHERE s.location_id IN (SELECT id FROM allowed_locations)
        AND NOT EXISTS (
          SELECT 1 FROM main.messages m
          WHERE m.session_id = s.session_id
            AND (m.location_id IS NULL OR m.location_id NOT IN (SELECT id FROM allowed_locations))
        )
  `);
  if (db.isTransaction) db.exec('CREATE UNIQUE INDEX temp.visible_session_ids ON sessions (session_id)');
  return grant?.access ?? 'full';
}
