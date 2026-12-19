#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE = `Usage: pr-context.ts <PR> -R <owner/repo> [--issue <number|owner/repo#number>]... [-o <new-file>]`;

export type IssueRef = { repo: string; number: number };

type User = { login: string } | null;

type RestComment = {
  id: number;
  user: User;
  created_at: string;
  body: string | null;
};

export type RestReviewComment = RestComment & {
  in_reply_to_id?: number;
  path: string;
  line: number | null;
  original_line: number | null;
  side: string | null;
  diff_hunk: string;
};

export type RestReview = {
  user: User;
  state: string;
  submitted_at: string | null;
  body: string | null;
};

export type ThreadResolution = { rootId: number; resolved: boolean; outdated: boolean };

export class Failure extends Error {}

export function parseIssueRef(value: string, defaultRepo: string): IssueRef {
  const m = value.match(/^(?:([\w.-]+\/[\w.-]+)#)?#?(\d+)$/);
  if (!m) throw new Failure(`Expected --issue 123 or owner/repo#123: ${value}`);
  return { repo: m[1] ?? defaultRepo, number: Number(m[2]) };
}

export function uniqueIssues(refs: IssueRef[]): IssueRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.repo}#${r.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const login = (u: User) => u?.login ?? "ghost";

export function shapeComment(c: RestComment) {
  return { author: login(c.user), createdAt: c.created_at, body: c.body ?? "" };
}

export function shapeReviews(reviews: RestReview[]) {
  return reviews
    .filter((r) => r.state !== "PENDING" && !(r.state === "COMMENTED" && !r.body))
    .map((r) => ({ author: login(r.user), state: r.state, submittedAt: r.submitted_at, body: r.body ?? "" }));
}

export type Thread = {
  path: string;
  line: number | null;
  originalLine: number | null;
  side: string | null;
  resolved: boolean | null;
  outdated: boolean | null;
  diffHunk: string;
  comments: Array<{ id: number; author: string; createdAt: string; body: string }>;
};

export function buildThreads(comments: RestReviewComment[], resolutions: ThreadResolution[]): Thread[] {
  const status = new Map(resolutions.map((r) => [r.rootId, r]));
  const threads = new Map<number, Thread>();
  for (const c of [...comments].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const parent = c.in_reply_to_id === undefined ? undefined : threads.get(c.in_reply_to_id);
    let thread = parent;
    if (!thread) {
      thread = {
        path: c.path,
        line: c.line,
        originalLine: c.original_line,
        side: c.side,
        resolved: status.get(c.id)?.resolved ?? null,
        outdated: status.get(c.id)?.outdated ?? null,
        diffHunk: c.diff_hunk,
        comments: [],
      };
      threads.set(c.id, thread);
    }
    thread.comments.push({ id: c.id, ...shapeComment(c) });
  }
  return [...threads.values()];
}

function run(cmd: string, args: string[]): string {
  const p = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (p.error) throw new Failure(`Cannot run ${cmd}: ${p.error.message}`);
  if (p.status !== 0) throw new Failure(`${cmd} ${args.slice(0, 3).join(" ")}: ${(p.stderr || p.stdout).trim()}`);
  return p.stdout;
}

function ghPages<T>(path: string): T[] {
  const pages = JSON.parse(run("gh", ["api", "--paginate", "--slurp", path])) as T[][];
  return pages.flat();
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated comments(first: 1) { nodes { databaseId } } }
      }
    }
  }
}`;

type ThreadsPage = {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          nodes: Array<{ isResolved: boolean; isOutdated: boolean; comments: { nodes: Array<{ databaseId: number }> } }>;
        };
      };
    };
  };
};

function fetchResolutions(repo: string, number: number): ThreadResolution[] {
  const [owner, name] = repo.split("/");
  const out = run("gh", [
    "api", "graphql", "--paginate", "--slurp",
    "-f", `query=${THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`,
  ]);
  return (JSON.parse(out) as ThreadsPage[])
    .flatMap((p) => p.data.repository.pullRequest.reviewThreads.nodes)
    .filter((t) => t.comments.nodes.length)
    .map((t) => ({ rootId: t.comments.nodes[0].databaseId, resolved: t.isResolved, outdated: t.isOutdated }));
}

function fetchIssue(ref: IssueRef) {
  const issue = JSON.parse(run("gh", ["api", `repos/${ref.repo}/issues/${ref.number}`]));
  return {
    repo: ref.repo,
    number: ref.number,
    title: issue.title,
    state: issue.state,
    isPullRequest: Boolean(issue.pull_request),
    body: issue.body ?? "",
    comments: ghPages<RestComment>(`repos/${ref.repo}/issues/${ref.number}/comments`).map(shapeComment),
  };
}

export function fetchContext(repo: string, number: number, extraIssues: IssueRef[]) {
  const pr = JSON.parse(run("gh", [
    "pr", "view", String(number), "-R", repo, "--json",
    "number,title,url,author,state,isDraft,baseRefName,headRefName,baseRefOid,headRefOid,changedFiles,additions,deletions,reviewDecision,body,closingIssuesReferences",
  ]));
  const files = ghPages<{ filename: string; status: string; additions: number; deletions: number; previous_filename?: string }>(
    `repos/${repo}/pulls/${number}/files`,
  ).map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, previousPath: f.previous_filename }));

  if (files.length !== pr.changedFiles) throw new Failure("Incomplete file list. Check the pinned Git diff.");
  const closing: IssueRef[] = (pr.closingIssuesReferences ?? []).map(
    (i: { number: number; repository: { name: string; owner: { login: string } } }) => ({
      repo: `${i.repository.owner.login}/${i.repository.name}`,
      number: i.number,
    }),
  );

  const context = {
    pr: {
      repo,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author?.login ?? "ghost",
      state: pr.state,
      isDraft: pr.isDraft,
      baseOid: pr.baseRefOid,
      headOid: pr.headRefOid,
      base: pr.baseRefName,
      head: pr.headRefName,
      additions: pr.additions,
      deletions: pr.deletions,
      reviewDecision: pr.reviewDecision || null,
      body: pr.body ?? "",
      closingIssues: closing,
      files,
    },
    conversation: ghPages<RestComment>(`repos/${repo}/issues/${number}/comments`).map(shapeComment),
    reviews: shapeReviews(ghPages<RestReview>(`repos/${repo}/pulls/${number}/reviews`)),
    threads: buildThreads(ghPages<RestReviewComment>(`repos/${repo}/pulls/${number}/comments`), fetchResolutions(repo, number)),
    issues: uniqueIssues([...closing, ...extraIssues]).map(fetchIssue),
  };
  const latest = JSON.parse(run("gh", ["pr", "view", String(number), "-R", repo, "--json", "baseRefOid,headRefOid"]));
  if (!pr.headRefOid || !pr.baseRefOid || latest.headRefOid !== pr.headRefOid || latest.baseRefOid !== pr.baseRefOid) {
    throw new Failure("PR revisions changed during collection. Retry.");
  }
  return context;
}

function main(): number {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        repo: { type: "string", short: "R" },
        issue: { type: "string", multiple: true },
        output: { type: "string", short: "o" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const number = Number(positionals[0]);
    if (positionals.length !== 1 || !Number.isInteger(number) || !values.repo) throw new Failure(USAGE);
    const extra = (values.issue ?? []).map((v) => parseIssueRef(v, values.repo!));
    const json = JSON.stringify(fetchContext(values.repo, number, extra), null, 2) + "\n";
    if (values.output) {
      fs.writeFileSync(values.output, json, { mode: 0o600, flag: "wx" });
      console.error(`pr-context: wrote ${values.output}`);
    } else {
      process.stdout.write(json);
    }
    return 0;
  } catch (e) {
    console.error(`pr-context: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
}

const isMain = import.meta.main ?? (process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) process.exitCode = main();
