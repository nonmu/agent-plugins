import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildThreads, parseIssueRef, shapeReviews, uniqueIssues, type RestReviewComment } from "./pr-context.ts";

const comment = (over: Partial<RestReviewComment> & { id: number; created_at: string }): RestReviewComment => ({
  user: { login: "alice" },
  body: "body",
  path: "a.ts",
  line: 10,
  original_line: 10,
  side: "RIGHT",
  diff_hunk: "@@ -1 +1 @@",
  ...over,
});

describe("parseIssueRef", () => {
  it("resolves a local issue number", () => {
    assert.deepEqual(parseIssueRef("12", "o/r"), { repo: "o/r", number: 12 });
    assert.deepEqual(parseIssueRef("#12", "o/r"), { repo: "o/r", number: 12 });
  });

  it("resolves an issue in another repository", () => {
    assert.deepEqual(parseIssueRef("x/y#3", "o/r"), { repo: "x/y", number: 3 });
  });

  it("rejects malformed references", () => {
    assert.throws(() => parseIssueRef("abc", "o/r"));
  });
});

describe("uniqueIssues", () => {
  it("fetches duplicate issue references once", () => {
    const refs = [{ repo: "o/r", number: 1 }, { repo: "o/r", number: 1 }, { repo: "x/y", number: 1 }];
    assert.deepEqual(uniqueIssues(refs), [{ repo: "o/r", number: 1 }, { repo: "x/y", number: 1 }]);
  });
});

describe("shapeReviews", () => {
  it("keeps approvals and change requests but skips pending reviews and empty comments", () => {
    const reviews = shapeReviews([
      { user: { login: "a" }, state: "COMMENTED", submitted_at: "t1", body: "" },
      { user: { login: "b" }, state: "COMMENTED", submitted_at: "t2", body: "全体の感想" },
      { user: { login: "c" }, state: "APPROVED", submitted_at: "t3", body: "" },
      { user: { login: "d" }, state: "CHANGES_REQUESTED", submitted_at: "t4", body: null },
      { user: { login: "e" }, state: "PENDING", submitted_at: null, body: "下書き" },
    ]);
    assert.deepEqual(reviews.map((r) => r.author), ["b", "c", "d"]);
  });

  it("labels deleted authors as ghost", () => {
    assert.equal(shapeReviews([{ user: null, state: "APPROVED", submitted_at: "t", body: "" }])[0].author, "ghost");
  });
});

describe("buildThreads", () => {
  it("groups replies in chronological order", () => {
    const threads = buildThreads(
      [
        comment({ id: 3, created_at: "2026-01-03", in_reply_to_id: 1, body: "返信2" }),
        comment({ id: 1, created_at: "2026-01-01", body: "先頭" }),
        comment({ id: 2, created_at: "2026-01-02", in_reply_to_id: 1, body: "返信1" }),
        comment({ id: 4, created_at: "2026-01-04", path: "b.ts", body: "別スレッド" }),
      ],
      [],
    );
    assert.equal(threads.length, 2);
    assert.deepEqual(threads[0].comments.map((c) => c.body), ["先頭", "返信1", "返信2"]);
    assert.equal(threads[1].path, "b.ts");
  });

  it("matches thread state by root ID", () => {
    const [thread] = buildThreads([comment({ id: 1, created_at: "t" })], [{ rootId: 1, resolved: true, outdated: false }]);
    assert.equal(thread.resolved, true);
    assert.equal(thread.outdated, false);
  });

  it("keeps unknown resolution state nullable", () => {
    const [thread] = buildThreads([comment({ id: 1, created_at: "t" })], []);
    assert.equal(thread.resolved, null);
  });

  it("uses an orphan reply as the root", () => {
    const threads = buildThreads([comment({ id: 5, created_at: "t", in_reply_to_id: 99 })], []);
    assert.equal(threads.length, 1);
    assert.equal(threads[0].comments[0].id, 5);
  });
});
