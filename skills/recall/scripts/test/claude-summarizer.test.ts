import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { claudeSummarizer, parseClaudeOutput } from '../src/claude-summarizer.ts';
import { renderPrompt, type SummarizerFailure } from '../src/summarizer-call.ts';
import { tempDir } from './helpers.ts';

const SUMMARY = { purpose: 'p', outcome: 'o', decisions: [], pitfalls: [], open_questions: [], related: [] };
const input = {
  sessionId: 's1',
  title: '題名',
  repo: 'acme/widget',
  prLinks: ['https://github.com/acme/widget/pull/7'],
  issues: ['#55'],
  transcript: '[user] 本文',
};

function fakeClaude(script: string): { command: string; logPath: string } {
  const dir = tempDir();
  const command = join(dir, 'claude');
  const logPath = join(dir, 'log.json');
  writeFileSync(
    command,
    `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args: process.argv.slice(2), stdin, cwd: process.cwd(), env: process.env }));
${script}
`,
  );
  chmodSync(command, 0o755);
  return { command, logPath };
}

describe('claudeSummarizer', () => {
  it('sends the prompt on stdin and returns summary, model and cost', async () => {
    const { command, logPath } = fakeClaude(
      `console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: ${JSON.stringify(SUMMARY)}, total_cost_usd: 0.02, modelUsage: { 'fake-haiku': {} } }));`,
    );
    const output = await claudeSummarizer({ command, model: 'custom-model' })(input);
    assert.deepEqual(output, { summary: SUMMARY, model: 'fake-haiku', costUsd: 0.02 });
    const log = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.ok(log.stdin.includes('[user] 本文'));
    assert.ok(log.stdin.includes('acme/widget'));
    assert.ok(log.args.includes('custom-model'));
  });

  it('leaves no session behind and cannot re-trigger hooks or use tools', async () => {
    const { command, logPath } = fakeClaude(`console.log(JSON.stringify({ structured_output: {} }));`);
    await claudeSummarizer({ command })(input);
    const { args, cwd, env } = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.ok(args.includes('--no-session-persistence'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.match(args[args.indexOf('--settings') + 1], /disableAllHooks/);
    assert.ok(cwd.endsWith('/recall-summarize'));
    assert.equal(env.RECALL_SUMMARIZING, '1');
    assert.equal(env.CLAUDECODE, undefined);
  });

  it('rejects on a non-zero exit, with stderr in the message', async () => {
    const { command } = fakeClaude(`console.error('rate limited'); process.exit(3);`);
    await assert.rejects(claudeSummarizer({ command })(input), /exited with 3: rate limited/);
  });

  it('retries once when the model misses the schema, adding up the cost', async () => {
    const { command } = fakeClaude(`
      const marker = process.argv[1] + '.tried';
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, '');
        console.log(JSON.stringify({ is_error: true, subtype: 'error_max_structured_output_retries', total_cost_usd: 0.01 }));
        process.exit(1);
      }
      console.log(JSON.stringify({ structured_output: ${JSON.stringify(SUMMARY)}, total_cost_usd: 0.02 }));`);
    const output = await claudeSummarizer({ command })(input);
    assert.deepEqual(output.summary, SUMMARY);
    assert.ok(Math.abs(output.costUsd! - 0.03) < 1e-9);
  });

  it('gives up after the retry, reporting the reason and the cost spent', async () => {
    const { command } = fakeClaude(
      `console.log(JSON.stringify({ is_error: true, subtype: 'error_max_structured_output_retries', errors: ['bad'], total_cost_usd: 0.01 })); process.exit(1);`,
    );
    await assert.rejects(claudeSummarizer({ command })(input), (error: SummarizerFailure) => {
      assert.match(error.message, /error_max_structured_output_retries \["bad"\]/);
      assert.ok(Math.abs(error.costUsd - 0.02) < 1e-9);
      return true;
    });
  });

  it('does not retry other failures', async () => {
    const { command } = fakeClaude(`
      const count = process.argv[1] + '.count';
      fs.appendFileSync(count, 'x');
      process.exit(2);`);
    await assert.rejects(claudeSummarizer({ command })(input), /exited with 2/);
    assert.equal(readFileSync(`${command}.count`, 'utf8'), 'x');
  });

  it('rejects when the command does not exist', async () => {
    await assert.rejects(claudeSummarizer({ command: '/nonexistent/claude' })(input), /ENOENT/);
  });
});

describe('parseClaudeOutput', () => {
  it('rejects non-JSON, reported errors and missing output', () => {
    assert.throws(() => parseClaudeOutput('not json'), /not JSON/);
    assert.throws(() => parseClaudeOutput('{"is_error":true,"subtype":"error_max_budget_usd"}'), /error_max_budget_usd/);
    assert.throws(() => parseClaudeOutput('{"is_error":false}'), /no structured_output/);
  });
});

describe('renderPrompt', () => {
  it('marks missing metadata and wraps the transcript', () => {
    const prompt = renderPrompt({ ...input, title: null, repo: null, prLinks: [], issues: [] });
    assert.ok(prompt.includes('title: (none)'));
    assert.ok(prompt.includes('<transcript>\n[user] 本文\n</transcript>'));
  });
});
