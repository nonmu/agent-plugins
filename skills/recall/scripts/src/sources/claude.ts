import { join } from 'node:path';
import {
  cleanText,
  summarizeToolInput,
  SUMMARIZER_CWD_NAME,
  type ExtractedRecord,
  type MessageRecord,
  type Source,
} from '../record.ts';

const HARNESS_TAGS = [
  'system-reminder',
  'task-notification',
  'local-command-caveat',
  'local-command-stdout',
  'local-command-stderr',
  'bash-stdout',
  'bash-stderr',
  'ci-monitor-event',
  'preview-annotation-context',
  'scheduled-task',
  'side-sessions-event',
  'cross-session-message',
];
const HARNESS_BLOCK = new RegExp(`<(${HARNESS_TAGS.join('|')})[ >][\\s\\S]*?</\\1>`, 'g');

function userText(content: unknown): string {
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text as string)
            .join('\n')
        : '';
  return cleanText(raw.replace(HARNESS_BLOCK, ''));
}

function assistantParts(content: unknown): { text: string; toolName: string | null } {
  if (!Array.isArray(content)) return { text: '', toolName: null };
  const parts: string[] = [];
  let toolName: string | null = null;
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const text = cleanText(block.text);
      if (text) parts.push(text);
    } else if (block?.type === 'tool_use' || block?.type === 'server_tool_use') {
      const name = String(block.name ?? 'unknown');
      toolName ??= name;
      parts.push(cleanText(`[${name}] ${summarizeToolInput(name, block.input)}`));
    }
  }
  return { text: parts.join('\n'), toolName };
}

export function extractRecord(record: Record<string, unknown>): ExtractedRecord | null {
  const sessionId = record['sessionId'];
  if (typeof sessionId !== 'string') return null;

  switch (record['type']) {
    case 'custom-title':
      return typeof record['customTitle'] === 'string'
        ? { kind: 'custom-title', sessionId, title: record['customTitle'] }
        : null;
    case 'ai-title':
      return typeof record['aiTitle'] === 'string'
        ? { kind: 'ai-title', sessionId, title: record['aiTitle'] }
        : null;
    case 'pr-link':
      return typeof record['prUrl'] === 'string'
        ? {
            kind: 'pr-link',
            sessionId,
            url: record['prUrl'],
            number: typeof record['prNumber'] === 'number' ? record['prNumber'] : null,
            repo: typeof record['prRepository'] === 'string' ? record['prRepository'] : null,
          }
        : null;
    case 'user':
    case 'assistant':
      return extractMessage(record, sessionId);
    default:
      return null;
  }
}

function extractMessage(record: Record<string, unknown>, sessionId: string): MessageRecord | null {
  const { uuid, timestamp, type } = record;
  if (typeof uuid !== 'string' || typeof timestamp !== 'string') return null;
  if (record['isMeta'] || record['isCompactSummary'] || record['isApiErrorMessage']) return null;
  if (typeof record['cwd'] === 'string' && record['cwd'].endsWith(`/${SUMMARIZER_CWD_NAME}`)) return null;

  const content = (record['message'] as { content?: unknown } | undefined)?.content;
  const { text, toolName } =
    type === 'user' ? { text: userText(content), toolName: null } : assistantParts(content);
  if (!text) return null;

  const agentId = typeof record['agentId'] === 'string' ? record['agentId'] : null;
  return {
    kind: 'message',
    sessionId,
    uuid,
    timestamp,
    role: type as 'user' | 'assistant',
    toolName,
    agentId: agentId ?? (record['isSidechain'] ? 'unknown' : null),
    cwd: typeof record['cwd'] === 'string' ? record['cwd'] : null,
    gitBranch: typeof record['gitBranch'] === 'string' ? record['gitBranch'] : null,
    text,
  };
}

export const claudeSource: Source = {
  agent: 'claude',
  defaultRoots: (env, home) => [join(env['CLAUDE_CONFIG_DIR'] ?? join(home, '.claude'), 'projects')],
  isLogFile: (name) => name.endsWith('.jsonl'),
  createParser: () => extractRecord,
};
