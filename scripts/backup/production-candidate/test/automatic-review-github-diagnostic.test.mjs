import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  GITHUB_REVIEW_BLOCKED,
  reviewGithubFailure,
  reviewGithubFailureReply,
  safeReviewGithubDiagnostic,
} from "../automatic-review-github-diagnostic.mjs";
import { createCoordinatorClient } from "../coordinator-client.mjs";
const good = () => ({
  version: 1,
  method: "GET",
  stage: "review_compare",
  ordinal: 5,
  credentialMode: "public_unauthenticated",
  http: 403,
  kind: "http_refused",
});
const path = "/consumer/recovery/automatic/reconcile-failure";
globalThis.fetch = () => {
  throw Error("real_network_forbidden_in_local_diagnostic_tests");
};
test("RPC result survives JSON serialization and never includes Error prose or extra fields", () => {
  const e = reviewGithubFailure("review_compare", 5, true, 403, "http_refused");
  e.message = "private-exception-prose";
  e.stack = "private-stack";
  e.headers = { authorization: "private-header" };
  const r = JSON.parse(JSON.stringify(reviewGithubFailureReply(e)));
  assert.deepEqual(r, {
    status: GITHUB_REVIEW_BLOCKED,
    code: "automatic_review_github_read_refused",
    githubReadDiagnostic: good(),
  });
  assert(!JSON.stringify(r).includes("private-"));
});
for (
  const patch of [
    { stage: "https://private.invalid" },
    { stage: "__proto__" },
    { ordinal: 4 },
    { http: "403" },
    { http: 0 },
    { http: 600 },
    { http: 200 },
    { credentialMode: "dedicated_token" },
    { method: "POST" },
    { kind: "forbidden token contents" },
    { body: "private-body" },
    { url: "https://private.invalid" },
    { headers: { authorization: "private" } },
    { version: 2 },
  ]
) {
  test(
    "invalid or overbroad diagnostic is discarded " + JSON.stringify(patch),
    () => {
      assert.equal(
        safeReviewGithubDiagnostic({ ...good(), ...patch }),
        undefined,
      );
    },
  );
}
test("network failure has no invented upstream HTTP and inconsistent code is discarded", () => {
  const d = reviewGithubFailure(
    "failed_run",
    1,
    false,
    null,
    "transport_failed",
  );
  assert.equal(d.githubReadDiagnostic.http, null);
  assert(reviewGithubFailureReply(d));
  assert.equal(
    reviewGithubFailureReply({
      ...d,
      safeCode: "automatic_review_github_read_refused",
    }),
    undefined,
  );
  assert.equal(
    reviewGithubFailureReply({
      safeCode: "unrelated_error",
      githubReadDiagnostic: good(),
    }),
    undefined,
  );
});
test("client keeps outer 409 separate from provider 403 and never forwards raw body", async () => {
  const c = createCoordinatorClient({
    url: "https://synthetic.invalid",
    key: Buffer.alloc(32, 1),
    fetcher: () =>
      Response.json({
        status: GITHUB_REVIEW_BLOCKED,
        code: "automatic_review_github_read_refused",
        githubReadDiagnostic: good(),
        message: "private-provider-prose",
        raw: "private-token-sentinel",
      }, { status: 409 }),
  });
  try {
    await assert.rejects(
      c.call(path, { action: "reconcile", reviewId: "synthetic" }),
      (e) => {
        assert.equal(e.remoteStatus, 409);
        assert.equal(e.remoteCode, "automatic_review_github_read_refused");
        assert.deepEqual(e.remoteGithubReadDiagnostic, good());
        assert(!JSON.stringify(e).includes("private-"));
        return true;
      },
    );
  } finally {
    c.close();
  }
});
for (
  const [route, action, status, patch] of [
    [path, "status", 409, {}],
    ["/monitor-state", "reconcile", 409, {}],
    [path, "reconcile", 403, {}],
    [path, "reconcile", 409, { http: "403" }],
    [path, "reconcile", 409, { body: "private-body" }],
  ]
) {
  test(
    "client rejects diagnostic outside exact route/status/schema " +
      JSON.stringify([route, action, status, patch]),
    async () => {
      const c = createCoordinatorClient({
        url: "https://synthetic.invalid",
        key: Buffer.alloc(32, 1),
        fetcher: () =>
          Response.json({
            status: GITHUB_REVIEW_BLOCKED,
            code: "automatic_review_github_read_refused",
            githubReadDiagnostic: { ...good(), ...patch },
          }, { status }),
      });
      try {
        await assert.rejects(
          c.call(route, { action }),
          (e) => e.remoteGithubReadDiagnostic === undefined,
        );
      } finally {
        c.close();
      }
    },
  );
}
