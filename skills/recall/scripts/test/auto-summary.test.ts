import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir, user, writeJsonl } from './helpers.ts';

function fixture() {
  const home = tempDir();
  const config = join(home, '.config/recall');
  mkdirSync(config, { recursive: true });
  const allow = (repos: string) => writeFileSync(join(config, 'auto-summarize-repos'), repos);
  const fake = join(home, 'claude');
  const calls = join(home, 'calls');
  writeFileSync(fake, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.readFileSync(0);
    fs.appendFileSync(${JSON.stringify(calls)}, 'called\\n');
    console.log(JSON.stringify({ structured_output: {
      purpose: 'test', outcome: 'ok', decisions: [], pitfalls: [], open_questions: [], related: []
    }}));
  `, { mode: 0o700 });
  const env = {
    HOME: home, TMPDIR: home, PATH: process.env['PATH'], RECALL_DB: join(home, 'recall.db'),
    CLAUDE_CONFIG_DIR: home, CODEX_HOME: join(home, 'codex'),
    RECALL_AUTO_IMPORT: '1', RECALL_AUTO_SUMMARIZE: '1', RECALL_CLAUDE_BIN: fake,
  };
  function checkout(name: string, origin: string) {
    const cwd = join(home, name);
    execFileSync('git', ['init', '-q', cwd], { env });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd, env });
    return cwd;
  }
  function seed(id: string, cwd: string, extra: object[] = []) {
    writeJsonl(join(home, 'projects'), id + '.jsonl', [
      ...Array.from({ length: 5 }, () => user(id, 'synthetic message', { cwd })),
      ...extra,
    ]);
  }
  function end(id: string, cwd: string, settings = {}) {
    execFileSync(process.execPath, [join(import.meta.dirname, '../session-end.ts'), '--worker', id, cwd],
      { env: { ...env, ...settings } });
  }
  function cli(cwd: string, ...args: string[]) {
    return JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, '../recall.ts'), ...args, '--json'],
      { cwd, env, encoding: 'utf8' }));
  }
  const count = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  return { allow, checkout, seed, end, cli, count };
}

describe('automatic summary policy', () => {
  it('imports without permission and only sends the exact allowed session, even with import disabled', () => {
    const { allow, checkout, seed, end, cli, count } = fixture();
    const cwd = checkout('checkout', 'https://github.com/acme/widget.git');
    seed('one', cwd);
    seed('two', cwd);
    end('one', cwd);
    assert.equal(cli(cwd, 'stats').messages.total, 10);
    allow('widget\nacme/*\nacme/widget-extra\nother/widget\n');
    end('one', cwd);
    assert.equal(count(), 0);
    allow('other/project\n ACME/Widget \r\n');
    end('one', cwd, { RECALL_AUTO_IMPORT: '0' });
    assert.equal(count(), 1);
    assert.equal(cli(cwd, 'stats').summaries.sessions, 1);
    allow('');
    end('two', cwd);
    assert.equal(count(), 1);
    assert.equal(cli(cwd, 'summarize', '--session', 'two').summarized, 1);
  });

  it('accepts all Git repos only by explicit opt-in and still rejects mixed or unknown sessions', () => {
    const { allow, checkout, seed, end, count } = fixture();
    const first = checkout('first', 'https://example.org/team/private.git');
    const second = checkout('second', 'git@github.com:acme/widget.git');
    const plain = tempDir();
    const nested = join(first, 'src');
    mkdirSync(nested);
    seed('first', first, [user('first', 'subdirectory', { cwd: nested })]);
    seed('second', second);
    seed('mixed', first, [user('mixed', 'other', { cwd: second })]);
    seed('unknown', first, [user('unknown', 'unknown', { cwd: null })]);
    seed('plain', plain);
    allow('acme/widget\n*');
    end('first', first);
    assert.equal(count(), 0);
    allow('*\n');
    end('mixed', first);
    end('unknown', first);
    end('plain', plain);
    assert.equal(count(), 0);
    end('first', first);
    end('second', second);
    assert.equal(count(), 2);
  });

  it('rejects missing, mixed, mismatched and non-GitHub locations, including subagents', () => {
    const { allow, checkout, seed, end, count } = fixture();
    const cwd = checkout('repo', 'git@github.com:acme/widget.git');
    const other = checkout('other', 'ssh://git@github.com/acme/other.git');
    const mirror = checkout('mirror', 'https://example.org/acme/widget.git');
    allow('acme/widget\nacme/other');
    seed('unknown', cwd, [user('unknown', 'unknown', { cwd: null })]);
    seed('mixed', cwd, [user('mixed', 'other', { cwd: other, agentId: 'sub' })]);
    seed('mismatch', other);
    seed('mirror', mirror);
    seed('allowed', cwd);
    for (const id of ['unknown', 'mixed', 'mismatch', 'missing']) end(id, cwd);
    end('mirror', mirror);
    assert.equal(count(), 0);
    end('allowed', cwd);
    assert.equal(count(), 1);
  });
});
