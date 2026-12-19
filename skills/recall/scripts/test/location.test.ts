import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveLocation } from '../src/location.ts';
import { tempDir } from './helpers.ts';

describe('resolveLocation', () => {
  it('reads owner/repo from a ghq path, even inside a subdirectory', () => {
    assert.deepEqual(resolveLocation('/gone/ghq/github.com/acme/widget/packages/ui'), {
      repo: 'acme/widget',
      worktree: null,
    });
  });

  it('recognizes worktree directories on paths that no longer exist', () => {
    assert.deepEqual(resolveLocation('/gone/ghq/github.com/acme/widget/.claude/worktrees/feat-x/src'), {
      repo: 'acme/widget',
      worktree: 'feat-x',
    });
    assert.deepEqual(resolveLocation('/gone/ghq/github.com/acme/widget/.worktrees/feat-y'), {
      repo: 'acme/widget',
      worktree: 'feat-y',
    });
  });

  it('returns no repo for a missing path outside ghq', () => {
    assert.deepEqual(resolveLocation('/gone/nowhere'), { repo: null, worktree: null });
  });

  it('uses the origin remote of a repository on disk', () => {
    const root = tempDir();
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git/config'), '[remote "origin"]\n\turl = git@github.com:acme/plain.git\n');
    mkdirSync(join(root, 'sub'));
    assert.deepEqual(resolveLocation(join(root, 'sub')), { repo: 'acme/plain', worktree: null });
  });

  it('falls back to the directory name without a remote', () => {
    const root = join(tempDir(), 'local-only');
    mkdirSync(join(root, '.git'), { recursive: true });
    assert.deepEqual(resolveLocation(root), { repo: 'local-only', worktree: null });
  });

  it('follows a linked worktree back to its main repository', () => {
    const base = tempDir();
    const main = join(base, 'main-repo');
    mkdirSync(join(main, '.git/worktrees/wt1'), { recursive: true });
    writeFileSync(join(main, '.git/config'), '[remote "origin"]\n\turl = https://github.com/acme/linked.git\n');
    const worktree = join(base, 'elsewhere');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(main, '.git/worktrees/wt1')}\n`);
    assert.deepEqual(resolveLocation(worktree), { repo: 'acme/linked', worktree: 'wt1' });
  });
});
