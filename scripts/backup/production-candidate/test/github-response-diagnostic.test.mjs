import { test } from "node:test";
import assert from "node:assert/strict";
import {
  captureGitHubResponseDiagnostic,
  safeGitHubResponseDiagnostic,
} from "../github-response-diagnostic.mjs";
const context = {
  ordinal: 1,
  environment: "staging",
  endpoint: "repository",
  authenticated: false,
};
test("403 alone is not labeled as rate limit and arbitrary header strings are dropped", () => {
  const r = captureGitHubResponseDiagnostic(
    new Response(null, {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "secret_value",
        "retry-after": "https://unsafe.invalid",
        "x-ratelimit-limit": "-1",
      },
    }),
    context,
  );
  assert.equal(r.classification, "unclassified_http_refusal");
  assert.equal(r.rateLimitRemaining, null);
  assert.equal(r.retryAfterSeconds, null);
  assert(!JSON.stringify(r).includes("secret_value"));
});
test("retry-after is bounded metadata and does not schedule a retry", () => {
  const r = captureGitHubResponseDiagnostic(
    new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    context,
  );
  assert.equal(r.classification, "retry_after_present");
  assert.equal(r.retryAfterSeconds, 120);
  assert.equal(
    captureGitHubResponseDiagnostic(
      new Response(null, { status: 403, headers: { "retry-after": "86401" } }),
      context,
    ).retryAfterSeconds,
    null,
  );
});
test("stored diagnostics are allowlisted again before readback", () => {
  const r = safeGitHubResponseDiagnostic({
    ...context,
    httpStatus: 403,
    body: "must_not_appear",
    token: "must_not_appear",
    rateLimitRemaining: 3,
  });
  assert(!JSON.stringify(r).includes("must_not_appear"));
  assert.equal(r.classification, "unclassified_http_refusal");
  assert.equal(
    safeGitHubResponseDiagnostic({
      ...context,
      httpStatus: 403,
      environment: "arbitrary",
    }),
    undefined,
  );
});
