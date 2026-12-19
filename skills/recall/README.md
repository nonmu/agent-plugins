# recall

Use Git and Node.js 24+. Run the CLI from the checkout whose history you need.

```sh
recall --help
recall import --agent claude
recall search "retry" --repo owner/project --since 7d
```

Link [recall](scripts/recall.ts) into your PATH or use its absolute path.

## Privacy

- `import` reads Claude Code projects and Codex sessions, including archived sessions. Use `--agent` to restrict the source. The local SQLite database defaults to `$XDG_DATA_HOME/recall/recall.db` or `~/.local/share/recall/recall.db`. Override with `RECALL_DB`. Deleting source logs leaves imported copies in the database.
- Workspace filters prevent accidental CLI access. The database and source logs remain readable to processes with file access.
- `summarize` sends conversation excerpts, repository metadata and linked issues or PRs to Claude Code by default. Set `RECALL_SUMMARIZER=codex` to use Codex. Only summarize content you can share. Use `--session <full-id>` for one session. Omitting it processes up to ten eligible sessions in the current workspace. Preview counts with `--dry-run`.

## Workspaces

Reads and manual summaries default to the current Git checkout and its worktrees. Sessions with missing checkouts, unknown locations or messages spanning workspaces stay hidden. `--repo` only narrows results.

Optionally group GitHub repositories, owners (`owner/*`) or absolute checkout paths in `~/.config/recall/workspaces.json`:

```json
{
  "workspaces": {
    "app": ["example/web", "example/api"],
    "docs": ["example/docs"]
  },
  "grants": []
}
```

To let `app` search existing summaries and decisions in `docs`, add this entry to `grants` and explicitly pass `--workspace docs`:

```json
{"from":"app","to":"docs","access":"summaries","expiresAt":"2030-01-01T00:00:00Z"}
```

Use `full` to include messages, lists and session details. Use `never` for permanent access. Remove the entry to revoke access. Grants are one-way and read-only.

## Claude Code session end

Both settings default to off. Set either or both before starting Claude Code.

| Setting | Action |
| --- | --- |
| `RECALL_AUTO_IMPORT=1` | Import local history from both agents across projects. |
| `RECALL_AUTO_SUMMARIZE=1` | Summarize eligible sessions in allowed repositories only. |

Automatic summaries require Git. List one GitHub `owner/repo` per line in `~/.config/recall/auto-summarize-repos`. Names match the Git `origin` URL. An absent or empty file allows none. A single `*` on its own allows every Git repository, including private and future ones.

Automatic summaries require the ending session and all indexed messages to belong to the same Git repository. Manual `summarize` follows workspace boundaries independently of this list.

When both are enabled, import must succeed first. Logs go to `recall-hook.log` in the Claude Code configuration directory unless `RECALL_HOOK_LOG` is set.

Design inspired by [claude-recall](https://github.com/babarot/claude-recall).
