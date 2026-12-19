import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export type Location = { repo: string | null; worktree: string | null };

const WORKTREE_PATH = /^(.*?)\/(?:\.claude\/worktrees|\.worktrees)\/([^/]+)/;
const GHQ_PATH = /\/ghq\/[^/]+\/([^/]+\/[^/]+)/;

export function resolveLocation(cwd: string): Location {
  const worktreeMatch = cwd.match(WORKTREE_PATH);
  const root = worktreeMatch ? worktreeMatch[1]! : cwd;
  const worktree = worktreeMatch ? worktreeMatch[2]! : null;

  const ghq = root.match(GHQ_PATH);
  if (ghq) return { repo: ghq[1]!, worktree };
  return findRepoOnDisk(root, worktree);
}

function findRepoOnDisk(start: string, worktree: string | null): Location {
  for (let dir = start; ; dir = dirname(dir)) {
    const gitPath = join(dir, '.git');
    const kind = entryKind(gitPath);
    if (kind === 'dir') return { repo: repoName(dir), worktree };
    if (kind === 'file') {
      const linked = linkedWorktree(gitPath);
      return linked
        ? { repo: repoName(linked.mainRoot), worktree: worktree ?? linked.name }
        : { repo: repoName(dir), worktree };
    }
    if (dirname(dir) === dir) return { repo: null, worktree };
  }
}

function entryKind(path: string): 'dir' | 'file' | null {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
}

function linkedWorktree(gitFile: string): { mainRoot: string; name: string } | null {
  const match = readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
  if (!match) return null;
  const gitDir = resolve(dirname(gitFile), match[1]!);
  const worktreeMatch = gitDir.match(/^(.*)\/\.git\/worktrees\/([^/]+)$/);
  return worktreeMatch ? { mainRoot: worktreeMatch[1]!, name: worktreeMatch[2]! } : null;
}

function repoName(root: string): string {
  try {
    const config = readFileSync(join(root, '.git', 'config'), 'utf8');
    const url = config.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/)?.[1];
    const fromRemote = url?.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/)?.[1];
    if (fromRemote) return fromRemote;
  } catch {
  }
  return basename(root);
}
