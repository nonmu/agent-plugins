import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir, user, writeJsonl } from './test/helpers.ts';

const script = join(import.meta.dirname, 'session-end.ts');
const both = { RECALL_AUTO_IMPORT: '1', RECALL_AUTO_SUMMARIZE: '1' };

function sandbox({ delay = 0, exitCode = 0 } = {}) {
  const dir = tempDir();
  const log = join(dir, 'hook.log');
  const calls = join(dir, 'calls');
  const hook = join(dir, 'session-end.ts');
  copyFileSync(script, hook);
  writeFileSync(join(dir, 'recall.ts'), `
    import { appendFileSync } from 'node:fs';
    await new Promise(resolve => setTimeout(resolve, ${delay}));
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log('output of', process.argv[2]);
    process.exitCode = ${exitCode};
  `);
  function run(env: Record<string, string>, input = '{"session_id":"abc-123","cwd":"/workspace"}', entry = hook) {
    const result = spawnSync(process.execPath, [entry], {
      input, encoding: 'utf8', timeout: 10_000,
      env: { HOME: dir, PATH: dir, RECALL_HOOK_LOG: log, ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, '');
  }
  function recorded() {
    return existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }
  return { dir, log, run, recorded };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('condition not met in time');
}

describe('session-end hook', () => {
  it('does nothing by default or for unrecognized opt-in values, even with recall on PATH', () => {
    const { dir, log, run } = sandbox();
    writeFileSync(join(dir, 'recall'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    run({});
    run({ RECALL_AUTO_IMPORT: '0', RECALL_AUTO_SUMMARIZE: 'true' });
    assert.equal(existsSync(log), false);
  });

  it('runs import then summarize for the session and logs their output', async () => {
    const { log, run, recorded } = sandbox();
    run(both);
    await waitFor(() => readFileSync(log, 'utf8').includes('output of summarize'));
    assert.deepEqual(recorded(), [['import'], ['summarize', '--session', 'abc-123', '--auto-cwd', '/workspace']]);
    assert.match(readFileSync(log, 'utf8'), /abc-123/);
  });

  it('imports synthetic logs via the bundled CLI without a PATH installation or summarization', async () => {
    const { dir, log, run } = sandbox();
    const db = join(dir, 'recall.db');
    writeJsonl(join(dir, 'projects'), 'p/session.jsonl', [user('abc-123', 'test message')]);
    run({ RECALL_AUTO_IMPORT: '1', CLAUDE_CONFIG_DIR: dir, RECALL_DB: db }, undefined, script);
    await waitFor(() => readFileSync(log, 'utf8').includes('messages added: 1'));
    assert.ok(existsSync(db));
    assert.equal(statSync(db).mode & 0o077, 0);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /summarized:/);
  });

  it('runs only the selected step', async () => {
    for (const [env, expected] of [
      [{ RECALL_AUTO_IMPORT: '1' }, ['import']],
      [{ RECALL_AUTO_SUMMARIZE: '1' }, ['summarize', '--session', 'abc-123', '--auto-cwd', '/workspace']],
    ] as const) {
      const { run, recorded } = sandbox();
      run(env);
      await waitFor(() => recorded().length >= 1);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.deepEqual(recorded(), [expected]);
    }
  });

  it('returns without waiting for the background job', async () => {
    const { run, recorded } = sandbox({ delay: 2000 });
    const startedAt = performance.now();
    run({ RECALL_AUTO_IMPORT: '1' });
    assert.ok(performance.now() - startedAt < 1500);
    assert.equal(recorded().length, 0);
    await waitFor(() => recorded().length === 1);
  });

  it('skips automatic summary if import failed or the hook lacks a working directory', async () => {
    for (const [exitCode, input] of [[1, undefined], [0, '{"session_id":"abc"}']] as const) {
      const { run, recorded } = sandbox({ exitCode });
      run(both, input);
      await waitFor(() => recorded().length === 1);
      await new Promise(resolve => setTimeout(resolve, 250));
      assert.deepEqual(recorded(), [['import']]);
    }
  });

  it('ends quietly on unusable input or a recursive call', () => {
    const { log, run } = sandbox();
    for (const input of ['', 'not json', '{}', '{"session_id":1}', '{"session_id":""}', '{"session_id":"  "}']) run(both, input);
    run({ ...both, RECALL_SUMMARIZING: '1' });
    assert.equal(existsSync(log), false);
  });

  it('passes the session ID as one literal argument', async () => {
    const { dir, run, recorded } = sandbox();
    const marker = join(dir, 'pwned');
    const id = 'x"; touch ' + marker + '; "';
    run(both, JSON.stringify({ session_id: id, cwd: '/workspace' }));
    await waitFor(() => recorded().length === 2);
    assert.deepEqual(recorded()[1], ['summarize', '--session', id, '--auto-cwd', '/workspace']);
    assert.equal(existsSync(marker), false);
  });

  it('rotates an oversized log', async () => {
    const { log, run, recorded } = sandbox();
    writeFileSync(log, 'x'.repeat(2 * 1024 * 1024));
    run(both);
    await waitFor(() => recorded().length === 2);
    assert.equal(statSync(log + '.1').size, 2 * 1024 * 1024);
    assert.ok(statSync(log).size < 1024);
  });
});
