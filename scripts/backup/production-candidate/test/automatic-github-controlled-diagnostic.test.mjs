// Synthetic provider/storage doubles only; never contact a real service.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAutomaticFailureReview } from "../automatic-failure-review.mjs";
import {
  NATIVE_DUMP_DIAGNOSTIC_REASON,
  NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES,
  NATIVE_DUMP_TELEMETRY_FILES,
} from "../native-dump-diagnostic-review.mjs";

function fixture() {
  let at = Date.parse("2026-12-10T10:00:00Z"),
    inside = false,
    fail = false,
    expire = false;
  const failedAt = at - 300000, startedAt = failedAt - 60000;
  const scope = {
    version: 1,
    reviewId: "11111111-1111-4111-8111-111111111111",
    dispatchId: "22222222-2222-4222-8222-222222222222",
    operationId: "gha-123-1-capture",
    runId: "123",
    jobId: "789",
    workflowId: "456",
    repository: "example/backup-production",
    projectRef: "p".repeat(20),
    failedHead: "a".repeat(40),
    fixedHead: "c".repeat(40),
    evidenceCommit: "b".repeat(40),
    reason: NATIVE_DUMP_DIAGNOSTIC_REASON,
    fromUTC: new Date(at - 1000).toISOString(),
    untilUTC: new Date(at + 20 * 60000).toISOString(),
    diagnosticRetry: {
      format: "native-dump-instrumented-retry-v1",
      telemetryCommit: "b".repeat(40),
      telemetryPublishedAtUTC: new Date(failedAt + 120000).toISOString(),
      failureRecordedAtUTC: new Date(failedAt).toISOString(),
      deadlineMs: 600000,
      progressIntervalMs: 30000,
      maxEvents: 64,
      maxEventBytes: 1024,
      automaticAttempts: 1,
      timeoutCauseKnown: false,
    },
  };
  const env = {
    AUTOMATIC_FAILURE_REVIEW_ENABLED: "true",
    AUTOMATIC_FAILURE_REVIEW_JSON: JSON.stringify(scope),
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
    CAPACITY_VALIDATION_ENABLED: "false",
    BACKUP_REPOSITORY: scope.repository,
    PROJECT_REF: scope.projectRef,
    GITHUB_DISPATCH_TOKEN: "synthetic-actions-token-only",
    GITHUB_DISPATCH_EXPIRES_AT: new Date(at + 86400000).toISOString(),
  };
  const pending = {
    dispatchId: scope.dispatchId,
    operationId: scope.operationId,
    runId: scope.runId,
    phase: "claimed",
    createdAt: startedAt - 1000,
  };
  const operation = {
    operationId: scope.operationId,
    projectRef: scope.projectRef,
    repository: scope.repository,
    phase: "failed",
    reason: scope.reason,
    sourceRequests: 23,
    maxSourceRequests: 1024,
    startedAt,
    expiresAt: startedAt + 1500000,
    budget: {
      execute: true,
      month: "2026-12",
      projectedUpperMicroUSD: 2457462,
    },
  };
  const data = new Map([
    ["automatic/pending", pending],
    ["automatic/intent/" + scope.dispatchId, structuredClone(pending)],
    ["operation/" + scope.operationId, operation],
    ["active-operation", structuredClone(operation)],
    ["last-attempt", {
      operationId: scope.operationId,
      phase: "failed",
      reason: scope.reason,
      at: failedAt,
    }],
    ["automatic/count/2026-12", 3],
    ["success-health", {
      operationId: "old-success",
      completedAt: new Date(startedAt - 86400000).toISOString(),
    }],
    ["monthly-backup-budget/2026-12", {
      reservedMicroUSD: 1536635,
      observedSpendUpperMicroUSD: 1000000,
      reservationCount: 11,
    }],
    ["monthly-backup-admission/2026-12", {
      validUntilUTC: "2027-01-01T00:00:00Z",
    }],
    ["monthly-backup-budget/2026-12/request/synthetic-failed", {
      microUSD: 235000,
      retained: true,
    }],
    ["capacity/snapshot", { expired: true }],
    ["automatic/reconciliation/old-native-review", {
      phase: "reviewed",
      previousFailure: true,
    }],
  ]);
  let tail = Promise.resolve();
  const writes = [];
  const storage = {
    get: async (k) => structuredClone(data.get(k)),
    transaction(fn) {
      const result = tail.then(async () => {
        inside = true;
        const copy = new Map(structuredClone([...data])), changes = [];
        try {
          const r = await fn({
            get: async (k) => structuredClone(copy.get(k)),
            put: async (k, v) => {
              if (fail && k.includes("by-intent")) {
                throw Error("synthetic_storage_failure");
              }
              copy.set(k, structuredClone(v));
              changes.push(k);
            },
            delete: async (k) => {
              copy.delete(k);
              changes.push(k);
            },
          });
          data.clear();
          for (const row of copy) data.set(...row);
          writes.push(...changes);
          return r;
        } finally {
          inside = false;
        }
      });
      tail = result.catch(() => {});
      return result;
    },
  };
  const run = {
    id: 123,
    run_attempt: 1,
    workflow_id: 456,
    head_branch: "automation",
    head_sha: scope.failedHead,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "failure",
    display_title: "Production E2 " + scope.dispatchId,
    repository: { full_name: scope.repository },
    updated_at: new Date(failedAt + 1000).toISOString(),
  };
  const job = {
    id: 789,
    name: "capture",
    status: "completed",
    conclusion: "failure",
    steps: [
      { name: "Run npm test", conclusion: "success", number: 1 },
      {
        name: "Prepare pinned read-only native client",
        conclusion: "success",
        number: 2,
      },
      { name: "Prepare protected inputs", conclusion: "success", number: 3 },
      {
        name: "Claim one coordinator intent and capture",
        conclusion: "failure",
        number: 4,
      },
      {
        name: "Remove private inputs and backup clients",
        conclusion: "success",
        number: 5,
      },
    ],
  };
  const comparison = {
    status: "ahead",
    behind_by: 0,
    ahead_by: 1,
    total_commits: 1,
    base_commit: { sha: scope.diagnosticRetry.telemetryCommit },
    merge_base_commit: { sha: scope.diagnosticRetry.telemetryCommit },
    commits: [{
      sha: scope.fixedHead,
      parents: [{ sha: scope.diagnosticRetry.telemetryCommit }],
    }],
    files: NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES.map((filename) => ({
      filename,
      status: filename.endsWith("/automatic-failure-review.mjs")
        ? "modified"
        : "added",
    })),
  };
  const telemetryComparison = {
    status: "ahead",
    behind_by: 0,
    ahead_by: 1,
    total_commits: 1,
    base_commit: { sha: scope.failedHead },
    merge_base_commit: { sha: scope.failedHead },
    commits: [{
      sha: scope.diagnosticRetry.telemetryCommit,
      parents: [{ sha: scope.failedHead }],
    }],
    files: NATIVE_DUMP_TELEMETRY_FILES.map((filename) => ({
      filename,
      status:
        /\/(?:native-dump-telemetry\.mjs|native-dump-telemetry(?:-integration|-closure)?\.test\.mjs)$/
            .test(filename)
          ? "added"
          : "modified",
    })),
  };
  const ref = { object: { sha: scope.fixedHead } }, requests = [];
  let status = 200, badJson = false, huge = false, race, refusal;
  const fetcher = async (url, options) => {
    assert.equal(inside, false);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    const u = new URL(url);
    assert.equal(u.origin, "https://api.github.com");
    assert(u.pathname.startsWith("/repos/" + scope.repository + "/"));
    requests.push(u.pathname);
    if (u.pathname.includes("/compare/")) {
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(u.search, "?per_page=1");
      if (expire) at += 21 * 60000;
      race?.();
    } else {assert(
        options.headers.Authorization.startsWith("Bearer synthetic-"),
      );}
    if (refusal && requests.length === refusal.ordinal) {
      if (refusal.transport) throw Error("private-transport-message-sentinel");
      if (refusal.redirected) {
        return { ok: true, redirected: true, status: 200, body: null };
      }
      return new Response("private-provider-body-sentinel", {
        status: refusal.http,
        headers: {
          Location: "https://private.invalid/never-read",
          "x-github-request-id": "private-header-sentinel",
        },
      });
    }
    if (badJson) return new Response("not-json", { status });
    if (huge) return new Response("x".repeat(131073));
    return Response.json(
      u.pathname.endsWith("/jobs")
        ? { total_count: 1, jobs: [job] }
        : u.pathname.endsWith("/automation")
        ? ref
        : u.pathname.includes("/compare/")
        ? (u.pathname.includes("/compare/" + scope.failedHead + "...")
          ? telemetryComparison
          : comparison)
        : run,
      { status },
    );
  };
  return {
    storage,
    scope,
    env,
    data,
    writes,
    requests,
    run,
    job,
    comparison,
    telemetryComparison,
    ref,
    api: createAutomaticFailureReview(storage, env, { fetcher, now: () => at }),
    bind() {
      env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(scope);
    },
    storageFailure() {
      fail = true;
    },
    expireDuringRead() {
      expire = true;
    },
    race(fn) {
      race = fn;
    },
    http(n) {
      status = n;
    },
    refuseAt(ordinal, http, options = {}) {
      refusal = { ordinal, http, ...options };
    },
    invalidJson() {
      badJson = true;
    },
    oversized() {
      huge = true;
    },
    advance(ms) {
      at += ms;
    },
  };
}
globalThis.fetch = () => {
  throw Error("real_network_forbidden");
};
const prepare = () => {
  const f = fixture();
  f.env.AUTOMATIC_FAILURE_REVIEW_ENABLED = "false";
  f.env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY = "true";
  f.storage.get = async () => {
    throw Error("storage_read_forbidden_in_probe");
  };
  f.storage.transaction = () => {
    throw Error("storage_transaction_forbidden_in_probe");
  };
  return f;
};
const diagnose = (f) =>
  f.api.execute({ action: "diagnose", reviewId: f.scope.reviewId });
test("diagnostic readiness proves the effective contract without provider or storage reads", async () => {
  const f = prepare();
  const r = await f.api.execute({
    action: "status",
    reviewId: f.scope.reviewId,
  });
  assert.equal(r.status, "automatic_github_diagnostic_ready");
  assert.equal(r.contract, 1);
  assert.equal(r.providerRequests, 0);
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});
test("diagnostic readiness rejects expired scope without provider or storage reads", async () => {
  const f = prepare();
  f.advance(21 * 60000);
  await assert.rejects(
    f.api.execute({ action: "status", reviewId: f.scope.reviewId }),
  );
  assert.equal(f.requests.length, 0);
  assert.equal(f.writes.length, 0);
});
test("all provider proofs pass but diagnosis never reads storage or applies a review", async () => {
  const f = prepare(), before = structuredClone([...f.data]);
  const r = await diagnose(f);
  assert.equal(r.providerProofPassed, true);
  assert.equal(r.reads.length, 5);
  assert.deepEqual(r.reads.map((x) => [x.ordinal, x.http]), [
    [1, 200],
    [2, 200],
    [3, 200],
    [4, 200],
    [5, 200],
  ]);
  assert.equal(r.reviewApplied, false);
  assert.equal(r.stateChanged, false);
  assert.equal(r.retryAuthorized, false);
  assert.deepEqual([...f.data], before);
  assert.equal(f.writes.length, 0);
});
test("changed ancestry remains rejected while successful HTTP reads are distinguished", async () => {
  const f = prepare();
  f.comparison.ahead_by = 4;
  f.comparison.total_commits = 4;
  const r = await diagnose(f);
  assert.equal(r.providerProofPassed, false);
  assert.equal(r.criterion, "native_diagnostic_ancestry_or_delta_rejected");
  assert.equal(r.reads.length, 5);
  assert.equal(f.writes.length, 0);
});
for (let n = 1; n <= 5; n++) {
  for (const http of [401, 403, 404, 429, 500, 503, 302]) {
    test(
      "probe refuses ordinal " + n + " HTTP " + http + " without mutation",
      async () => {
        const f = prepare(), before = structuredClone([...f.data]);
        f.refuseAt(n, http);
        await assert.rejects(
          diagnose(f),
          (e) =>
            e.githubReadDiagnostic?.ordinal === n &&
            e.githubReadDiagnostic.http === http,
        );
        assert.equal(f.requests.length, n);
        assert.deepEqual([...f.data], before);
        assert.equal(f.writes.length, 0);
      },
    );
  }
}
for (let n = 1; n <= 5; n++) {
  test(
    "probe transport failure " + n + " has no invented HTTP or secret text",
    async () => {
      const f = prepare();
      f.refuseAt(n, null, { transport: true });
      await assert.rejects(diagnose(f), (e) => {
        assert.equal(e.githubReadDiagnostic.http, null);
        assert(!JSON.stringify(e).includes("private-"));
        return true;
      });
      assert.equal(f.writes.length, 0);
    },
  );
}
for (
  const name of [
    "CAPTURE_ENABLED",
    "AUTOMATIC_DISPATCH_ENABLED",
    "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
    "AUTOMATIC_FAILURE_REVIEW_ENABLED",
    "CAPACITY_VALIDATION_ENABLED",
  ]
) {
  test("probe requires " + name + " false", async () => {
    const f = prepare();
    f.env[name] = "true";
    await assert.rejects(diagnose(f));
    assert.equal(f.requests.length, 0);
  });
}
for (const action of ["reconcile", "rollback"]) {
  test(
    "diagnostic-only mode forbids " + action + " before network",
    async () => {
      const f = prepare();
      await assert.rejects(
        f.api.execute({ action, reviewId: f.scope.reviewId }),
        (e) => e.safeCode === "automatic_diagnostic_mutation_forbidden",
      );
      assert.equal(f.requests.length, 0);
      assert.equal(f.writes.length, 0);
    },
  );
}
test("expired scope prevents the first provider GET", async () => {
  const f = prepare();
  f.advance(21 * 60000);
  await assert.rejects(diagnose(f));
  assert.equal(f.requests.length, 0);
});
test("scope expiration during reads rejects instead of admitting", async () => {
  const f = prepare();
  f.expireDuringRead();
  await assert.rejects(diagnose(f));
  assert.equal(f.writes.length, 0);
});
test("fixed HEAD drift stops after three reads without bypass", async () => {
  const f = prepare();
  f.ref.object.sha = "d".repeat(40);
  const r = await diagnose(f);
  assert.equal(r.criterion, "automatic_review_fixed_head_drift");
  assert.equal(r.reads.length, 3);
});
test("diagnostic action is rejected without dedicated temporary binding", async () => {
  const f = prepare();
  delete f.env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY;
  await assert.rejects(diagnose(f));
  assert.equal(f.requests.length, 0);
});
