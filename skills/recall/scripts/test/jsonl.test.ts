import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readLines } from '../src/jsonl.ts';
import { tempDir } from './helpers.ts';

async function collect(content: string | Buffer, max?: number) {
  const path = join(tempDir(), 'f.jsonl');
  writeFileSync(path, content);
  const lines: Array<string | null> = [];
  for await (const line of readLines(path, max)) lines.push(line);
  return lines;
}

describe('readLines', () => {
  it('yields lines with or without a trailing newline', async () => {
    assert.deepEqual(await collect('a\nb\n'), ['a', 'b']);
    assert.deepEqual(await collect('a\nb'), ['a', 'b']);
  });

  it('yields an oversized line as null and resumes on the next line', async () => {
    assert.deepEqual(await collect(`ok\n${'x'.repeat(100)}\nnext\n`, 10), ['ok', null, 'next']);
    assert.deepEqual(await collect(`${'x'.repeat(100)}`, 10), [null]);
  });

  it('splits only on newline, not on U+2028 or a carriage return inside a line', async () => {
    assert.deepEqual(await collect('a\u2028b\rc\nd\n'), ['a\u2028b\rc', 'd']);
  });

  it('does not split a multi-byte character across read chunks', async () => {
    const line = 'あ'.repeat(1024 * 1024);
    assert.deepEqual(await collect(`${line}\nend\n`), [line, 'end']);
  });
});
