import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { gitDirectory, githubRepo } from './repository.ts';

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
