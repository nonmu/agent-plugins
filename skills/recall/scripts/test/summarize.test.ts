import assert from 'node:assert/strict';
import { claudeSource } from '../src/sources/claude.ts';
import { describe, it } from 'node:test';
import { importLogs } from '../src/importer.ts';
import { getSummary, parseSummary, searchDecisions, searchSummaries, type Summary } from '../src/knowledge.ts';
import { buildTranscript, classify, summarizeSessions, type Summarizer, type SummaryInput } from '../src/summarize.ts';
import { setup, writeJsonl, user, assistant, text, toolUse } from './helpers.ts';

const SUMMARY: Summary = {
  purpose: '認証の不具合を直す',
  outcome: 'トークン更新を修正した',
  decisions: [{ what: 'refreshToken を分離', why: '責務を分けるため', rejected: ['グローバル変数で共有'] }],
  pitfalls: ['期限切れは 401 で返る'],
  open_questions: ['監視の追加'],
  related: ['acme/widget#7'],
};

function fakeSummarizer(summary: unknown = SUMMARY) {
  const calls: SummaryInput[] = [];
  const summarizer: Summarizer = async (input) => {
    calls.push(input);
    return { summary, model: 'fake-model', costUsd: 0.01 };
  };
  return { summarizer, calls };
}

const editSession = (id: string, timestamp = '2026-01-01T00:00:00.000Z') => [
  user(id, '直してください', { timestamp }),
  assistant(id, [text('修正します')], { timestamp }),
  assistant(id, [toolUse('Edit', { file_path: '/a.ts', old_string: 'x', new_string: 'y' })], { timestamp }),
  assistant(id, [toolUse('Bash', { command: 'pnpm test' })], { timestamp }),
  assistant(id, [text('完了しました')], { timestamp }),
];

const stats = (overrides: object) => ({
  session_id: 's',
  main_count: 20,
  user_count: 5,
  edit_count: 0,
  source_message_count: null,
  ...overrides,
});

describe('classify', () => {
  it('treats a chat without edits and under five user messages as too short', () => {
    assert.equal(classify(stats({ user_count: 4 })), 'too-short');
    assert.equal(classify(stats({ user_count: 5 })), 'stale');
  });

  it('accepts a session with edits even with one user message', () => {
    assert.equal(classify(stats({ user_count: 1, edit_count: 1 })), 'stale');
  });

  it('treats under five main messages as too short even with edits', () => {
    assert.equal(classify(stats({ main_count: 4, edit_count: 1 })), 'too-short');
  });

  it('is up to date only while the message count matches', () => {
    assert.equal(classify(stats({ source_message_count: 20 })), 'up-to-date');
    assert.equal(classify(stats({ source_message_count: 19 })), 'stale');
    assert.equal(classify(stats({ source_message_count: 20 }), true), 'stale');
  });
});

describe('buildTranscript', () => {
  const row = (role: 'user' | 'assistant', content: string, tool_name: string | null = null) => ({
    role,
    tool_name,
    text: content,
  });

  it('labels messages, keeps action tools and drops read-only ones', () => {
    const transcript = buildTranscript([
      row('user', '質問'),
      row('assistant', '[Read] /a.ts', 'Read'),
      row('assistant', '[Edit] /a.ts', 'Edit'),
      row('assistant', '回答'),
    ]);
    assert.equal(transcript, '[user] 質問\n[Edit] /a.ts\n[assistant] 回答');
  });

  it('tightens per-message caps before dropping messages', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row('user', `m${i}-${'あ'.repeat(5000)}`));
    const transcript = buildTranscript(rows, 12_000);
    assert.ok(transcript.length <= 12_000);
    for (let i = 0; i < 10; i++) assert.ok(transcript.includes(`m${i}-`));
  });

  it('drops tool calls before cutting conversation further', () => {
    const rows = [
      ...Array.from({ length: 10 }, () => row('assistant', 'x'.repeat(3000))),
      row('assistant', '[Bash] marker-command', 'Bash'),
    ];
    assert.ok(!buildTranscript(rows, 9000).includes('marker-command'));
  });

  it('keeps the head and tail with a marker when caps are not enough', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => row('user', `m${i} ${'x'.repeat(300)}`));
    const transcript = buildTranscript(rows, 10_000);
    assert.ok(transcript.length <= 10_000);
    assert.ok(transcript.includes('m0 '));
    assert.ok(transcript.includes('m1999 '));
    assert.match(transcript, /messages omitted/);
  });
});

describe('parseSummary', () => {
  it('accepts the expected shape', () => {
    assert.deepEqual(parseSummary(SUMMARY), SUMMARY);
  });

  it('rejects off-shape output', () => {
    assert.throws(() => parseSummary(null));
    assert.throws(() => parseSummary({ ...SUMMARY, purpose: 1 }));
    assert.throws(() => parseSummary({ ...SUMMARY, decisions: 'x' }));
    assert.throws(() => parseSummary({ ...SUMMARY, decisions: [{ what: 'a' }] }));
    assert.throws(() => parseSummary({ ...SUMMARY, pitfalls: [1] }));
  });
});

describe('summarizeSessions', () => {
  it('stores a summary and its decisions', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const result = await summarizeSessions(db, fakeSummarizer().summarizer);
    assert.equal(result.summarized, 1);
    assert.equal(result.costUsd, 0.01);
    const saved = getSummary(db, 's1')!;
    assert.equal(saved.purpose, SUMMARY.purpose);
    assert.deepEqual(saved.decisions, SUMMARY.decisions);
    assert.deepEqual(saved.related, SUMMARY.related);
    assert.equal(saved.model, 'fake-model');
  });

  it('sends the main thread and metadata, without subagents', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [
      { type: 'custom-title', sessionId: 's1', customTitle: '手動タイトル' },
      { type: 'pr-link', sessionId: 's1', prNumber: 7, prUrl: 'https://github.com/acme/widget/pull/7', prRepository: 'acme/widget' },
      ...editSession('s1'),
    ]);
    writeJsonl(projects, 'p/s1/subagents/agent-a1.jsonl', [
      assistant('s1', [text('SUBAGENT_ONLY')], { isSidechain: true, agentId: 'a1' }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    await summarizeSessions(db, summarizer);
    const [input] = calls;
    assert.equal(input!.title, '手動タイトル');
    assert.equal(input!.repo, 'acme/widget');
    assert.deepEqual(input!.prLinks, ['https://github.com/acme/widget/pull/7']);
    assert.ok(input!.transcript.includes('[user] 直してください'));
    assert.ok(input!.transcript.includes('[Edit] /a.ts'));
    assert.ok(!input!.transcript.includes('SUBAGENT_ONLY'));
  });

  it('skips short sessions and does not call the summarizer', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', 'ちょっと質問'), assistant('s1', [text('回答')])]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    const result = await summarizeSessions(db, summarizer);
    assert.equal(result.tooShort, 1);
    assert.equal(calls.length, 0);
  });

  it('skips an unchanged session on the second run', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    await summarizeSessions(db, summarizer);
    const second = await summarizeSessions(db, summarizer);
    assert.equal(second.upToDate, 1);
    assert.equal(calls.length, 1);
  });

  it('rebuilds when the session grows, replacing old decisions', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    await summarizeSessions(db, fakeSummarizer().summarizer);

    writeJsonl(projects, 'p/s1.jsonl', [user('s1', '続きです')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const updated = { ...SUMMARY, decisions: [{ what: '新しい判断', why: '理由', rejected: [] }] };
    const result = await summarizeSessions(db, fakeSummarizer(updated).summarizer);
    assert.equal(result.summarized, 1);
    assert.deepEqual(getSummary(db, 's1')!.decisions.map((d) => d.what), ['新しい判断']);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM decisions').get() as { n: number }).n, 1);
  });

  it('does not rebuild when only a subagent grew', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    await summarizeSessions(db, fakeSummarizer().summarizer);
    writeJsonl(projects, 'p/s1/subagents/agent-a1.jsonl', [
      assistant('s1', [text('later')], { isSidechain: true, agentId: 'a1' }),
    ]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    await summarizeSessions(db, summarizer);
    assert.equal(calls.length, 0);
  });

  it('continues past a failure and retries it on the next run', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1', '2026-02-01T00:00:00.000Z'));
    writeJsonl(projects, 'p/s2.jsonl', editSession('s2', '2026-01-01T00:00:00.000Z'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);

    const failed: string[] = [];
    const flaky: Summarizer = async (input) => {
      if (input.sessionId === 's1') throw new Error('boom');
      return { summary: SUMMARY, model: null, costUsd: null };
    };
    const first = await summarizeSessions(db, flaky, { onFailure: (id) => failed.push(id) });
    assert.deepEqual(failed, ['s1']);
    assert.equal(first.failed, 1);
    assert.equal(first.summarized, 1);
    assert.equal(getSummary(db, 's1'), null);

    const { summarizer, calls } = fakeSummarizer();
    const second = await summarizeSessions(db, summarizer);
    assert.deepEqual(calls.map((c) => c.sessionId), ['s1']);
    assert.equal(second.summarized, 1);
  });

  it('counts what a failed call cost', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const failing: Summarizer = async () => {
      throw Object.assign(new Error('boom'), { costUsd: 0.02 });
    };
    const result = await summarizeSessions(db, failing);
    assert.equal(result.costUsd, 0.02);
  });

  it('treats invalid output as a failure and keeps the previous summary', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/s1.jsonl', editSession('s1'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    await summarizeSessions(db, fakeSummarizer().summarizer);
    writeJsonl(projects, 'p/s1.jsonl', [user('s1', '続きです')]);
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const result = await summarizeSessions(db, fakeSummarizer({ purpose: 'broken' }).summarizer);
    assert.equal(result.failed, 1);
    assert.equal(getSummary(db, 's1')!.purpose, SUMMARY.purpose);
  });

  it('takes the newest sessions first up to the limit and reports the rest', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/old.jsonl', editSession('old', '2026-01-01T00:00:00.000Z'));
    writeJsonl(projects, 'p/new.jsonl', editSession('new', '2026-03-01T00:00:00.000Z'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    const result = await summarizeSessions(db, summarizer, { limit: 1 });
    assert.deepEqual(calls.map((c) => c.sessionId), ['new']);
    assert.equal(result.remaining, 1);
  });

  it('can target one session and force a rebuild', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/a.jsonl', editSession('a'));
    writeJsonl(projects, 'p/b.jsonl', editSession('b'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    await summarizeSessions(db, summarizer, { sessionId: 'b' });
    await summarizeSessions(db, summarizer, { sessionId: 'b', force: true });
    assert.deepEqual(calls.map((c) => c.sessionId), ['b', 'b']);
  });

  it('calls nothing on a dry run', async () => {
    const { projects, db } = setup();
    writeJsonl(projects, 'p/a.jsonl', editSession('a'));
    await importLogs(db, [{ source: claudeSource, root: projects }]);
    const { summarizer, calls } = fakeSummarizer();
    const result = await summarizeSessions(db, summarizer, { dryRun: true });
    assert.equal(calls.length, 0);
    assert.equal(result.remaining, 1);
  });
});

describe('searching summaries and decisions', () => {
  async function seeded() {
    const context = setup();
    writeJsonl(context.projects, 'p/s1.jsonl', editSession('s1'));
    writeJsonl(context.projects, 'p/s2.jsonl', editSession('s2').map((line) => ({
      ...line,
      cwd: '/home/test/ghq/github.com/acme/other',
    })));
    await importLogs(context.db, [{ source: claudeSource, root: context.projects }]);
    await summarizeSessions(context.db, fakeSummarizer().summarizer, { sessionId: 's1' });
    await summarizeSessions(
      context.db,
      fakeSummarizer({ ...SUMMARY, purpose: '別の目的', decisions: [{ what: 'Redis を採用', why: '速い', rejected: [] }] }).summarizer,
      { sessionId: 's2' },
    );
    return context;
  }

  it('finds decisions by what, why and rejected options', async () => {
    const { db } = await seeded();
    for (const query of ['refreshToken', '責務', 'グローバル']) {
      assert.deepEqual(searchDecisions(db, query).map((h) => h.session_id), ['s1']);
    }
  });

  it('matches short terms and returns rejected options as an array', async () => {
    const { db } = await seeded();
    const [hit] = searchDecisions(db, '責務');
    assert.deepEqual(hit!.rejected, ['グローバル変数で共有']);
    assert.equal(searchDecisions(db, '速い')[0]!.what, 'Redis を採用');
  });

  it('lists all decisions for an empty query, filtered by repo', async () => {
    const { db } = await seeded();
    assert.equal(searchDecisions(db, '').length, 2);
    assert.deepEqual(searchDecisions(db, '', { repo: 'other' }).map((h) => h.what), ['Redis を採用']);
  });

  it('finds summaries by any section, with a snippet', async () => {
    const { db } = await seeded();
    assert.deepEqual(searchSummaries(db, '別の目的').map((h) => h.session_id), ['s2']);
    assert.equal(searchSummaries(db, '401').length, 2);
    assert.ok(searchSummaries(db, '監視')[0]!.snippet.includes('監視'));
  });

  it('treats LIKE wildcards literally', async () => {
    const { db } = await seeded();
    assert.deepEqual(searchDecisions(db, '%'), []);
  });
});
