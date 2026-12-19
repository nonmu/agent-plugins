import { join } from 'node:path';
import {
  cleanText,
  summarizeToolInput,
  SUMMARIZER_CWD_NAME,
  truncate,
  type ExtractedRecord,
  type RecordParser,
  type Source,
} from '../record.ts';

type Fields = Record<string, unknown>;

const FIELD_MAX_CHARS = 2000;
const SHELL_TOOLS = new Set(['exec', 'exec_command', 'shell', 'shell_command', 'local_shell']);
const PATCH_MARKER = '*** Begin Patch';
const PATCH_FILE = /\*\*\* (?:Add|Update|Delete) File: ([^\n\\"]+)/g;
const SHELL_COMMAND_IN_CODE = /\bcmd:\s*("(?:[^"\\]|\\.)*")/g;

const LEADING_TAG_BLOCK = /^<([a-z][a-z_-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/;
const ATTACHMENT_PLACEHOLDER = /^<[a-z][^>\n]*>$/;
const INJECTED_AGENTS_MD = /^# AGENTS\.md instructions\b/;

function asFields(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

type FileContext = {
  threadId: string;
  sessionId: string;
  agentId: string | null;
  historyStart: number;
  cwd: string | null;
  gitBranch: string | null;
};

function readMeta(meta: Fields): FileContext | null {
  const threadId = asString(meta['id']);
  if (threadId === null) return null;
  const sessionId = asString(meta['session_id']) ?? threadId;
  return {
    threadId,
    sessionId,
    agentId: threadId === sessionId ? null : (asString(meta['agent_path']) ?? threadId),
    historyStart: typeof meta['subagent_history_start_ordinal'] === 'number' ? meta['subagent_history_start_ordinal'] : 0,
    cwd: asString(meta['cwd']),
    gitBranch: asString(asFields(meta['git'])?.['branch']),
  };
}

function textBlocks(content: unknown, blockType: string): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const fields = asFields(block);
    return fields?.['type'] === blockType && typeof fields['text'] === 'string' ? [fields['text']] : [];
  });
}

function withoutInjectedTags(text: string): string {
  let rest = text;
  for (let next = rest.replace(LEADING_TAG_BLOCK, ''); next !== rest; next = rest.replace(LEADING_TAG_BLOCK, '')) {
    rest = next;
  }
  return ATTACHMENT_PLACEHOLDER.test(rest) ? '' : rest;
}

function userText(content: unknown): string {
  return textBlocks(content, 'input_text')
    .map((block) => withoutInjectedTags(cleanText(block)))
    .filter((text) => text && !INJECTED_AGENTS_MD.test(text))
    .join('\n');
}

function shellCommands(name: string, input: string, args: Fields | null): string {
  const command = args?.['cmd'] ?? args?.['command'];
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.filter((part) => typeof part === 'string').join(' ');
  const found = name === 'exec' ? [...input.matchAll(SHELL_COMMAND_IN_CODE)].map((match) => JSON.parse(match[1]!) as string) : [];
  return found.length > 0 ? found.join('\n') : input;
}

function describeToolCall(name: string, input: string): { toolName: string; text: string } {
  if (name === 'apply_patch' || input.includes(PATCH_MARKER)) {
    const paths = [...input.matchAll(PATCH_FILE)].map((match) => match[1]!);
    return { toolName: 'Edit', text: paths.join(' ') };
  }
  const args = parseArguments(input);
  if (SHELL_TOOLS.has(name)) {
    return { toolName: 'Bash', text: truncate(shellCommands(name, input, args), FIELD_MAX_CHARS) };
  }
  if (name === 'spawn_agent') {
    return { toolName: 'Agent', text: truncate(asString(args?.['message']) ?? input, FIELD_MAX_CHARS) };
  }
  return { toolName: name, text: args ? summarizeToolInput(name, args) : truncate(input, FIELD_MAX_CHARS) };
}

function parseArguments(input: string): Fields | null {
  try {
    return asFields(JSON.parse(input));
  } catch {
    return null;
  }
}

function parseItem(item: Fields, context: FileContext, record: Fields): ExtractedRecord | null {
  const uuid = asString(item['id']) ?? (typeof record['ordinal'] === 'number' ? `${context.threadId}:${record['ordinal']}` : null);
  const timestamp = asString(record['timestamp']);
  if (uuid === null || timestamp === null) return null;

  const base = {
    kind: 'message' as const,
    sessionId: context.sessionId,
    uuid,
    timestamp,
    agentId: context.agentId,
    cwd: context.cwd,
    gitBranch: context.gitBranch,
  };

  switch (item['type']) {
    case 'message': {
      if (item['role'] !== 'user' && item['role'] !== 'assistant') return null;
      const text =
        item['role'] === 'user'
          ? userText(item['content'])
          : cleanText(textBlocks(item['content'], 'output_text').join('\n'));
      return text ? { ...base, role: item['role'], toolName: null, text } : null;
    }
    case 'function_call':
    case 'custom_tool_call': {
      const name = asString(item['name']) ?? 'unknown';
      const input = asString(item['arguments']) ?? asString(item['input']) ?? '';
      const { toolName, text } = describeToolCall(name, input);
      return { ...base, role: 'assistant', toolName, text: cleanText(`[${toolName}] ${text}`) };
    }
    default:
      return null;
  }
}

export function createCodexParser(): RecordParser {
  let context: FileContext | null = null;

  return (record) => {
    const payload = asFields(record['payload']);
    if (payload === null) return null;
    if (context === null) {
      if (record['type'] === 'session_meta') context = readMeta(payload);
      return null;
    }
    if (typeof record['ordinal'] === 'number' && record['ordinal'] < context.historyStart) return null;

    if (record['type'] === 'turn_context') {
      context.cwd = asString(payload['cwd']) ?? context.cwd;
      return null;
    }
    if (record['type'] !== 'response_item') return null;
    if (context.cwd?.endsWith(`/${SUMMARIZER_CWD_NAME}`)) return null;
    return parseItem(payload, context, record);
  };
}

export const codexSource: Source = {
  agent: 'codex',
  defaultRoots: (env, home) => {
    const codexHome = env['CODEX_HOME'] ?? join(home, '.codex');
    return [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')];
  },
  isLogFile: (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
  createParser: createCodexParser,
};
