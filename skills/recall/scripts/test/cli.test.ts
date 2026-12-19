import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { MIGRATIONS } from '../src/db.ts';
import { setup as setupDb, tempDir, writeJsonl as appendLog, user, assistant, text, toolUse } from './helpers.ts';

const bin = fileURLToPath(new URL('../recall.ts', import.meta.url));
const run = promisify(execFile);

function setup() {
  const paths = setupDb();
  const root = dirname(paths.projects);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'], { cwd: root });
  return paths;
}

function writeJsonl(projects: string, path: string, lines: object[]) {
  return appendLog(projects, path, lines.map(line => ({ ...line, cwd: dirname(projects) })));
}

async function recall(dbPath: string, projects: string, ...args: string[]) {
  return run(process.execPath, [bin, ...args], {
    cwd: dirname(projects),
    env: { ...process.env, HOME: dirname(projects), RECALL_DB: dbPath, CLAUDE_CONFIG_DIR: dirname(projects), CODEX_HOME: join(dirname(projects), 'no-codex') },
  });
}

async function recallWith(extraEnv: object, dbPath: string, projects: string, ...args: string[]) {
  return run(process.execPath, [bin, ...args], {
    cwd: dirname(projects),
    env: { ...process.env, HOME: dirname(projects), RECALL_DB: dbPath, CLAUDE_CONFIG_DIR: dirname(projects), CODEX_HOME: join(dirname(projects), 'no-codex'), ...extraEnv },
  });
}

async function seeded() {
  const { projects, dbPath } = setup();
  writeJsonl(projects, 'p/11111111-aaaa.jsonl', [
    { type: 'custom-title', sessionId: '11111111-aaaa', customTitle: 'タイトル' },
    { type: 'pr-link', sessionId: '11111111-aaaa', prNumber: 7, prUrl: 'https://github.com/acme/widget/pull/7', prRepository: 'acme/widget' },
    user('11111111-aaaa', '#55 の検索機能を直す', { timestamp: '2026-01-01T00:00:00.000Z' }),
    assistant('11111111-aaaa', [text('searchIndex を修正')], { timestamp: '2026-01-01T00:00:01.000Z' }),
    assistant('11111111-aaaa', [text('subagent の内容')], {
      isSidechain: true,
      agentId: 'a1',
      timestamp: '2026-01-01T00:00:02.000Z',
    }),
  ]);
  await recall(dbPath, projects, 'import');
  return { projects, dbPath };
}

describe('CLI', () => {
  it('import reports counts and writes nothing to stderr', async () => {
    const { projects, dbPath } = setup();
    writeJsonl(projects, 'a.jsonl', [user('s', 'hello there')]);
    const { stdout, stderr } = await recall(dbPath, projects, 'import', '--json');
    assert.equal(JSON.parse(stdout).imported, 1);
    assert.equal(stderr, '');
    const again = await recall(dbPath, projects, 'import', '--json');
    assert.equal(JSON.parse(again.stdout).skipped, 1);
  });

  it('search --json returns the fields a caller needs', async () => {
    const { projects, dbPath } = await seeded();
    const { stdout } = await recall(dbPath, projects, 'search', '検索機能', '--json');
    const { messages: [hit] } = JSON.parse(stdout);
    assert.equal(hit.session_id, '11111111-aaaa');
    assert.equal(hit.title, 'タイトル');
    assert.equal(hit.repo, 'acme/widget');
    assert.equal(hit.timestamp, '2026-01-01T00:00:00.000Z');
    assert.ok(hit.snippet.includes('検索機能'));
  });

  it('search prints a readable line with the full session id', async () => {
    const { projects, dbPath } = await seeded();
    const { stdout } = await recall(dbPath, projects, 'search', 'searchIndex');
    assert.ok(stdout.includes('11111111-aaaa'));
    assert.ok(stdout.includes('searchIndex'));
  });

  it('accepts --since forms and rejects garbage with exit code 2', async () => {
    const { projects, dbPath } = await seeded();
    const old = await recall(dbPath, projects, 'search', '検索機能', '--since', '2025-12-01', '--json');
    assert.equal(JSON.parse(old.stdout).messages.length, 1);
    const recent = await recall(dbPath, projects, 'search', '検索機能', '--since', '1d', '--json');
    assert.equal(JSON.parse(recent.stdout).messages.length, 0);
    await assert.rejects(recall(dbPath, projects, 'search', 'x', '--since', 'someday'), { code: 2 });
  });

  it('list shows sessions, show resolves an id prefix and hides subagents unless asked', async () => {
    const { projects, dbPath } = await seeded();
    const list = JSON.parse((await recall(dbPath, projects, 'list', '--json')).stdout);
    assert.equal(list[0].title, 'タイトル');
    assert.equal(list[0].message_count, 3);

    const show = JSON.parse((await recall(dbPath, projects, 'show', '11111111', '--json')).stdout);
    assert.equal(show.messages.length, 2);
    assert.deepEqual(show.pr_links.map((p: { number: number }) => p.number), [7]);
    assert.deepEqual(show.issues, [{ repo: '', number: 55 }]);

    const full = JSON.parse((await recall(dbPath, projects, 'show', '11111111', '--subagents', '--json')).stdout);
    assert.equal(full.messages.length, 3);
    const page = JSON.parse((await recall(dbPath, projects, 'show', '11111111', '--offset', '1', '--limit', '1', '--json')).stdout);
    assert.equal(page.messages[0].text, 'searchIndex を修正');
  });

  it('show fails cleanly for an unknown session', async () => {
    const { projects, dbPath } = await seeded();
    await assert.rejects(recall(dbPath, projects, 'show', 'nope'), { code: 1 });
  });

  it('stats reports scoped counts and omits global file sizes', async () => {
    const { projects, dbPath } = await seeded();
    const stats = JSON.parse((await recall(dbPath, projects, 'stats', '--json')).stdout);
    assert.equal(stats.schema_version, MIGRATIONS.length);
    assert.equal(stats.messages.total, 3);
    assert.equal(stats.messages.subagent, 1);
    assert.equal(stats.pr_links, 1);
    assert.equal(stats.db_bytes, undefined);
    assert.equal(stats.files, undefined);
  });

  it('summarize uses the configured command, feeds search and show, and skips on rerun', async () => {
    const { projects, dbPath } = setup();
    writeJsonl(projects, 'a.jsonl', [
      user('s1', '依頼します'),
      assistant('s1', [text('作業します')]),
      assistant('s1', [toolUse('Edit', { file_path: '/a.ts' })]),
      assistant('s1', [text('確認します')]),
      assistant('s1', [text('完了しました')]),
    ]);
    await recall(dbPath, projects, 'import');

    const fake = join(tempDir(), 'claude');
    const summary = {
      purpose: '目的の文章',
      outcome: '結果の文章',
      decisions: [{ what: '判断の文章', why: '理由の文章', rejected: ['却下した案'] }],
      pitfalls: [],
      open_questions: [],
      related: [],
    };
    writeFileSync(
      fake,
      `#!/usr/bin/env node\nrequire('node:fs').readFileSync(0);\nconsole.log(JSON.stringify({ structured_output: ${JSON.stringify(summary)}, total_cost_usd: 0.5 }));\n`,
    );
    chmodSync(fake, 0o755);
    const env = { RECALL_CLAUDE_BIN: fake };

    const first = JSON.parse((await recallWith(env, dbPath, projects, 'summarize', '--json')).stdout);
    assert.equal(first.summarized, 1);
    const second = JSON.parse((await recallWith(env, dbPath, projects, 'summarize', '--json')).stdout);
    assert.equal(second.summarized, 0);
    assert.equal(second.upToDate, 1);

    const found = JSON.parse((await recall(dbPath, projects, 'search', '判断の文章', '--json')).stdout);
    assert.equal(found.decisions[0].what, '判断の文章');
    const body = JSON.parse((await recall(dbPath, projects, 'search', '作業します', '--json')).stdout);
    assert.equal(body.messages.length, 1);
    const decisions = JSON.parse((await recall(dbPath, projects, 'decisions', '--json')).stdout);
    assert.deepEqual(decisions[0].rejected, ['却下した案']);
    const show = JSON.parse((await recall(dbPath, projects, 'show', 's1', '--json')).stdout);
    assert.equal(show.summary.purpose, '目的の文章');
    const human = (await recall(dbPath, projects, 'search', '文章')).stdout;
    assert.ok(human.indexOf('== decisions ==') < human.indexOf('== summaries =='));
    const stats = JSON.parse((await recall(dbPath, projects, 'stats', '--json')).stdout);
    assert.deepEqual(stats.summaries, { sessions: 1, decisions: 1, cost_usd: 0.5 });
  });

  it('summarize exits 1 on failure without losing the DB', async () => {
    const { projects, dbPath } = setup();
    writeJsonl(projects, 'a.jsonl', [
      user('s1', '依頼します'),
      assistant('s1', [toolUse('Write', { file_path: '/a.ts' })]),
      assistant('s1', [text('1')]),
      assistant('s1', [text('2')]),
      assistant('s1', [text('3')]),
    ]);
    await recall(dbPath, projects, 'import');
    await assert.rejects(
      recallWith({ RECALL_CLAUDE_BIN: '/nonexistent/claude' }, dbPath, projects, 'summarize'),
      { code: 1 },
    );
    const stats = JSON.parse((await recall(dbPath, projects, 'stats', '--json')).stdout);
    assert.equal(stats.messages.total, 5);
  });

  it('search on a missing DB points to import', async () => {
    const { projects } = setup();
    await assert.rejects(recall('/nonexistent/x.db', projects, 'search', 'abc'), /recall import/);
  });

  it('never modifies the source files', async () => {
    const { projects, dbPath } = setup();
    const path = writeJsonl(projects, 'a.jsonl', [user('s', 'hello there')]);
    const before = readFileSync(path);
    await recall(dbPath, projects, 'import');
    assert.deepEqual(readFileSync(path), before);
  });
});

describe('recall scope', () => {
  it('rejects ambiguous summaries before opening a database or calling an agent', async () => {
    const { projects, dbPath } = setup();
    for (const args of [
      ['--session', ''], ['--session=   '], ['--session', 'a', '--session', 'b'],
      ['--repo', 'apple'], ['--agent', 'codex'], ['--since', '1d'], ['--no-subagents'], ['some-id'],
    ]) {
      await assert.rejects(recall(dbPath, projects, 'summarize', ...args), { code: 2 });
    }
  });

  it('restricts dry runs to the selected session', async () => {
    const { projects, dbPath } = setup();
    for (const id of ['first', 'second']) {
      writeJsonl(projects, id + '.jsonl', Array.from({ length: 6 }, (_, i) => user(id, String(i))));
    }
    await recall(dbPath, projects, 'import');
    const count = async (...args: string[]) =>
      JSON.parse((await recall(dbPath, projects, 'summarize', '--dry-run', '--json', ...args)).stdout).remaining;
    assert.equal(await count(), 2);
    assert.equal(await count('--session', 'first'), 1);
    assert.equal(await count('--session', 'missing'), 0);
  });
});
