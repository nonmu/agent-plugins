import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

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

export function gitDirectory(cwd: string): string | undefined {
  return git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
}

export function githubRepo(cwd: string): string | undefined {
  const url = git(cwd, 'config', '--local', '--no-includes', '--get-all', 'remote.origin.url');
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i
    .exec(url ?? '')?.[1]?.toLowerCase();
}
