import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

it("pins the PR revisions, rejects changes and never overwrites existing context", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pr-context-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "context.json");
  writeFileSync(join(cwd, "gh"), `#!/bin/sh
case "$*" in
  *changedFiles*) echo '{"baseRefOid":"base","headRefOid":"fork","changedFiles":0}' ;;
  *baseRefOid*) printf '{"baseRefOid":"base","headRefOid":"%s"}' "$REV" ;;
  *) echo '[]' ;;
esac
`, { mode: 0o700 });
  const run = (rev: string) => spawnSync(process.execPath, [
    join(import.meta.dirname, "pr-context.ts"), "7", "-R", "acme/project", "-o", output,
  ], { cwd, env: { REV: rev, PATH: cwd, HOME: cwd }, encoding: "utf8" });
  assert.match(run("changed").stderr, /revisions changed/);
  const ok = run("fork");
  assert.equal(ok.status, 0, ok.stderr);
  const { pr } = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(pr.headOid, "fork");
  assert.equal(pr.baseOid, "base");
  assert.equal(statSync(output).mode & 0o077, 0);
  assert.notEqual(run("fork").status, 0);
});
