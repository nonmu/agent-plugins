import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { importLogs } from '../src/importer.ts';
import { saveSummary } from '../src/knowledge.ts';
import { claudeSource } from '../src/sources/claude.ts';
import { setup, tempDir, user, writeJsonl } from './helpers.ts';

const bin = join(import.meta.dirname, '../recall.ts');
const groups = { team: ['acme/*'], personal: ['me/widget'] };
const grant = { from: 'team', to: 'personal', access: 'summaries', expiresAt: '2099-01-01T00:00:00Z' };

async function fixture() {
  const home = tempDir();
  const { dbPath, db, projects } = setup();
  const config = join(home, '.config/recall');
  mkdirSync(config, { recursive: true });
  const env = { HOME: home, PATH: process.env['PATH'], RECALL_DB: dbPath, RECALL_CLAUDE_BIN: '/missing' };
  function checkout(name: string, repo: string) {
    const cwd = join(home, name);
    execFileSync('git', ['init', '-q', cwd], { env });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/' + repo + '.git'], { cwd, env });
    return cwd;
  }
  const a = checkout('one', 'acme/widget');
  const b = checkout('two', 'acme/api');
  const c = checkout('three', 'me/widget');
  const isolated = checkout('other', 'other/widget');
  for (const [id, cwd] of Object.entries({ alpha: a, beta: b, private: c, mixed: a, unknown: a, other: isolated })) {
    writeJsonl(projects, id + '.jsonl', [
      { type: 'custom-title', sessionId: id, customTitle: 'private title' },
      ...Array.from({ length: 5 }, () => user(id, 'marker-' + id, { cwd })),
      ...(id === 'mixed' ? [user(id, 'hidden', { agentId: 'sub', cwd: c })] : []),
      ...(id === 'unknown' ? [user(id, 'hidden', { cwd: null })] : []),
    ]);
  }
  await importLogs(db, [{ source: claudeSource, root: projects }]);
  saveSummary(db, 'private', {
    purpose: 'marker-private', outcome: 'ok', decisions: [{ what: 'marker-private', why: 'ok', rejected: [] }],
    pitfalls: [], open_questions: [], related: [],
  }, { sourceMessageCount: 5, model: null, costUsd: null, inputChars: 10 });
  const policy = (value: object) => writeFileSync(join(config, 'workspaces.json'), JSON.stringify(value));
  function run(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  }
  const ids = (cwd: string, ...args: string[]) => run(cwd, 'list', ...args).map((s: { session_id: string }) => s.session_id).sort();
  return { home, a, b, c, isolated, policy, run, ids };
}

describe('workspace access', () => {
  it('defaults to the current checkout across reads, stats and manual summaries', async () => {
    const { home, a, c, run, ids } = await fixture();
    assert.deepEqual(ids(a), ['alpha']);
    assert.deepEqual(ids(a, '--repo', 'me/widget'), []);
    assert.deepEqual(run(a, 'search', 'marker-private'), { decisions: [], summaries: [], messages: [] });
    assert.deepEqual(run(a, 'decisions'), []);
    assert.throws(() => run(a, 'show', 'priv'), /not found/);
    assert.throws(() => run(a, 'show', 'mixed', '--subagents'), /not found/);
    assert.equal(run(a, 'stats').messages.total, 5);
    assert.equal(run(a, 'stats').summaries.sessions, 0);
    assert.equal(run(a, 'summarize', '--dry-run', '--force').remaining, 1);
    assert.equal(run(a, 'summarize', '--session', 'private', '--force').summarized, 0);
    assert.equal(run(c, 'show', 'priv').messages.length, 5);
    assert.throws(() => ids(home), /Git repository/);
  });

  it('groups only configured repos and keeps unrelated repos separate', async () => {
    const { a, b, c, isolated, policy, run, ids } = await fixture();
    policy({ workspaces: groups });
    assert.deepEqual(ids(a), ['alpha', 'beta']);
    assert.deepEqual(ids(b, '--repo', 'acme/widget'), ['alpha']);
    assert.deepEqual(ids(c), ['private']);
    assert.deepEqual(ids(isolated), ['other']);
    assert.equal(run(a, 'show', 'beta').messages.length, 5);
    assert.throws(() => ids(isolated, '--workspace', 'team'), /denied/);
    assert.throws(() => ids(a, '--workspace', 'personal'), /denied/);
    policy({ workspaces: { local: [a, b] } });
    assert.deepEqual(ids(a), ['alpha', 'beta']);
  });

  it('shares linked worktrees while excluding stale paths and ambiguous origins', async () => {
    const { home, a, b, ids, policy } = await fixture();
    const env = { HOME: home, PATH: process.env['PATH'] };
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: a, env });
    const linked = join(home, 'linked');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: a, env });
    assert.deepEqual(ids(linked), ['alpha']);
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/replaced.git'], { cwd: b, env });
    policy({ workspaces: groups });
    assert.deepEqual(ids(a), ['alpha']);
    policy({ workspaces: { team: [join(a, 'missing')] } });
    assert.throws(() => ids(a), /Invalid/);
  });

  it('requires an explicit target and a live directional grant with the right access', async () => {
    const { a, c, policy, run, ids } = await fixture();
    const target = ['--workspace', 'personal'];
    policy({ workspaces: groups, grants: [grant] });
    assert.deepEqual(run(a, 'decisions'), []);
    const result = run(a, 'search', 'marker-private', ...target);
    assert.equal(result.summaries.length, 1);
    assert.equal(result.decisions[0].title, null);
    assert.deepEqual(result.messages, []);
    assert.throws(() => run(a, 'show', 'private', ...target), /summaries/);
    assert.throws(() => ids(a, ...target), /summaries/);
    assert.throws(() => run(a, 'summarize', ...target), /does not support/);
    assert.throws(() => ids(c, '--workspace', 'team'), /denied/);
    policy({ workspaces: groups, grants: [{ ...grant, access: 'full', expiresAt: 'never' }] });
    assert.deepEqual(ids(a, ...target), ['private']);
    assert.equal(run(a, 'show', 'private', ...target).messages.length, 5);
    policy({ workspaces: groups, grants: [{ ...grant, expiresAt: '2001-01-01T00:00:00Z' }] });
    assert.throws(() => run(a, 'decisions', ...target), /denied/);
    policy({ workspaces: groups, grants: [{ ...grant, expiresAt: 'bad' }] });
    assert.throws(() => ids(a), /Invalid/);
    policy({ workspaces: { ...groups, duplicate: ['acme/widget'] } });
    assert.throws(() => ids(a), /multiple/);
  });
});
