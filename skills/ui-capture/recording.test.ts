import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { timelineKey, validateScript } from "./narrate.ts";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "capture-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "script.json");
  const log = join(cwd, "calls");
  const output = join(cwd, "demo.mp4");
  const raw = join(cwd, "demo.narrate", "raw.mp4");
  const script = { url: "about:blank", viewport: [800, 600], show: { pointer: false }, scenes: [{ do: [["click", "#submit"]] }] };
  writeFileSync(file, JSON.stringify(script));
  writeFileSync(join(cwd, "agent-browser"), '#!/bin/sh\necho "$@" >> calls\nexit "$STATUS"\n', { mode: 0o700 });
  const run = (status: number, ...flags: string[]) => spawnSync(process.execPath,
    [join(import.meta.dirname, "narrate.ts"), file, "-o", output, ...flags],
    { cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: cwd, STATUS: String(status) }, encoding: "utf8" });
  return { cwd, script, raw, log, run };
}

it("validates offline and only rehearses actions with explicit consent", (t) => {
  const { run, log } = fixture(t);
  const check = run(0, "--dry-run");
  assert.equal(check.status, 0, check.stderr);
  assert.equal(existsSync(log), false);
  assert.equal(run(0, "--rehearse", "--dry-run").status, 2);
  assert.equal(existsSync(log), false);
  const replay = run(0, "--rehearse");
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(readFileSync(log, "utf8").match(/click #submit/g)?.length, 1);
});

it("preserves an earlier recording even when the browser cannot start", (t) => {
  const { cwd, run, raw, log } = fixture(t);
  mkdirSync(join(cwd, "demo.narrate"));
  writeFileSync(raw, "old video");
  assert.equal(run(1).status, 1);
  assert.equal(existsSync(log), false);
  assert.equal(readFileSync(raw, "utf8"), "old video");
});

it("keeps typed text out of metadata and failure reports", (t) => {
  const { script, cwd, run } = fixture(t);
  script.scenes[0].do = [["keyboard", "type", "fixture-only-value"]];
  const key = timelineKey(validateScript(script));
  assert.ok(!JSON.stringify(key).includes("fixture-only-value"));
  writeFileSync(join(cwd, "script.json"), JSON.stringify(script));
  writeFileSync(join(cwd, "agent-browser"), '#!/bin/sh\ncase "$*" in *keyboard*) echo "$@" >&2; exit 1;; esac\n', {mode: 0o700});
  const result = run(0, "--rehearse");
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /fixture-only-value/);
  script.scenes[0].do = [["keyboard", "type", "changed"]];
  assert.notDeepEqual(key, timelineKey(validateScript(script)));
});

it("rejects arbitrary browser commands in a recording script", (t) => {
  const { script } = fixture(t);
  script.scenes[0].do = [["eval", "1"]];
  assert.throws(() => validateScript(script), /Unsupported operation/);
});
