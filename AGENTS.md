# Development

- Keep instructions in English and answer in the user's language. Use skill-relative paths and state tool requirements. Keep private names, URLs and data out of examples.
- For third-party skills, verify the source and license. Record the revision, license and update steps in `UPSTREAM.md`. Preserve upstream files.
- Use erasable TypeScript and Node.js 24+ built-ins. Run scripts directly with `node`. Keep code comment-free and use `node:test` in `*.test.ts`.
- Run `claude plugin validate .` and `agy plugin validate .`. For code changes run `pnpm test` and `pnpm typecheck`. Check the Codex skill list when adding or removing skills.
- Omit `version` in plugin and marketplace manifests. Apply the [branch rules](.github/rulesets/default-branch.json) through GitHub settings after the first push.
