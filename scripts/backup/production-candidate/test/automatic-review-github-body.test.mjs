import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  readReviewGithubJSON,
  reviewGithubBodyPolicy,
} from "../automatic-review-github-body.mjs";
import {
  reviewGithubBodyFailure,
  reviewGithubFailureReply,
  safeReviewGithubDiagnostic,
} from "../automatic-review-github-diagnostic.mjs";
import { createCoordinatorClient } from "../coordinator-client.mjs";
const scope = {
  reason: "native_dump_deadline",
  diagnosticRetry: { format: "native-dump-instrumented-retry-v2" },
};
const opts = () => ({
  scope,
  stage: "review_compare",
  ordinal: 5,
  publicRead: true,
});
const diagnostic = () =>
  reviewGithubBodyFailure({
    stage: "review_compare",
    ordinal: 5,
    publicRead: true,
    http: 200,
    kind: "body_limit",
    bodyLimitBytes: 2097152,
    aggregateLimitBytes: 4194304,
    aggregateBytesBefore: 42000,
    bodyBytesLowerBound: 2097153,
    bodyComplete: false,
  });
globalThis.fetch = () => {
  throw Error("real_network_forbidden");
};
test("only v2 compare stages have a larger fixed allowance", () => {
  for (const stage of ["failed_run", "failed_run_jobs", "automation_ref"]) {
    assert.equal(reviewGithubBodyPolicy(scope, stage).bodyLimitBytes, 131072);
  }
  assert.deepEqual(reviewGithubBodyPolicy(scope, "review_compare"), {
    bodyLimitBytes: 2097152,
    aggregateLimitBytes: 4194304,
  });
  for (
    const s of [
      {},
      { reason: "other", diagnosticRetry: scope.diagnosticRetry },
      {
        ...scope,
        diagnosticRetry: { format: "native-dump-instrumented-retry-v1" },
      },
    ]
  ) {
    assert.deepEqual(reviewGithubBodyPolicy(s, "review_compare"), {
      bodyLimitBytes: 131072,
      aggregateLimitBytes: 262144,
    });
  }
});
test("real bytes determine limit, never Content-Length", async () => {
  const r = await readReviewGithubJSON(
    new Response("{}", { headers: { "content-length": "999999999" } }),
    opts(),
  );
  assert.equal(r.receivedBytes, 2);
  await assert.rejects(
    readReviewGithubJSON(
      new Response("x".repeat(2097153), { headers: { "content-length": "1" } }),
      opts(),
    ),
    (e) => e.githubReadDiagnostic.kind === "body_limit",
  );
});
for (
  const [kind, response] of [
    ["json_invalid", () => new Response("private-token-body-sentinel")],
    ["body_missing", () => new Response(null)],
    ["body_transport_failed", () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Error("private-stream-error"));
          },
        }),
      )],
    [
      "body_deadline",
      () => new Response(new ReadableStream({ start() {}, cancel() {} })),
    ],
  ]
) {
  test("fixed sanitized category for " + kind, async () => {
    await assert.rejects(
      readReviewGithubJSON(response(), { ...opts(), timeoutMs: 5 }),
      (e) => {
        const d = e.githubReadDiagnostic;
        assert.equal(d.kind, kind);
        assert.equal(d.http, 200);
        assert.equal(d.stage, "review_compare");
        assert(reviewGithubFailureReply(e));
        assert(!JSON.stringify(e).includes("private-"));
        return true;
      },
    );
  });
}
test("15 second ceiling and aggregate input cannot be widened by caller", async () => {
  for (
    const patch of [{ timeoutMs: 15001 }, { receivedBytes: -1 }, {
      receivedBytes: 4194305,
    }]
  ) {
    await assert.rejects(
      readReviewGithubJSON(Response.json({}), { ...opts(), ...patch }),
      (e) => e.safeCode === "automatic_review_body_budget_invalid",
    );
  }
});
test("projection removes unused prose while retaining all evidence and rename marker", async () => {
  const response = {
    status: "ahead",
    behind_by: 0,
    ahead_by: 1,
    total_commits: 1,
    base_commit: { sha: "a", commit: { tree: { sha: "t" } } },
    merge_base_commit: { sha: "a", commit: { tree: { sha: "t" } } },
    commits: [{
      sha: "b",
      parents: [{ sha: "a" }],
      commit: { tree: { sha: "u" }, message: "private-prose" },
    }],
    files: [{
      filename: "a.mjs",
      status: "modified",
      sha: "s",
      previous_filename: "old.mjs",
      patch: "private-patch",
    }],
    unused: "private-top",
  };
  const { value } = await readReviewGithubJSON(Response.json(response), opts());
  assert.equal(value.commits[0].parents.length, 1);
  assert.equal(value.commits[0].commit.tree.sha, "u");
  assert.equal(value.files[0].previous_filename, "old.mjs");
  assert(!JSON.stringify(value).includes("private-"));
});
test("body diagnostic survives RPC client while retaining outer 409 and provider 200 separately", async () => {
  const e = diagnostic();
  e.message = "private-exception";
  e.body = "private-body";
  e.headers = { Authorization: "private-token" };
  const c = createCoordinatorClient({
    url: "https://synthetic.invalid",
    key: Buffer.alloc(32, 1),
    fetcher: () =>
      Response.json({ ...reviewGithubFailureReply(e), raw: "private-body" }, {
        status: 409,
      }),
  });
  try {
    await assert.rejects(
      c.call("/consumer/recovery/automatic/reconcile-failure", {
        reviewId: "synthetic",
        action: "reconcile",
      }),
      (err) => {
        assert.equal(err.remoteStatus, 409);
        assert.equal(err.remoteCode, "automatic_review_github_body_limit");
        assert.equal(err.remoteGithubReadDiagnostic.http, 200);
        assert.equal(err.remoteGithubReadDiagnostic.stage, "review_compare");
        assert(!JSON.stringify(err).includes("private-"));
        return true;
      },
    );
  } finally {
    c.close();
  }
});
for (
  const patch of [
    { bodyLimitBytes: 99999999 },
    { bodyLimitBytes: 131072 },
    { aggregateLimitBytes: 99999999 },
    { bodyBytesLowerBound: 0 },
    { bodyBytesLowerBound: 2097154 },
    { aggregateBytesBefore: -1 },
    { bodyComplete: true },
    { http: 403 },
    { ordinal: 4 },
    { credentialMode: "dedicated_token" },
    { url: "private-url" },
    { body: "private-body" },
    { kind: "unknown" },
  ]
) {
  test("discard malformed body diagnostic " + JSON.stringify(patch), () => {
    assert.equal(
      safeReviewGithubDiagnostic({
        ...diagnostic().githubReadDiagnostic,
        ...patch,
      }),
      undefined,
    );
  });
}
