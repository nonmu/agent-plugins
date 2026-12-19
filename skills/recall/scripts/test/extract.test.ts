import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractIssueRefs } from '../src/record.ts';

const numbers = (text: string) => extractIssueRefs(text).map((r) => `${r.repo}#${r.number}`).sort();

describe('extractIssueRefs', () => {
  it('reads GitHub URLs and owner/repo#N with their repository', () => {
    assert.deepEqual(numbers('see https://github.com/acme/widget/issues/12 and acme/other#34'), [
      'acme/other#34',
      'acme/widget#12',
    ]);
  });

  it('reads bare #N, gh commands and "issue N" without a repository', () => {
    assert.deepEqual(numbers('#101 を直す。gh issue view 202、issue 303'), ['#101', '#202', '#303']);
  });

  it('ignores CSS colors, anchors and word-joined hashes', () => {
    assert.deepEqual(numbers('color: #333; #000000 #fff a#12 page.html#34 &#39; #012'), []);
  });

  it('treats a bare single digit as list numbering, but accepts it with a repository', () => {
    assert.deepEqual(numbers('指摘 #1 と #2'), []);
    assert.deepEqual(numbers('acme/widget#3'), ['acme/widget#3']);
  });
});
