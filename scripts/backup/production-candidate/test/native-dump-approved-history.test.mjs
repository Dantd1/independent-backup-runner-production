// Synthetic provider/storage doubles only; never contact a real service.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { limitedBody } from "../limited-body.mjs";
import { createAutomaticFailureReview } from "../automatic-failure-review.mjs";
import { createHash } from "node:crypto";
import { reviewScopeBindingPatch } from "../automatic-review-scope-transport.mjs";
import {
  approvedHistoryComparison,
  approvedHistoryDigest,
} from "../native-dump-approved-history.mjs";
import {
  nativeDumpDiagnosticComparison,
  reviewNativeDumpDiagnostic,
} from "../native-dump-diagnostic-review.mjs";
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
    ...reviewScopeBindingPatch(scope),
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
      assert.equal(
        u.search,
        scope.diagnosticRetry.format === "native-dump-instrumented-retry-v2" &&
          !u.pathname.includes("/compare/" + scope.failedHead + "...")
          ? "?per_page=100"
          : "?per_page=1",
      );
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
      Object.assign(env, reviewScopeBindingPatch(scope));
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
function historyFixture() {
  const f = fixture();
  const blob = (value) => createHash("sha1").update(value).digest("hex");
  const net = [
    ...NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES,
    "scripts/backup/production-candidate/coordinator-worker.mjs",
    "scripts/backup/production-candidate/coordinator-client.mjs",
    "scripts/backup/production-candidate/automatic-review-github-diagnostic.mjs",
    "scripts/backup/production-candidate/test/automatic-review-github-diagnostic.test.mjs",
    "scripts/backup/production-candidate/test/automatic-github-controlled-diagnostic.test.mjs",
  ];
  const proof = {
    format: "native-dump-approved-history-v1",
    failedTree: "1".repeat(40),
    telemetryTree: "2".repeat(40),
    telemetryFiles: NATIVE_DUMP_TELEMETRY_FILES.map((filename) => ({
      filename,
      status:
        /\/(?:native-dump-telemetry\.mjs|native-dump-telemetry(?:-integration|-closure)?\.test\.mjs)$/
            .test(filename)
          ? "added"
          : "modified",
      sha: blob(filename),
    })),
    steps: [
      {
        sha: "d".repeat(40),
        parent: f.scope.evidenceCommit,
        tree: "3".repeat(40),
      },
      { sha: "e".repeat(40), parent: "d".repeat(40), tree: "2".repeat(40) },
      { sha: "f".repeat(40), parent: "e".repeat(40), tree: "4".repeat(40) },
      { sha: f.scope.fixedHead, parent: "f".repeat(40), tree: "5".repeat(40) },
    ],
    netFiles: net.map((filename) => ({
      filename,
      status: filename.endsWith("/automatic-failure-review.mjs") ||
          filename.endsWith("/coordinator-worker.mjs") ||
          filename.endsWith("/coordinator-client.mjs")
        ? "modified"
        : "added",
      sha: blob("net:" + filename),
    })),
  };
  f.scope.diagnosticRetry.format = "native-dump-instrumented-retry-v2";
  f.scope.diagnosticRetry.approvedHistory = proof;
  Object.assign(f.telemetryComparison, {
    base_commit: {
      sha: f.scope.failedHead,
      commit: { tree: { sha: proof.failedTree } },
    },
    merge_base_commit: {
      sha: f.scope.failedHead,
      commit: { tree: { sha: proof.failedTree } },
    },
    commits: [{
      sha: f.scope.evidenceCommit,
      parents: [{ sha: f.scope.failedHead }],
      commit: { tree: { sha: proof.telemetryTree } },
    }],
    files: structuredClone(proof.telemetryFiles),
  });
  Object.assign(f.comparison, {
    ahead_by: proof.steps.length,
    total_commits: proof.steps.length,
    base_commit: {
      sha: f.scope.evidenceCommit,
      commit: { tree: { sha: proof.telemetryTree } },
    },
    merge_base_commit: {
      sha: f.scope.evidenceCommit,
      commit: { tree: { sha: proof.telemetryTree } },
    },
    commits: proof.steps.map((s) => ({
      sha: s.sha,
      parents: [{ sha: s.parent }],
      commit: { tree: { sha: s.tree } },
    })),
    files: structuredClone(proof.netFiles),
  });
  f.bind();
  return f;
}
const review = (f) =>
  f.api.execute({ reviewId: f.scope.reviewId, action: "reconcile" });
const unchanged = (f, before) => {
  assert.deepEqual([...f.data], before);
  assert.equal(f.writes.length, 0);
};
test("exact four-commit chain including compensation validates without changing legacy v1", () => {
  const f = historyFixture();
  assert(approvedHistoryComparison(f.comparison, f.scope, "review"));
  assert(nativeDumpDiagnosticComparison(f.comparison, f.scope, "review"));
  assert(
    approvedHistoryComparison(f.telemetryComparison, f.scope, "telemetry"),
  );
  assert.equal(approvedHistoryDigest(f.scope).length, 64);
  const old = fixture();
  assert(nativeDumpDiagnosticComparison(old.comparison, old.scope, "review"));
  assert(
    !nativeDumpDiagnosticComparison(
      { ...old.comparison, ahead_by: 4, total_commits: 4 },
      old.scope,
      "review",
    ),
  );
});
for (
  const [name, edit] of [
    [
      "unknown intermediate SHA",
      (f) => f.comparison.commits[1].sha = "9".repeat(40),
    ],
    [
      "hidden intermediate tree change later reverted",
      (f) => f.comparison.commits[0].commit.tree.sha = "9".repeat(40),
    ],
    [
      "mode or content change in an intermediate tree",
      (f) => f.comparison.commits[2].commit.tree.sha = "9".repeat(40),
    ],
    [
      "merge commit",
      (f) => f.comparison.commits[1].parents.push({ sha: "9".repeat(40) }),
    ],
    [
      "wrong parent",
      (f) => f.comparison.commits[1].parents[0].sha = f.scope.evidenceCommit,
    ],
    ["reordered commits", (f) => f.comparison.commits.reverse()],
    [
      "duplicate commits",
      (f) => f.comparison.commits[1] = structuredClone(f.comparison.commits[0]),
    ],
    [
      "one commit page truncated",
      (f) => f.comparison.commits = f.comparison.commits.slice(0, 1),
    ],
    ["missing intermediate commit", (f) => f.comparison.commits.splice(1, 1)],
    [
      "extra unapproved commit",
      (f) =>
        f.comparison.commits.push(structuredClone(f.comparison.commits[0])),
    ],
    ["wrong total", (f) => f.comparison.total_commits++],
    ["wrong ahead count", (f) => f.comparison.ahead_by++],
    ["diverged branch", (f) => f.comparison.behind_by = 1],
    ["identical instead of ahead", (f) => f.comparison.status = "identical"],
    ["wrong baseline", (f) => f.comparison.base_commit.sha = "9".repeat(40)],
    [
      "wrong merge base",
      (f) => f.comparison.merge_base_commit.sha = "9".repeat(40),
    ],
    [
      "wrong baseline tree",
      (f) => f.comparison.base_commit.commit.tree.sha = "9".repeat(40),
    ],
    [
      "wrong merge base tree",
      (f) => f.comparison.merge_base_commit.commit.tree.sha = "9".repeat(40),
    ],
    [
      "wrong fixed tree",
      (f) => f.comparison.commits.at(-1).commit.tree.sha = "9".repeat(40),
    ],
    [
      "wrong file bytes with same path",
      (f) => f.comparison.files[0].sha = "9".repeat(40),
    ],
    ["wrong file status", (f) => f.comparison.files[0].status = "removed"],
    [
      "renamed file",
      (f) => f.comparison.files[0].previous_filename = "private-other.mjs",
    ],
    ["missing file", (f) => f.comparison.files.pop()],
    [
      "duplicate file",
      (f) => f.comparison.files[1] = structuredClone(f.comparison.files[0]),
    ],
    ["unexpected workflow", (f) =>
      f.comparison.files.push({
        filename: ".github/workflows/new.yml",
        status: "added",
        sha: "9".repeat(40),
      })],
    ["missing parent metadata", (f) => delete f.comparison.commits[0].parents],
    ["parent object masquerading as an array", (f) => {
      f.comparison.commits[0].parents = {
        length: 1,
        0: f.comparison.commits[0].parents[0],
      };
    }],
    ["missing tree metadata", (f) => delete f.comparison.commits[0].commit],
  ]
) {
  test("exact history rejects " + name + " before transaction", async () => {
    const f = historyFixture(), before = structuredClone([...f.data]);
    edit(f);
    assert(!approvedHistoryComparison(f.comparison, f.scope, "review"));
    await assert.rejects(
      review(f),
      (e) => e.safeCode === "native_diagnostic_ancestry_or_delta_rejected",
    );
    unchanged(f, before);
  });
}
for (
  const [name, edit] of [
    ["missing binding", (f) => delete f.scope.diagnosticRetry.approvedHistory],
    [
      "unbound future commit",
      (f) => f.scope.diagnosticRetry.approvedHistory.steps.at(-1).sha = null,
    ],
    [
      "wrong chain parent",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.steps[1].parent = "9".repeat(
          40,
        ),
    ],
    [
      "cycle",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.steps[1].sha =
          f.scope.evidenceCommit,
    ],
    [
      "duplicate declared commit",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.steps[1].sha =
          f.scope.diagnosticRetry.approvedHistory.steps[0].sha,
    ],
    [
      "extra manifest field",
      (f) => f.scope.diagnosticRetry.approvedHistory.extra = true,
    ],
    [
      "extra step field",
      (f) => f.scope.diagnosticRetry.approvedHistory.steps[0].extra = true,
    ],
    [
      "empty history",
      (f) => f.scope.diagnosticRetry.approvedHistory.steps = [],
    ],
    [
      "too much history",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.steps.push(
          ...f.scope.diagnosticRetry.approvedHistory.steps,
          ...f.scope.diagnosticRetry.approvedHistory.steps,
        ),
    ],
    [
      "extra telemetry file",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.telemetryFiles.push({
          filename: "scripts/backup/production-candidate/unknown.mjs",
          status: "added",
          sha: "9".repeat(40),
        }),
    ],
    [
      "wrong telemetry status",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.telemetryFiles[0].status =
          "removed",
    ],
    [
      "path wildcard",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.netFiles[0].filename =
          "scripts/backup/production-candidate/*.mjs",
    ],
    [
      "path escape",
      (f) =>
        f.scope.diagnosticRetry.approvedHistory.netFiles[0].filename =
          "scripts/backup/production-candidate/../unknown.mjs",
    ],
    [
      "wrong format",
      (f) => f.scope.diagnosticRetry.approvedHistory.format = "any-descendant",
    ],
    [
      "unknown retry format",
      (f) =>
        f.scope.diagnosticRetry.format = "native-dump-instrumented-retry-v3",
    ],
  ]
) {
  test("history binding rejects " + name + " before provider IO", async () => {
    const f = historyFixture(), before = structuredClone([...f.data]);
    edit(f);
    f.bind();
    await assert.rejects(review(f));
    assert.equal(f.requests.length, 0);
    unchanged(f, before);
  });
}
test("telemetry file content SHA is still required", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  f.telemetryComparison.files[0].sha = "9".repeat(40);
  await assert.rejects(review(f));
  unchanged(f, before);
});
test("telemetry base tree remains pinned", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  f.telemetryComparison.base_commit.commit.tree.sha = "9".repeat(40);
  await assert.rejects(review(f));
  unchanged(f, before);
});
test("bound chain review uses exactly five GETs and preserves funds/source/health", async () => {
  const f = historyFixture(), before = new Map(structuredClone([...f.data]));
  const r = await review(f);
  assert.equal(r.status, "automatic_failure_reviewed_retry_not_dispatched");
  assert.equal(r.approvedHistoryConfirmed, true);
  assert.equal(r.approvedHistoryDigest, approvedHistoryDigest(f.scope));
  assert.equal(r.approvedHistoryCommitCount, 4);
  assert.equal(f.requests.length, 5);
  for (const [k, v] of before) {
    if (k !== "automatic/pending") assert.deepEqual(f.data.get(k), v, k);
  }
  const audit = f.data.get("automatic/reconciliation/" + f.scope.reviewId);
  assert.equal(audit.provider.approvedHistoryConfirmed, true);
  assert.equal(
    audit.provider.approvedHistoryDigest,
    approvedHistoryDigest(f.scope),
  );
  assert.equal(r.timeoutCauseKnown, false);
  assert.equal(r.captureTriggered, false);
  assert.equal(r.renewalTriggered, false);
});
test("audit rollback preserves the consumed one-retry index", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  await review(f);
  await f.api.execute({ reviewId: f.scope.reviewId, action: "rollback" });
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v, k);
  await assert.rejects(review(f));
});
test("read-only diagnostic cannot apply even valid v2 proof", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  f.env.AUTOMATIC_FAILURE_REVIEW_ENABLED = "false";
  f.env.AUTOMATIC_GITHUB_DIAGNOSTIC_ONLY = "true";
  f.storage.get = async () => {
    throw Error("unexpected storage read");
  };
  f.storage.transaction = () => {
    throw Error("unexpected transaction");
  };
  const r = await f.api.execute({
    reviewId: f.scope.reviewId,
    action: "diagnose",
  });
  assert.equal(r.providerProofPassed, true);
  assert.equal(r.reviewApplied, false);
  assert.equal(r.stateChanged, false);
  unchanged(f, before);
});
test("raw provider diagnostic still crosses the unchanged safe failure path", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  f.refuseAt(5, 403);
  await assert.rejects(
    review(f),
    (e) =>
      e.githubReadDiagnostic?.stage === "review_compare" &&
      e.githubReadDiagnostic.http === 403,
  );
  unchanged(f, before);
});
test("manifest digest is independent of JSON key order", () => {
  const f = historyFixture(), a = approvedHistoryDigest(f.scope);
  const reorder = (v) =>
    Array.isArray(v)
      ? v.map(reorder)
      : v && typeof v === "object"
      ? Object.fromEntries(
        Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)]),
      )
      : v;
  f.scope.diagnosticRetry.approvedHistory = reorder(
    f.scope.diagnosticRetry.approvedHistory,
  );
  assert.equal(approvedHistoryDigest(f.scope), a);
});
for (const mode of ["missing flag", "missing digest", "wrong digest"]) {
  test(
    "transaction refuses forged history provider proof: " + mode,
    async () => {
      const f = historyFixture(), before = structuredClone([...f.data]);
      const provider = {
        telemetryPublicationConfirmed: true,
        diagnosticAncestorConfirmed: true,
        telemetryCommit: f.scope.evidenceCommit,
        fixedHead: f.scope.fixedHead,
        approvedHistoryConfirmed: true,
        approvedHistoryDigest: approvedHistoryDigest(f.scope),
      };
      if (mode === "missing flag") delete provider.approvedHistoryConfirmed;
      if (mode === "missing digest") delete provider.approvedHistoryDigest;
      if (mode === "wrong digest") {
        provider.approvedHistoryDigest = "0".repeat(64);
      }
      await assert.rejects(
        reviewNativeDumpDiagnostic(
          f.storage,
          { reviewId: f.scope.reviewId, action: "reconcile" },
          f.scope,
          provider,
          {
            now: () => Date.parse(f.scope.fromUTC) + 1000,
            assertScope: () => f.scope,
          },
        ),
        (e) => e.safeCode === "native_approved_history_provider_proof_required",
      );
      unchanged(f, before);
    },
  );
}
test("v2 evidence cannot silently downgrade to legacy proof", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  f.scope.diagnosticRetry.format = "native-dump-instrumented-retry-v1";
  f.bind();
  await assert.rejects(review(f));
  assert.equal(f.requests.length, 0);
  unchanged(f, before);
});

for (const part of ["telemetry", "review"]) {
  test(
    "large " + part +
      " comparison reproduces old bound and passes exact v2 proof",
    async () => {
      const f = historyFixture(),
        comparison = part === "telemetry"
          ? f.telemetryComparison
          : f.comparison;
      comparison.files[0].patch = "synthetic-public-patch\n".repeat(18000);
      const bodyBytes = Buffer.byteLength(JSON.stringify(comparison));
      console.log(
        JSON.stringify({
          evidence: "local_large_comparison",
          part,
          bodyBytes,
          oldLimitBytes: 131072,
          candidateLimitBytes: 2097152,
          realProviderResponse: false,
        }),
      );
      assert(bodyBytes > 131072 && bodyBytes < 2097152);
      await assert.rejects(
        limitedBody(Response.json(comparison), 131072),
        (e) => e.safeCode === "bounded_body_limit",
      );
      const before = new Map(structuredClone([...f.data])), r = await review(f);
      assert.equal(r.phase, "reviewed");
      assert.equal(r.approvedHistoryConfirmed, true);
      assert.equal(f.requests.length, 5);
      for (const [k, v] of before) {
        if (k === "automatic/pending") continue;
        assert.deepEqual(f.data.get(k), v, k);
      }
      assert(!JSON.stringify(r).includes("synthetic-public-patch"));
    },
  );
}

for (
  const [stage, edit, ordinal] of [
    ["failed_run", (f) => f.run.unused = "x".repeat(131073), 1],
    ["failed_run_jobs", (f) => f.job.unused = "x".repeat(131073), 2],
    ["automation_ref", (f) => f.ref.unused = "x".repeat(131073), 3],
    [
      "telemetry_compare",
      (f) => f.telemetryComparison.files[0].patch = "x".repeat(2097153),
      4,
    ],
    [
      "review_compare",
      (f) => f.comparison.files[0].patch = "x".repeat(2097153),
      5,
    ],
  ]
) {
  test(
    "body limit identifies exact stage without writing state: " + stage,
    async () => {
      const f = historyFixture(), before = structuredClone([...f.data]);
      edit(f);
      await assert.rejects(review(f), (e) => {
        const d = e.githubReadDiagnostic;
        assert.equal(e.safeCode, "automatic_review_github_body_limit");
        assert.equal(d.stage, stage);
        assert.equal(d.ordinal, ordinal);
        assert.equal(d.http, 200);
        assert.equal(d.version, 2);
        assert.equal(d.bodyBytesLowerBound, d.bodyLimitBytes + 1);
        assert.equal(d.bodyComplete, false);
        assert(!JSON.stringify(e).includes("xxxxxxxxxx"));
        return true;
      });
      assert.equal(f.requests.length, ordinal);
      unchanged(f, before);
    },
  );
}

test("large proof still rejects renamed, extra and altered history metadata", async () => {
  for (
    const edit of [
      (f) => f.comparison.files[0].previous_filename = "unapproved.mjs",
      (f) => f.comparison.commits[1].commit.tree.sha = "9".repeat(40),
      (f) => f.comparison.files.push({ ...f.comparison.files[0] }),
    ]
  ) {
    const f = historyFixture(), before = structuredClone([...f.data]);
    f.comparison.files[0].patch = "x".repeat(200000);
    edit(f);
    await assert.rejects(
      review(f),
      (e) => e.safeCode === "native_diagnostic_ancestry_or_delta_rejected",
    );
    unchanged(f, before);
  }
});

test("two large comparisons validate without persisting unused patches", async () => {
  const f = historyFixture();
  for (const c of [f.telemetryComparison, f.comparison]) {
    c.files[0].patch = "synthetic-unused".repeat(115000);
  }
  const r = await review(f);
  assert.equal(r.phase, "reviewed");
  assert.equal(r.approvedHistoryConfirmed, true);
  assert.equal(f.requests.length, 5);
  assert(Buffer.byteLength(JSON.stringify([...f.data])) < 65536);
  assert(!JSON.stringify([...f.data]).includes("synthetic-unused"));
});

test("aggregate limit stops second large compare before audit", async () => {
  const f = historyFixture(), before = structuredClone([...f.data]);
  for (const c of [f.telemetryComparison, f.comparison]) {
    c.padding = "";
    const target = 2097152;
    c.padding = "x".repeat(target - Buffer.byteLength(JSON.stringify(c)));
    assert.equal(Buffer.byteLength(JSON.stringify(c)), target);
  }
  await assert.rejects(review(f), (e) => {
    const d = e.githubReadDiagnostic;
    assert.equal(e.safeCode, "automatic_review_github_aggregate_limit");
    assert.equal(d.stage, "review_compare");
    assert.equal(d.http, 200);
    assert.equal(d.bodyComplete, true);
    assert(d.aggregateBytesBefore + d.bodyBytesLowerBound > 4194304);
    return true;
  });
  assert.equal(f.requests.length, 5);
  unchanged(f, before);
});

test("legacy v1 comparison retains the original 128 KiB bound", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  f.comparison.padding = "x".repeat(131073);
  await assert.rejects(review(f), (e) => {
    assert.equal(e.githubReadDiagnostic.bodyLimitBytes, 131072);
    assert.equal(e.githubReadDiagnostic.aggregateLimitBytes, 262144);
    return true;
  });
  unchanged(f, before);
});
test("seven exact commits and twelve files fit next-review shape without widening proof rules", async () => {
  const f = historyFixture(), proof = f.scope.diagnosticRetry.approvedHistory;
  let parent = proof.steps.at(-1).sha;
  for (const digit of ["1", "2", "3"]) {
    const step = {
      sha: digit.repeat(40),
      parent,
      tree: createHash("sha1").update("tree-" + digit).digest("hex"),
    };
    proof.steps.push(step);
    f.comparison.commits.push({
      sha: step.sha,
      parents: [{ sha: parent }],
      commit: { tree: { sha: step.tree } },
    });
    parent = step.sha;
  }
  for (
    const name of [
      "native-dump-approved-history.mjs",
      "test/native-dump-approved-history.test.mjs",
      "automatic-review-github-body.mjs",
      "test/automatic-review-github-body.test.mjs",
    ]
  ) {
    const filename = "scripts/backup/production-candidate/" + name,
      row = {
        filename,
        status: "added",
        sha: createHash("sha1").update(filename).digest("hex"),
      };
    proof.netFiles.push({ ...row });
    f.comparison.files.push({ ...row });
  }
  f.scope.fixedHead = parent;
  f.ref.object.sha = parent;
  f.comparison.ahead_by = 7;
  f.comparison.total_commits = 7;
  f.comparison.files[0].patch = "x".repeat(400000);
  f.bind();
  const r = await review(f);
  assert.equal(r.phase, "reviewed");
  assert.equal(r.approvedHistoryCommitCount, 7);
  assert.equal(proof.netFiles.length, 12);
  assert.equal(f.requests.length, 5);
});

function nineStepFixture() {
  const f = historyFixture(), proof = f.scope.diagnosticRetry.approvedHistory;
  proof.format = "native-dump-approved-history-v2";
  let parent = proof.steps.at(-1).sha;
  for (let i = 0; i < 5; i++) {
    const row = {
      sha: createHash("sha1").update("explicit-step-" + i).digest("hex"),
      parent,
      tree: createHash("sha1").update("explicit-tree-" + i).digest("hex"),
    };
    proof.steps.push(row);
    f.comparison.commits.push({
      sha: row.sha,
      parents: [{ sha: parent }],
      commit: { tree: { sha: row.tree } },
    });
    parent = row.sha;
  }
  f.scope.fixedHead = parent;
  f.ref.object.sha = parent;
  f.comparison.ahead_by = f.comparison.total_commits = 9;
  f.bind();
  return f;
}
test("history format v2 admits nine exact steps and retains one review/five reads", async () => {
  const f = nineStepFixture();
  assert(approvedHistoryComparison(f.comparison, f.scope, "review"));
  const r = await review(f);
  assert.equal(r.phase, "reviewed");
  assert.equal(r.approvedHistoryCommitCount, 9);
  assert.equal(f.requests.length, 5);
});
test("history format v1 still rejects nine steps", () => {
  const f = nineStepFixture();
  f.scope.diagnosticRetry.approvedHistory.format =
    "native-dump-approved-history-v1";
  assert.throws(() => approvedHistoryDigest(f.scope), /scope_rejected/);
  assert.equal(
    approvedHistoryComparison(f.comparison, f.scope, "review"),
    false,
  );
});
test("history format v2 refuses a tenth step", () => {
  const f = nineStepFixture(), p = f.scope.diagnosticRetry.approvedHistory;
  const row = {
    sha: "9".repeat(40),
    parent: f.scope.fixedHead,
    tree: "8".repeat(40),
  };
  p.steps.push(row);
  f.scope.fixedHead = row.sha;
  assert.throws(() => approvedHistoryDigest(f.scope), /scope_rejected/);
});
test("v2 cannot omit compensation or replace an intermediate tree/parent/blob", async () => {
  for (
    const mutate of [
      (f) => f.comparison.commits.splice(5, 1),
      (f) => f.comparison.commits[6].commit.tree.sha = "8".repeat(40),
      (f) => f.comparison.commits[6].parents[0].sha = "8".repeat(40),
      (f) => f.comparison.files[0].sha = "8".repeat(40),
    ]
  ) {
    const f = nineStepFixture(), before = structuredClone([...f.data]);
    mutate(f);
    await assert.rejects(review(f));
    unchanged(f, before);
  }
});

function elevenStepFixture() {
  const f = nineStepFixture(), p = f.scope.diagnosticRetry.approvedHistory;
  p.format = "native-dump-approved-history-v3";
  for (let i = 9; i < 11; i++) {
    const row = {
      sha: createHash("sha1").update("v3-step-" + i).digest("hex"),
      parent: f.scope.fixedHead,
      tree: createHash("sha1").update("v3-tree-" + i).digest("hex"),
    };
    p.steps.push(row);
    f.comparison.commits.push({
      sha: row.sha,
      parents: [{ sha: row.parent }],
      commit: { tree: { sha: row.tree } },
    });
    f.scope.fixedHead = row.sha;
  }
  f.ref.object.sha = f.scope.fixedHead;
  f.comparison.ahead_by = f.comparison.total_commits = 11;
  f.bind();
  return f;
}
test("v3 permits eleven explicit steps without changing v1/v2 limits", async () => {
  const f = elevenStepFixture();
  assert(approvedHistoryComparison(f.comparison, f.scope, "review"));
  const result = await review(f);
  assert.equal(result.approvedHistoryCommitCount, 11);
  assert.equal(f.requests.length, 5);
  for (
    const format of [
      "native-dump-approved-history-v1",
      "native-dump-approved-history-v2",
    ]
  ) {
    const x = elevenStepFixture();
    x.scope.diagnosticRetry.approvedHistory.format = format;
    assert.throws(() => approvedHistoryDigest(x.scope), /scope_rejected/);
  }
});
test("v3 rejects twelve steps and any omitted compensation, parent, tree or blob", async () => {
  const extra = elevenStepFixture();
  extra.scope.diagnosticRetry.approvedHistory.steps.push({
    sha: "8".repeat(40),
    parent: extra.scope.fixedHead,
    tree: "7".repeat(40),
  });
  extra.scope.fixedHead = "8".repeat(40);
  assert.throws(() => approvedHistoryDigest(extra.scope), /scope_rejected/);
  for (
    const change of [
      (f) => f.comparison.commits.splice(9, 1),
      (f) => f.comparison.commits[9].parents[0].sha = "8".repeat(40),
      (f) => f.comparison.commits[9].commit.tree.sha = "8".repeat(40),
      (f) => f.comparison.files[0].sha = "8".repeat(40),
    ]
  ) {
    const f = elevenStepFixture(), before = structuredClone([...f.data]);
    change(f);
    await assert.rejects(review(f));
    unchanged(f, before);
  }
});
