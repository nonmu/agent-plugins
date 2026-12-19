import assert from 'node:assert/strict';
import { rmSync, writeFileSync, utimesSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claudeSource } from '../src/sources/claude.ts';
import { describe, it } from 'node:test';
import { importLogs } from '../src/importer.ts';
import { setup, writeJsonl, user, assistant, text, toolUse } from './helpers.ts';

const messages = (db: ReturnType<typeof setup>['db']) =>
  db.prepare('SELECT * FROM messages ORDER BY id').all() as Array<Record<string, unknown>>;

describe('what is kept', () => {
  it('keeps user text, assistant text, and tool name with input gist', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', '文字列の発言'),
      user('s1', [text('配列の発言')]),
      assistant('s1', [text('回答です')]),
      assistant('s1', [toolUse('Bash', { command: 'git status', description: 'ignored' })]),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const rows = messages(db);
    assert.deepEqual(rows.map((r) => r['text']), ['文字列の発言', '配列の発言', '回答です', '[Bash] git status']);
    assert.equal(rows[3]!['tool_name'], 'Bash');
    assert.equal(rows[3]!['role'], 'assistant');
  });

  it('keeps every block of a line that carries both text and a tool call under one row', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      assistant('s1', [text('調べます'), toolUse('Grep', { pattern: 'needle', path: 'src' })]),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual(messages(db).map((r) => r['text']), ['調べます\n[Grep] needle src']);
  });

  it('leaves file bodies out of Write and Edit, keeping the path', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      assistant('s1', [toolUse('Write', { file_path: '/a.ts', content: 'SECRET_BODY' })]),
      assistant('s1', [toolUse('Edit', { file_path: '/b.ts', old_string: 'OLD_BODY', new_string: 'NEW_BODY' })]),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual(messages(db).map((r) => r['text']), ['[Write] /a.ts', '[Edit] /b.ts']);
  });

  it('keeps the question text of AskUserQuestion', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      assistant('s1', [toolUse('AskUserQuestion', { questions: [{ question: 'どちらにしますか', options: [] }] })]),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual(messages(db).map((r) => r['text']), ['[AskUserQuestion] どちらにしますか']);
  });

  it('caps long tool input', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      assistant('s1', [toolUse('Bash', { command: 'x'.repeat(5000) })]),
      assistant('s1', [toolUse('mcp__foo__bar', { query: 'y'.repeat(5000), n: 3 })]),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const [bash, mcp] = messages(db);
    assert.ok((bash!['text'] as string).length < 2100);
    assert.ok((mcp!['text'] as string).length < 300);
    assert.ok((mcp!['text'] as string).startsWith('[mcp__foo__bar] query=y'));
  });
});

describe('what is dropped', () => {
  it('drops tool results, thinking, images, attachments, API records and snapshots', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', [{ type: 'tool_result', tool_use_id: 't', content: 'RESULT_BODY' }]),
      user('s1', [{ type: 'image', source: {} }]),
      assistant('s1', [{ type: 'thinking', thinking: 'THINKING_BODY' }]),
      assistant('s1', [{ type: 'advisor_tool_result', content: 'ADVICE_BODY' }]),
      { type: 'attachment', uuid: 'a1', sessionId: 's1', attachment: { body: 'ATTACHMENT_BODY' } },
      { type: 'api-request-blob', sessionId: 's1', message: { content: 'API_BODY' } },
      { type: 'file-history-snapshot', messageId: 'm', snapshot: {} },
      { type: 'system', uuid: 'y1', sessionId: 's1', subtype: 'api_error', content: 'ERR' },
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(messages(db).length, 0);
  });

  it('drops meta lines, compaction summaries and API error messages', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', 'meta', { isMeta: true }),
      user('s1', 'summary', { isCompactSummary: true }),
      assistant('s1', [text('API error')], { isApiErrorMessage: true }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(messages(db).length, 0);
  });

  it("drops records from recall's own summarizer calls", async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'summarize this', { cwd: '/tmp/recall-summarize' })]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(messages(db).length, 0);
  });

  it('strips harness-injected blocks but keeps the user text around them', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', '<system-reminder>injected</system-reminder>\n本当の発言'),
      user('s1', '<task-notification id="1">injected</task-notification>'),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual(messages(db).map((r) => r['text']), ['本当の発言']);
  });
});

describe('metadata', () => {
  it('uses the last custom-title and falls back to ai-title separately', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      { type: 'custom-title', sessionId: 's1', customTitle: 'old' },
      user('s1', 'hello there'),
      { type: 'ai-title', sessionId: 's1', aiTitle: 'ai name' },
      { type: 'custom-title', sessionId: 's1', customTitle: 'new' },
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const row = db.prepare('SELECT custom_title, ai_title FROM sessions').get() as Record<string, string>;
    assert.equal(row['custom_title'], 'new');
    assert.equal(row['ai_title'], 'ai name');
  });

  it('records PR links without duplicates', async () => {
    const { projects, db } = setup();
    const link = {
      type: 'pr-link',
      sessionId: 's1',
      prNumber: 42,
      prUrl: 'https://github.com/acme/widget/pull/42',
      prRepository: 'acme/widget',
      timestamp: '2026-01-15T03:00:00.000Z',
    };
    writeJsonl(projects, 'p/s1.jsonl', [link, link]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual({ ...(db.prepare('SELECT number, repo FROM pr_links').get() as object) }, {
      number: 42,
      repo: 'acme/widget',
    });
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pr_links').get() as { n: number }).n, 1);
  });

  it('keys records by their own sessionId when one file holds several sessions', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/file.jsonl', [user('a', 'first session'), user('b', 'second session')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const ids = db.prepare('SELECT session_id, message_count FROM sessions ORDER BY 1').all();
    assert.deepEqual(ids.map((r) => ({ ...r })), [
      { session_id: 'a', message_count: 1 },
      { session_id: 'b', message_count: 1 },
    ]);
  });

  it('stores subagent messages under the parent session with their agent id', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'main line')]);
    writeJsonl(projects, 'p/s1/subagents/agent-a1.jsonl', [
      assistant('s1', [text('subagent report')], { isSidechain: true, agentId: 'a1' }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.deepEqual(messages(db).map((r) => r['agent_id']), [null, 'a1']);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 1);
  });

  it('picks the most used location as the session location', async () => {
    const { projects, db } = setup();
    const other = '/home/test/ghq/github.com/acme/other';
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', 'one', { cwd: other }),
      user('s1', 'two'),
      user('s1', 'three'),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const row = db
      .prepare('SELECT l.repo FROM sessions s JOIN locations l ON l.id = s.location_id')
      .get() as { repo: string };
    assert.equal(row.repo, 'acme/widget');
  });
});

describe('idempotence', () => {
  it('skips unchanged files on the second run', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'hello there')]);
    const first = await importLogs(db, [{ source: claudeSource, root: projects }]);
    const second = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(first.imported, 1);
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 1);
  });

  it('adds only new lines when a file grows', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'first line')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'second line')]);
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.imported, 1);
    assert.equal(result.messagesAdded, 1);
    assert.equal(messages(db).length, 2);
  });

  it('re-reads a file whose mtime changed without duplicating rows', async () => {
    const { projects, db } = setup();
    const path = writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'hello there')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.imported, 1);
    assert.equal(result.messagesAdded, 0);
    assert.equal(messages(db).length, 1);
    const fts = db.prepare(`SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH '"hello"'`).get() as { n: number };
    assert.equal(fts.n, 1);
  });

  it('stores the same uuid separately per session', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'shared line', { uuid: 'same' })]);
    writeJsonl(projects, 'p/s2.jsonl', [user('s2', 'shared line', { uuid: 'same' })]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(messages(db).length, 2);
  });

  it('keeps rows after the source JSONL is deleted', async () => {
    const { projects, db } = setup();
    const path = writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'hello there')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    rmSync(path);
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.files, 0);
    assert.equal(messages(db).length, 1);
  });
});

describe('robustness', () => {
  it('counts broken lines and keeps going', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', 'before broken'),
      '{"type":"user","message":',
      'not json at all',
      '[1,2,3]',
      user('s1', 'after broken'),
    ]);
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.badLines, 3);
    assert.deepEqual(messages(db).map((r) => r['text']), ['before broken', 'after broken']);
  });

  it('picks up a truncated last line once the write completes', async () => {
    const { projects, db } = setup();
    const line = JSON.stringify(user('s1', 'completed later'));
    const path = join(projects, 's1.jsonl');
    writeFileSync(path, line.slice(0, 20));
    const first = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(first.badLines, 1);
    writeFileSync(path, `${line}\n`);
    const second = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(second.messagesAdded, 1);
  });

  it('handles a multi-megabyte line', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      user('s1', [{ type: 'tool_result', content: 'x'.repeat(8 * 1024 * 1024) }]),
      user('s1', 'after huge'),
    ]);
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.badLines, 0);
    assert.equal(messages(db).length, 1);
  });

  it('continues past a file it cannot read', async () => {
    const { projects, db } = setup();
    mkdirSync(join(projects, 'a-directory.jsonl'));
    writeJsonl(projects, 'b.jsonl', [user('s1', 'readable file')]);
    const errors: string[] = [];
    const result = await importLogs(db, [{ source: claudeSource, root: projects }], { onFileError: (path) => errors.push(path) });
    assert.equal(result.failed, 1);
    assert.equal(errors.length, 1);
    assert.equal(messages(db).length, 1);
  });

  it('tolerates records with an unexpected shape', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      { type: 'user', sessionId: 's1' },
      { type: 'assistant', sessionId: 's1', uuid: 'u', timestamp: 't', message: { content: 'not an array' } },
      { type: 'user', uuid: 'no-session', timestamp: 't', message: { content: 'x' } },
      assistant('s1', [null, 3, { type: 'tool_use' }]),
    ]);
    const result = await importLogs(db, [{ source: claudeSource, root: projects }]);
    assert.equal(result.failed, 0);
    assert.deepEqual(messages(db).map((r) => r['text']), ['[unknown]']);
  });
});
