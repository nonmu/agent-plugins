export type MessageRecord = {
  kind: 'message';
  sessionId: string;
  uuid: string;
  timestamp: string;
  role: 'user' | 'assistant';
  toolName: string | null;
  agentId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  text: string;
};

export type ExtractedRecord =
  | MessageRecord
  | { kind: 'custom-title' | 'ai-title'; sessionId: string; title: string }
  | { kind: 'pr-link'; sessionId: string; url: string; number: number | null; repo: string | null };

export type RecordParser = (record: Record<string, unknown>) => ExtractedRecord | null;

export type Source = {
  agent: string;
  defaultRoots: (env: NodeJS.ProcessEnv, home: string) => string[];
  isLogFile: (name: string) => boolean;
  createParser: () => RecordParser;
};

export const SUMMARIZER_CWD_NAME = 'recall-summarize';

const FIELD_MAX_CHARS = 2000;
const UNKNOWN_FIELD_MAX_CHARS = 200;
const UNKNOWN_TOOL_MAX_FIELDS = 5;

const TOOL_FIELDS: Record<string, readonly string[]> = {
  Bash: ['command'],
  Monitor: ['command', 'description'],
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  NotebookEdit: ['notebook_path'],
  Grep: ['pattern', 'path', 'glob'],
  Glob: ['pattern', 'path'],
  Agent: ['description', 'subagent_type', 'prompt'],
  Task: ['description', 'subagent_type', 'prompt'],
  WebFetch: ['url', 'prompt'],
  WebSearch: ['query'],
  Skill: ['skill', 'args'],
  ExitPlanMode: ['plan'],
  SendMessage: ['to', 'message'],
  TaskCreate: ['subject', 'description'],
};

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function summarizeToolInput(name: string, input: unknown): string {
  if (typeof input !== 'object' || input === null) return '';
  const fields = input as Record<string, unknown>;
  if (name === 'AskUserQuestion' && Array.isArray(fields['questions'])) {
    return fields['questions']
      .map((entry) => entry?.question)
      .filter((question): question is string => typeof question === 'string')
      .map((question) => truncate(question, FIELD_MAX_CHARS))
      .join(' ');
  }
  const known = TOOL_FIELDS[name];
  if (known) {
    return known
      .map((key) => fields[key])
      .filter((value): value is string => typeof value === 'string' && value !== '')
      .map((value) => truncate(value, FIELD_MAX_CHARS))
      .join(' ');
  }
  return Object.entries(fields)
    .filter(([key, value]) => typeof value === 'string' && value !== '' && !key.startsWith('__'))
    .slice(0, UNKNOWN_TOOL_MAX_FIELDS)
    .map(([key, value]) => `${key}=${truncate(value as string, UNKNOWN_FIELD_MAX_CHARS)}`)
    .join(' ');
}

export function cleanText(text: string): string {
  return text.replaceAll('\0', '').trim();
}

export type IssueRef = { repo: string; number: number };

const QUALIFIED_ISSUE_PATTERNS = [
  /github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d{1,7})/g,
  /(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d{1,7})\b/g,
];
const BARE_ISSUE_PATTERNS = [
  /(?<![\w/&#])#(\d{1,5})\b(?![\w-])/g,
  /\bgh (?:issue|pr) \w+ (\d{1,7})\b/g,
  /\bissues? #?(\d{1,7})\b/gi,
];

function isPlausibleBareIssue(digits: string): boolean {
  const isGrayColor = digits.length === 3 && digits[0] === digits[1] && digits[1] === digits[2];
  return !isGrayColor && digits.length >= 2;
}

export function extractIssueRefs(text: string): IssueRef[] {
  const refs = new Map<string, IssueRef>();
  const add = (repo: string, digits: string) => {
    if (digits.startsWith('0')) return;
    refs.set(`${repo}#${digits}`, { repo, number: Number(digits) });
  };
  for (const pattern of QUALIFIED_ISSUE_PATTERNS) {
    for (const match of text.matchAll(pattern)) add(match[1]!, match[2]!);
  }
  for (const pattern of BARE_ISSUE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (isPlausibleBareIssue(match[1]!)) add('', match[1]!);
    }
  }
  return [...refs.values()];
}
