import { createReadStream } from 'node:fs';
import { pipeline, type Readable } from 'node:stream';
import { createZstdDecompress } from 'node:zlib';

export const MAX_LINE_BYTES = 64 * 1024 * 1024;

function openLog(path: string): Readable {
  const file = createReadStream(path, { highWaterMark: 1024 * 1024 });
  return path.endsWith('.zst') ? (pipeline(file, createZstdDecompress(), () => {}) as Readable) : file;
}

export async function* readLines(
  path: string,
  maxLineBytes = MAX_LINE_BYTES,
): AsyncGenerator<string | null> {
  let parts: Buffer[] = [];
  let pendingBytes = 0;
  let oversized = false;

  for await (const chunk of openLog(path) as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      pendingBytes += end - start;
      if (pendingBytes > maxLineBytes) {
        oversized = true;
        parts = [];
      } else if (end > start) {
        parts.push(chunk.subarray(start, end));
      }
      if (newline === -1) break;

      yield oversized ? null : Buffer.concat(parts).toString('utf8');
      parts = [];
      pendingBytes = 0;
      oversized = false;
      start = newline + 1;
    }
  }
  if (oversized) yield null;
  else if (parts.length > 0) yield Buffer.concat(parts).toString('utf8');
}
