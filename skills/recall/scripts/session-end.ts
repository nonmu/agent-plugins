import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const MAX_LOG_BYTES = 1024 * 1024;
const autoImport = process.env['RECALL_AUTO_IMPORT'] === '1';
const autoSummarize = process.env['RECALL_AUTO_SUMMARIZE'] === '1';

function main(): void {
  if (process.env['RECALL_SUMMARIZING'] || (!autoImport && !autoSummarize)) return;

  if (process.argv[2] === '--worker') {
    const sessionId = process.argv[3];
    if (!sessionId?.trim()) return;
    const cli = join(import.meta.dirname, 'recall.ts');
    console.log('==', new Date().toISOString(), sessionId);
    if (autoImport && spawnSync(process.execPath, [cli, 'import'], { stdio: 'inherit' }).status !== 0) return;
    const cwd = process.argv[4];
    if (autoSummarize && cwd && isAbsolute(cwd)) {
      spawnSync(process.execPath, [cli, 'summarize', '--session', sessionId, '--auto-cwd', cwd], { cwd, stdio: 'inherit' });
    }
    return;
  }

  const { session_id: sessionId, cwd } = JSON.parse(readFileSync(0, 'utf8')) as { session_id?: unknown; cwd?: unknown };
  if (typeof sessionId !== 'string' || !sessionId.trim()) return;

  const configDir = process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
  const logPath = process.env['RECALL_HOOK_LOG'] ?? join(configDir, 'recall-hook.log');
  if (!process.env['RECALL_HOOK_LOG']) mkdirSync(configDir, { recursive: true, mode: 0o700 });
  rotate(logPath);
  const log = openSync(logPath, 'a', 0o600);
  try {
    const directory = typeof cwd === 'string' && !cwd.includes('\0') ? cwd : '';
    const job = spawn(process.execPath, [import.meta.filename, '--worker', sessionId, directory], {
      detached: true,
      stdio: ['ignore', log, log],
    });
    job.on('error', () => {});
    job.unref();
  } finally {
    closeSync(log);
  }
}

function rotate(logPath: string): void {
  try {
    if (statSync(logPath).size > MAX_LOG_BYTES) renameSync(logPath, logPath + '.1');
  } catch {}
}

try {
  main();
} catch {}
