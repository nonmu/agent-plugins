import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createZstdCompress } from 'node:zlib';
import { importLogs } from '../src/importer.ts';
import { codexSource, createCodexParser } from '../src/sources/codex.ts';
import { showSession } from '../src/queries.ts';
import { setup, REPO_CWD, writeJsonl } from './helpers.ts';

const SESSION = '01aa0000-0000-7000-8000-000000000001';
const SUBAGENT = '01aa0000-0000-7000-8000-000000000002';

let ordinal = 0;
const line = (type: string, payload: object, timestamp = '2026-01-15T03:00:00.000Z') => ({
  ordinal: ordinal++,
  timestamp,
  type,
  payload,
});
const meta = (id = SESSION, overrides: object = {}) =>
  line('session_meta', {
    id,
    session_id: SESSION,
    cwd: REPO_CWD,
    git: { branch: 'main', commit_hash: 'abc', repository_url: 'https://example.test/acme/widget.git' },
    ...overrides,
  });
let itemId = 0;
const message = (role: string, ...texts: string[]) =>
  line('response_item', {
    type: 'message',
    id: `msg_${++itemId}`,
    role,
    content: texts.map((text) => ({ type: role === 'assistant' ? 'output_text' : 'input_text', text })),
  });
const functionCall = (name: string, args: object) =>
  line('response_item', { type: 'function_call', id: `fc_${++itemId}`, name, arguments: JSON.stringify(args) });
const customCall = (name: string, input: string) =>
  line('response_item', { type: 'custom_tool_call', id: `ct_${++itemId}`, name, input });

function parseAll(records: Array<Record<string, unknown>>) {
  const parse = createCodexParser();
  return records.map((record) => parse(record)).filter((record) => record !== null);
}

function texts(records: ReturnType<typeof parseAll>) {
  return records.map((record) => (record.kind === 'message' ? record.text : ''));
}

describe('createCodexParser', () => {
  it('keeps user and assistant messages under the session, with its cwd and branch', () => {
    const [user, assistant] = parseAll([meta(), message('user', '検索を直して'), message('assistant', '直します')]);
    assert.deepEqual(
      { kind: user?.kind, role: user?.kind === 'message' && user.role, sessionId: user?.sessionId, text: user?.kind === 'message' && user.text },
      { kind: 'message', role: 'user', sessionId: SESSION, text: '検索を直して' },
    );
    assert.equal(assistant?.kind === 'message' && assistant.role, 'assistant');
    assert.equal(user?.kind === 'message' && user.cwd, REPO_CWD);
    assert.equal(user?.kind === 'message' && user.gitBranch, 'main');
  });

  it('drops developer messages and blocks the harness injects into the user turn', () => {
    const records = parseAll([
      meta(),
      message('developer', 'sandbox rules'),
      message('user', '# AGENTS.md instructions for /repo\n\nbe brief', '<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>'),
      message('user', '<environment_context>x</environment_context>', 'ここだけ残す'),
    ]);
    assert.deepEqual(texts(records), ['ここだけ残す']);
  });

  it('strips an injected tag block in front of what the person wrote', () => {
    const records = parseAll([meta(), message('user', '<in-app-browser-context>\n<url>x</url>\n</in-app-browser-context>\n\nこの画面を直して')]);
    assert.deepEqual(texts(records), ['この画面を直して']);
  });

  it('drops attachment placeholders', () => {
    assert.deepEqual(texts(parseAll([meta(), message('user', '<image name=a.png>', '見て')])), ['見て']);
  });

  it('keeps a user message that merely mentions a tag', () => {
    assert.deepEqual(texts(parseAll([meta(), message('user', '<div> が崩れる')])), ['<div> が崩れる']);
  });

  it('drops reasoning, tool output and token records', () => {
    const records = parseAll([
      meta(),
      line('response_item', { type: 'reasoning', id: 'r1', summary: [] }),
      line('response_item', { type: 'function_call_output', call_id: 'c', output: 'secret output' }),
      line('event_msg', { type: 'token_count' }),
    ]);
    assert.deepEqual(records, []);
  });

  it('files shell calls under Bash, reading commands out of exec code', () => {
    const [direct, code, plain] = parseAll([
      meta(),
      functionCall('exec_command', { cmd: 'git status' }),
      customCall('exec', 'text(await tools.exec_command({cmd:"cat \\"a b\\"","max_output_tokens":10}));\ntext(await tools.exec_command({cmd:"ls"}));'),
      customCall('exec', 'const x = 1;'),
    ]);
    assert.equal(direct?.kind === 'message' && direct.toolName, 'Bash');
    assert.equal(direct?.kind === 'message' && direct.text, '[Bash] git status');
    assert.equal(code?.kind === 'message' && code.text, '[Bash] cat "a b"\nls');
    assert.equal(plain?.kind === 'message' && plain.text, '[Bash] const x = 1;');
  });

  it('files patches under Edit with the paths only', () => {
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-secret body\n+new body\n*** Add File: src/b.ts\n+x\n*** End Patch';
    const [record] = parseAll([meta(), customCall('apply_patch', patch)]);
    assert.equal(record?.kind === 'message' && record.toolName, 'Edit');
    assert.equal(record?.kind === 'message' && record.text, '[Edit] src/a.ts src/b.ts');
  });

  it('finds the paths of a patch applied from exec code, where its newlines are still escaped', () => {
    const code = 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: src/a.ts\\n@@\\n-x\\n+y\\n*** End Patch"));';
    const [record] = parseAll([meta(), customCall('exec', code)]);
    assert.equal(record?.kind === 'message' && record.toolName, 'Edit');
    assert.equal(record?.kind === 'message' && record.text, '[Edit] src/a.ts');
  });

  it('files spawned agents under Agent and keeps other tools by name', () => {
    const [spawned, other] = parseAll([
      meta(),
      functionCall('spawn_agent', { task_name: 't', message: '調査して' }),
      functionCall('view_image', { path: 'a.png' }),
    ]);
    assert.equal(spawned?.kind === 'message' && spawned.text, '[Agent] 調査して');
    assert.equal(other?.kind === 'message' && other.toolName, 'view_image');
  });

  it('follows the cwd when a later turn changes it', () => {
    const [record] = parseAll([meta(), line('turn_context', { cwd: '/home/test/other' }), message('user', 'hello')]);
    assert.equal(record?.kind === 'message' && record.cwd, '/home/test/other');
  });

  it('keeps nothing from recall summarizer runs', () => {
    assert.deepEqual(parseAll([meta(SESSION, { cwd: '/tmp/recall-summarize' }), message('user', 'hello')]), []);
  });

  it('ignores lines before the session meta', () => {
    assert.deepEqual(parseAll([message('user', 'hello')]), []);
  });
});

describe('importing Codex logs', () => {
  it('stores a subagent under the root session and skips the parent history it copied', async () => {
    const { projects, db } = setup();
    ordinal = 0;
    const parentCopy = message('user', 'コピーされた親の発言');
    writeJsonl(projects, '2026/01/15/rollout-root.jsonl', [
      meta(),
      { ...parentCopy },
      message('assistant', '親の返答'),
    ]);
    ordinal = 0;
    writeJsonl(projects, '2026/01/15/rollout-sub.jsonl', [
      meta(SUBAGENT, { agent_path: '/root/security', subagent_history_start_ordinal: 3 }),
      meta(),
      { ...parentCopy, ordinal: 2 },
      { ...message('assistant', 'サブエージェントの報告'), ordinal: 3 },
    ]);
    const result = await importLogs(db, [{ source: codexSource, root: projects }]);
    assert.equal(result.messagesAdded, 3);

    const session = showSession(db, SESSION, { includeSubagents: true });
    assert.equal(session?.agent, 'codex');
    assert.equal(session?.git_branch, 'main');
    const sub = session?.messages.find((m) => m.text === 'サブエージェントの報告');
    assert.equal(sub?.agent_id, '/root/security');
    assert.equal(session?.messages.find((m) => m.text === 'コピーされた親の発言')?.agent_id, null);
  });

  it('reads archived .jsonl.zst logs and does not duplicate a session moved into the archive', async () => {
    const { projects, db } = setup();
    ordinal = 0;
    const records = [meta(), message('user', 'アーカイブされた発言')];
    writeJsonl(projects, 'sessions/rollout-a.jsonl', records);
    mkdirSync(join(projects, 'archived_sessions'));
    await pipeline(
      Readable.from([records.map((r) => JSON.stringify(r)).join('\n') + '\n']),
      createZstdCompress(),
      createWriteStream(join(projects, 'archived_sessions', 'rollout-a.jsonl.zst')),
    );
    const result = await importLogs(db, [{ source: codexSource, root: projects }]);
    assert.equal(result.imported, 2);
    assert.equal(result.messagesAdded, 1);
  });

  it('reports a corrupt archive as a failed file and keeps going', async () => {
    const { projects, db } = setup();
    writeFileSync(join(projects, 'broken.jsonl.zst'), 'not zstd');
    ordinal = 0;
    writeJsonl(projects, 'good.jsonl', [meta(), message('user', 'hello there')]);
    const failed: string[] = [];
    const result = await importLogs(db, [{ source: codexSource, root: projects }], {
      onFileError: (path) => failed.push(path),
    });
    assert.equal(result.failed, 1);
    assert.equal(result.messagesAdded, 1);
    assert.match(failed[0]!, /broken/);
  });

  it('can be filtered by agent through the CLI', () => {
    const { projects, dbPath } = setup();
    ordinal = 0;
    execFileSync('git', ['init', '-q', projects]);
    writeJsonl(projects, 'rollout.jsonl', [meta(SESSION, { cwd: projects }), message('user', 'コーデックスの発言')]);
    const cli = join(import.meta.dirname, '..', 'recall.ts');
    const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args, '--db', dbPath, '--json'], { cwd: projects, encoding: 'utf8', env: { HOME: projects, PATH: process.env['PATH'] } });
    run('import', '--agent', 'codex', '--dir', projects);
    assert.equal(JSON.parse(run('list', '--agent', 'codex')).length, 1);
    assert.equal(JSON.parse(run('list', '--agent', 'claude')).length, 0);
    assert.equal(JSON.parse(run('search', 'コーデックス', '--agent', 'codex')).messages[0].agent, 'codex');
    assert.equal(JSON.parse(run('search', 'コーデックス', '--agent', 'claude')).messages.length, 0);
  });
});
