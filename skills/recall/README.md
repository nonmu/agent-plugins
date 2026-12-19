# recall

Run from the repository root with Node.js 24+. No plugin or build is required.

```sh
node skills/recall/scripts/recall.ts --help
node skills/recall/scripts/recall.ts import --agent claude
node skills/recall/scripts/recall.ts search "retry" --repo owner/project --since 7d
```

To use `recall` directly, link the [executable](scripts/recall.ts) into your PATH. See `--help` for all commands.

## Privacy

- `import` reads Claude Code projects and Codex sessions, including archived sessions. Use `--agent` to restrict the source. The local SQLite database defaults to `$XDG_DATA_HOME/recall/recall.db` or `~/.local/share/recall/recall.db`. Override with `RECALL_DB`. Deleting source logs leaves imported copies in the database.
- All repositories share one database. `--repo` filters search results. Anyone with database access can read sessions across repositories.
- `summarize` sends conversation excerpts, repository metadata and linked issues or PRs to Claude Code by default. Set `RECALL_SUMMARIZER=codex` to use Codex. Only summarize content you can share. Use `--session <full-id>` for one session. Omitting it processes up to ten eligible sessions across projects. Preview counts with `--dry-run`.

## Claude Code session end

Both settings default to off. Set either or both before starting Claude Code.

| Setting | Action |
| --- | --- |
| `RECALL_AUTO_IMPORT=1` | Import local history from both agents across projects. |
| `RECALL_AUTO_SUMMARIZE=1` | Summarize eligible sessions in allowed repositories only. |

Automatic summaries require Git. List one GitHub `owner/repo` per line in `~/.config/recall/auto-summarize-repos`. Names match the Git `origin` URL. An absent or empty file allows none. A single `*` on its own allows every Git repository, including private and future ones.

Automatic summaries require the ending session and all indexed messages to belong to the same Git repository. Manual `summarize` ignores this list.

When both are enabled, import must succeed first. Logs go to `recall-hook.log` in the Claude Code configuration directory unless `RECALL_HOOK_LOG` is set.

Design inspired by [claude-recall](https://github.com/babarot/claude-recall).
