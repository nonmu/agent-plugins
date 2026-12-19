import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

function git(cwd: string, ...args: string[]): string | undefined {
  if (!isAbsolute(cwd)) return;
  const result = spawnSync('git', args, {
    cwd,
    env: { PATH: process.env['PATH'] },
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.status === 0) return result.stdout.replace(/\r?\n$/, '');
}

function gitDirectory(cwd: string): string | undefined {
  return git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
}

function githubRepo(cwd: string): string | undefined {
  const url = git(cwd, 'config', '--local', '--no-includes', '--get-all', 'remote.origin.url');
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(url ?? '')?.[1]?.toLowerCase();
}

function allowedRepos(): string[] {
  try {
    return readFileSync(join(homedir(), '.config', 'recall', 'auto-summarize-repos'), 'utf8')
      .split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean);
  } catch {
    return [];
  }
}

export function canAutoSummarize(db: DatabaseSync, sessionId: string, cwd: string): boolean {
  const allowed = allowedRepos();
  if (!allowed.length) return false;
  const all = allowed.length === 1 && allowed[0] === '*';
  const repo = all ? undefined : githubRepo(cwd);
  if (!all && (!repo || !allowed.includes(repo))) return false;

  const directory = gitDirectory(cwd);
  if (!directory) return false;
  const locations = db.prepare(`
    SELECT DISTINCT l.repo, l.cwd
    FROM messages m JOIN sessions s ON s.session_id = m.session_id
    LEFT JOIN locations l ON l.id = m.location_id
    WHERE s.session_id = ? AND s.agent = 'claude'
  `).all(sessionId) as { repo: string | null; cwd: string | null }[];
  return locations.length > 0 && locations.every(location =>
    (all || location.repo?.toLowerCase() === repo) && location.cwd !== null &&
    (location.cwd === cwd || gitDirectory(location.cwd) === directory));
}
