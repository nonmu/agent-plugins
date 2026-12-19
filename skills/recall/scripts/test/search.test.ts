import assert from 'node:assert/strict';
import { claudeSource } from '../src/sources/claude.ts';
import { describe, it } from 'node:test';
import { importLogs } from '../src/importer.ts';
import { parseTerms, search, snippetAround } from '../src/search.ts';
import { setup, writeJsonl, user, assistant, text, toolUse } from './helpers.ts';

async function seeded() {
  const context = setup();
  writeJsonl(context.projects, 'p/s1.jsonl', [
    { type: 'custom-title', sessionId: 's1', customTitle: '認証の調査' },
    user('s1', '認証トークンの有効期限を確認したい', { timestamp: '2026-03-01T00:00:00.000Z' }),
    assistant('s1', [text('fetchUserProfile が AuthContext を参照しています')], { timestamp: '2026-03-01T00:01:00.000Z' }),
    assistant('s1', [toolUse('Bash', { command: 'rg 100%_done' })], { timestamp: '2026-03-01T00:02:00.000Z' }),
  ]);
  writeJsonl(context.projects, 'p/s2.jsonl', [
    user('s2', '別リポジトリの認証トークンの話', {
      timestamp: '2026-06-01T00:00:00.000Z',
      cwd: '/home/test/ghq/github.com/acme/other/.claude/worktrees/wt1',
    }),
  ]);
  await importLogs(context.db, [{ source: claudeSource, root: context.projects }]);
  return context;
}

describe('search', () => {
  it('finds a Japanese substring through the trigram index', async () => {
    const { db } = await seeded();
    const hits = search(db, 'トークン');
    assert.deepEqual(hits.map((h) => h.session_id), ['s2', 's1']);
  });

  it('finds an English identifier, ignoring case', async () => {
    const { db } = await seeded();
    assert.equal(search(db, 'fetchUserProfile')[0]!.session_id, 's1');
    assert.equal(search(db, 'FETCHUSERPROFILE')[0]!.session_id, 's1');
    assert.equal(search(db, 'UserProf')[0]!.session_id, 's1');
  });

  it('falls back to LIKE for terms under three characters', async () => {
    const { db } = await seeded();
    assert.deepEqual(search(db, '認証').map((h) => h.session_id), ['s2', 's1']);
    assert.equal(search(db, 'rg')[0]!.tool_name, 'Bash');
  });

  it('requires all terms, mixing indexed and short ones', async () => {
    const { db } = await seeded();
    assert.deepEqual(search(db, 'トークン 別').map((h) => h.session_id), ['s2']);
    assert.deepEqual(search(db, 'fetchUserProfile 認証').length, 0);
  });

  it('treats query syntax characters literally', async () => {
    const { db } = await seeded();
    assert.equal(search(db, '100%_done').length, 1);
    assert.equal(search(db, '%_').length, 1);
    assert.equal(search(db, '%%').length, 0);
    assert.deepEqual(search(db, 'a"b* OR (x)'), []);
  });

  it('keeps quoted phrases together', async () => {
    assert.deepEqual(parseTerms('foo "bar baz" qux'), ['foo', 'bar baz', 'qux']);
    const { db } = await seeded();
    assert.equal(search(db, '"AuthContext を参照"').length, 1);
    assert.equal(search(db, '"AuthContext 参照"').length, 0);
  });

  it('filters by repo, accepting owner/repo or repo', async () => {
    const { db } = await seeded();
    for (const repo of ['acme/other', 'other', 'ACME/OTHER']) {
      assert.deepEqual(search(db, 'トークン', { repo }).map((h) => h.session_id), ['s2']);
    }
    assert.deepEqual(search(db, 'トークン', { repo: 'her' }), []);
  });

  it('filters by --since', async () => {
    const { db } = await seeded();
    const hits = search(db, 'トークン', { since: '2026-05-01T00:00:00.000Z' });
    assert.deepEqual(hits.map((h) => h.session_id), ['s2']);
  });

  it('honors --limit', async () => {
    const { db } = await seeded();
    assert.equal(search(db, 'トークン', { limit: 1 }).length, 1);
  });

  it('returns session id, time, repo, worktree, title and matched context', async () => {
    const { db } = await seeded();
    const [newer, older] = search(db, 'トークン');
    assert.equal(newer!.repo, 'acme/other');
    assert.equal(newer!.worktree, 'wt1');
    assert.equal(newer!.timestamp, '2026-06-01T00:00:00.000Z');
    assert.equal(older!.repo, 'acme/widget');
    assert.equal(older!.title, '認証の調査');
    assert.ok(older!.snippet.includes('認証トークンの有効期限'));
  });

  it('reports a re-logged uuid once, under the oldest session', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/orig.jsonl', [
      user('orig', 'duplicated message', { uuid: 'same', timestamp: '2026-01-01T00:00:00.000Z' }),
    ]);
    writeJsonl(projects, 'p/fork.jsonl', [
      user('fork', 'older in fork first', { timestamp: '2026-02-01T00:00:00.000Z' }),
      user('fork', 'duplicated message', { uuid: 'same', timestamp: '2026-01-01T00:00:00.000Z' }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const hits = search(db, 'duplicated');
    assert.equal(hits.length, 1);
  });

  it('caps hits per session, prefers the main thread and reports the total', async () => {
    const { projects, db } = setup();
    const lines = Array.from({ length: 5 }, (_, i) =>
      user('s1', `needle main ${i}`, { timestamp: `2026-01-0${i + 1}T00:00:00.000Z` }),
    );
    lines.push(
      assistant('s1', [text('needle subagent')], {
        isSidechain: true,
        agentId: 'a1',
        timestamp: '2026-02-01T00:00:00.000Z',
      }) as never,
    );
    writeJsonl(projects, 'p/s1.jsonl', lines);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const hits = search(db, 'needle');
    assert.equal(hits.length, 3);
    assert.ok(hits.every((h) => h.agent_id === null));
    assert.equal(hits[0]!.session_hits, 6);
  });

  it('can exclude subagents, and finds them by default when only they match', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1/subagents/agent-a1.jsonl', [
      assistant('s1', [text('only in subagent')], { isSidechain: true, agentId: 'a1' }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(search(db, 'subagent')[0]!.agent_id, 'a1');
    assert.deepEqual(search(db, 'subagent', { includeSubagents: false }), []);
  });

  it('rejects an empty query', async () => {
    const { db } = await seeded();
    assert.throws(() => search(db, '   '), /empty/);
  });
});

describe('snippetAround', () => {
  it('shows text around the match with ellipses when cut', () => {
    const body = `${'前'.repeat(200)}目印${'後'.repeat(200)}`;
    const snippet = snippetAround(body, ['目印']);
    assert.ok(snippet.startsWith('…前'));
    assert.ok(snippet.endsWith('後…'));
    assert.ok(snippet.includes('目印'));
    assert.ok(snippet.length < 170);
  });

  it('collapses whitespace so one hit stays on one line', () => {
    assert.equal(snippetAround('a\n\n  needle\nb', ['needle']), 'a needle b');
  });
});
