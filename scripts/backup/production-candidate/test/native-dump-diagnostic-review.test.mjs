// Synthetic provider/storage doubles only; never contact a real service.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAutomaticFailureReview } from "../automatic-failure-review.mjs";
import { createAutomaticDispatch } from "../automatic-dispatch.mjs";
import {
  CACHED_FILE_SEED_FIX_FILES,
  INCREMENTAL_BUDGET_FIX_FILES,
  INCREMENTAL_BUDGET_REASON,
  NATIVE_DUMP_DIAGNOSTIC_REASON,
  NATIVE_DUMP_DIAGNOSTIC_REVIEW_FILES,
  NATIVE_DUMP_LATENCY_FIX_FILES,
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
      if (
        scope.diagnosticRetry?.format ===
          "incremental-class-allowance-correction-v2" ||
        scope.diagnosticRetry?.format ===
          "incremental-cached-file-reseed-correction-v1"
      ) {
        assert(options.headers.Authorization.startsWith("Bearer synthetic-"));
        assert.equal(
          u.search,
          scope.diagnosticRetry.format ===
              "incremental-class-allowance-correction-v2"
            ? "?per_page=2"
            : "?per_page=1",
        );
      } else {
        assert.equal(options.headers.Authorization, undefined);
        assert.equal(u.search, "?per_page=1");
      }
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
const action = (f, action = "reconcile") =>
  f.api.execute({ reviewId: f.scope.reviewId, action });
function latencyFixture() {
  const f = fixture(), old = f.scope.diagnosticRetry;
  f.scope.evidenceCommit = f.scope.fixedHead;
  f.scope.diagnosticRetry = {
    format: "native-dump-metadata-latency-correction-v1",
    correctionCommit: f.scope.fixedHead,
    correctionPublishedAtUTC: old.telemetryPublishedAtUTC,
    failureRecordedAtUTC: old.failureRecordedAtUTC,
    previousDeadlineMs: 600000,
    deadlineMs: 900000,
    leaseMs: 1500000,
    cleanupReserveMs: 120000,
    metadataCalls: 2929,
    metadataServerTimeUpperMs: 268,
    firstStdoutAfterMs: 597300,
    failedStdoutBytes: 3456405,
    cause: "per_function_metadata_round_trips",
    evidenceSHA256: "e".repeat(64),
    automaticAttempts: 1,
    timeoutCauseKnown: true,
  };
  Object.assign(f.telemetryComparison, {
    commits: [{
      sha: f.scope.fixedHead,
      parents: [{ sha: f.scope.failedHead }],
    }],
    files: NATIVE_DUMP_LATENCY_FIX_FILES.map((filename) => ({
      filename,
      status: filename.endsWith("/test/native-dump-latency-bound.test.mjs")
        ? "added"
        : "modified",
    })),
  });
  f.bind();
  return f;
}
test("known metadata latency correction uses four exact GETs, preserves money/history and rolls back without a second authorization", async () => {
  const f = latencyFixture(), before = new Map(structuredClone([...f.data]));
  const r = await action(f);
  assert.equal(r.timeoutCauseKnown, true);
  assert.equal(r.diagnosticRetryOnly, false);
  assert.equal(r.cause, "per_function_metadata_round_trips");
  assert.equal(r.deadlineMs, 900000);
  assert.equal(r.automaticAttemptsAuthorized, 1);
  assert.equal(r.captureTriggered, false);
  assert.equal(r.renewalTriggered, false);
  assert.equal(f.requests.length, 4);
  preserved(f, before);
  assert.equal((await action(f)).status, "automatic_failure_already_reviewed");
  const undo = await action(f, "rollback");
  assert.equal(undo.status, "automatic_failure_review_rolled_back");
  assert.deepEqual(
    f.data.get("automatic/pending"),
    before.get("automatic/pending"),
  );
  await assert.rejects(action(f), /replay_rejected/);
});
test("known latency comparison refusal preserves the exact HTTP and stage", async () => {
  const f = latencyFixture(), before = structuredClone([...f.data]);
  f.refuseAt(4, 403);
  await assert.rejects(action(f), (e) => {
    assert.equal(e.githubReadDiagnostic.stage, "deadline_correction_compare");
    assert.equal(e.githubReadDiagnostic.http, 403);
    assert.equal(e.githubReadDiagnostic.ordinal, 4);
    return true;
  });
  assert.deepEqual([...f.data], before);
});
for (
  const [field, value] of [
    ["timeoutCauseKnown", false],
    ["deadlineMs", 1200000],
    ["leaseMs", 1800000],
    ["cleanupReserveMs", 0],
    ["metadataCalls", 0],
    ["metadataServerTimeUpperMs", 50000],
    ["automaticAttempts", 2],
    ["firstStdoutAfterMs", 0],
    ["cause", "unknown"],
    ["evidenceSHA256", "invalid"],
  ]
) {
  test(
    "known latency correction refuses changed evidence: " + field,
    async () => {
      const f = latencyFixture(), before = structuredClone([...f.data]);
      f.scope.diagnosticRetry[field] = value;
      f.bind();
      await assert.rejects(
        action(f),
        /native_latency_correction_evidence_rejected/,
      );
      assert.equal(f.requests.length, 0);
      assert.deepEqual([...f.data], before);
    },
  );
}
for (
  const change of [
    (c) => c.files.push({ filename: "application.mjs", status: "modified" }),
    (c) => {
      c.files[0].status = "removed";
    },
    (c) => {
      c.commits[0].parents[0].sha = "d".repeat(40);
    },
    (c) => {
      c.files[1].filename = c.files[0].filename;
    },
  ]
) {
  test("known latency correction rejects unapproved tree or ancestry", async () => {
    const f = latencyFixture(), before = structuredClone([...f.data]);
    change(f.telemetryComparison);
    await assert.rejects(action(f), /ancestry_or_delta_rejected/);
    assert.deepEqual([...f.data], before);
  });
}
function preserved(f, before) {
  for (const [k, v] of before) {
    if (k !== "automatic/pending") assert.deepEqual(f.data.get(k), v, k);
  }
}

function budgetFixture() {
  const f = latencyFixture(), old = f.scope.diagnosticRetry;
  f.scope.reason = INCREMENTAL_BUDGET_REASON;
  for (
    const key of [
      "active-operation",
      "operation/" + f.scope.operationId,
      "last-attempt",
    ]
  ) {
    const v = f.data.get(key);
    v.reason = INCREMENTAL_BUDGET_REASON;
  }
  f.scope.diagnosticRetry = {
    format: "incremental-class-allowance-correction-v1",
    correctionCommit: f.scope.fixedHead,
    correctionPublishedAtUTC: old.correctionPublishedAtUTC,
    failureRecordedAtUTC: old.failureRecordedAtUTC,
    previousClassB: 128,
    nextClassB: 512,
    operationRemainingClassB: 1024,
    historicalPackCount: 66,
    historicalMinimumWithRestoreClassB: 201,
    nativeDumpBytes: 12241503,
    nativeDumpElapsedMs: 582650,
    nativeDumpCompletedAtUTC: new Date(
      Date.parse(old.failureRecordedAtUTC) - 5000,
    ).toISOString(),
    evidenceSHA256: "f".repeat(64),
    automaticAttempts: 1,
    otherBudgetCriteriaUnconfirmed: true,
  };
  f.telemetryComparison.files = INCREMENTAL_BUDGET_FIX_FILES.map(
    (filename) => ({
      filename,
      status: [
          "/incremental-budget-diagnostic.mjs",
          "/test/incremental-budget-diagnostic.test.mjs",
        ].some((x) => filename.endsWith(x))
        ? "added"
        : "modified",
    }),
  );
  f.bind();
  return f;
}
function cachedSeedFixture() {
  const f = budgetFixture(), p = f.scope.diagnosticRetry;
  f.scope.diagnosticRetry = {
    format: "incremental-cached-file-reseed-correction-v1",
    correctionCommit: f.scope.fixedHead,
    correctionPublishedAtUTC: p.correctionPublishedAtUTC,
    failureRecordedAtUTC: p.failureRecordedAtUTC,
    evidenceSHA256: "e".repeat(64),
    seedReceiptSHA256: "f".repeat(64),
    oldFileRecords: 14928,
    currentFileRecords: 14861,
    removedStorageObjects: 7,
    removedR2Objects: 60,
    addedOrChangedFileRecords: 0,
    seededFilePacks: 41,
    reusedFilePacks: 24,
    totalFilePacks: 65,
    verifiedCurrentFileRecords: 14861,
    seededCipherBytes: 524031849,
    missingFilePacksAfter: 0,
    allSeedRetentionsVerified: true,
    liveFileCatalogMatched: true,
    normalCaptureUploadBytes: 67108864,
    normalCaptureReadBytes: 134217728,
    normalB2ReadBytes: 914358272,
    automaticAttempts: 1,
    preDumpFailureConfirmed: true,
    manualCaptureTriggered: false,
    sourceFileDownloads: 0,
  };
  f.telemetryComparison.files = CACHED_FILE_SEED_FIX_FILES.map((filename) => ({
    filename,
    status: "modified",
  }));
  f.bind();
  return f;
}
test("cached seed proof permits one natural retry with original limits, preserves funds and health, and inverts", async () => {
  const f = cachedSeedFixture(), before = new Map(structuredClone([...f.data]));
  const target = await action(f, "status");
  assert.equal(target.target.cachedFileSeedCorrection, true);
  assert.equal(target.target.normalCaptureLimitsChanged, false);
  const r = await action(f);
  assert.equal(r.cachedFileSeedCorrection, true);
  assert.equal(r.normalCaptureLimitsChanged, false);
  assert.equal(r.seededFilePacks, 41);
  assert.equal(r.sourceFileDownloads, 0);
  assert.equal(r.manualCaptureTriggered, false);
  assert.equal(r.diagnosticRetryOnly, false);
  assert.equal(r.knownAllowanceMismatch, undefined);
  assert.equal(r.nativeDumpCompleted, undefined);
  assert.equal(r.captureTriggered, false);
  preserved(f, before);
  assert.equal(f.requests.length, 4);
  assert.equal((await action(f, "rollback")).phase, "rolled_back");
  assert.deepEqual(
    f.data.get("automatic/pending"),
    before.get("automatic/pending"),
  );
  await assert.rejects(action(f), /replay_rejected/);
});
for (
  const [field, value] of [
    ["normalCaptureUploadBytes", 134217728],
    ["normalCaptureReadBytes", 268435456],
    ["normalB2ReadBytes", 1073741824],
    ["addedOrChangedFileRecords", 1],
    ["currentFileRecords", 14860],
    ["removedR2Objects", 217],
    ["seededFilePacks", 66],
    ["seededFilePacks", 40],
    ["totalFilePacks", 64],
    ["verifiedCurrentFileRecords", 14860],
    ["seededCipherBytes", 536870913],
    ["seededCipherBytes", 0],
    ["missingFilePacksAfter", 1],
    ["allSeedRetentionsVerified", false],
    ["liveFileCatalogMatched", false],
    ["manualCaptureTriggered", true],
    ["sourceFileDownloads", 1],
    ["automaticAttempts", 2],
    ["preDumpFailureConfirmed", false],
  ]
) {
  test(
    "cached seed scope rejects unsupported evidence " + field + "=" + value,
    async () => {
      const f = cachedSeedFixture(), before = structuredClone([...f.data]);
      f.scope.diagnosticRetry[field] = value;
      f.bind();
      await assert.rejects(
        action(f),
        /cached_file_seed_correction_evidence_rejected/,
      );
      assert.equal(f.requests.length, 0);
      assert.deepEqual([...f.data], before);
    },
  );
}
test("cached seed comparison keeps exact three-file delta and authenticated HTTP diagnostics", async () => {
  const f = cachedSeedFixture(), before = structuredClone([...f.data]);
  f.telemetryComparison.files.pop();
  await assert.rejects(action(f), /ancestry_or_delta_rejected/);
  assert.deepEqual([...f.data], before);
  const g = cachedSeedFixture();
  g.refuseAt(4, 403);
  await assert.rejects(action(g), (e) => {
    assert.equal(
      e.githubReadDiagnostic.stage,
      "budget_correction_compare_authenticated",
    );
    assert.equal(e.githubReadDiagnostic.credentialMode, "dedicated_token");
    assert.equal(e.githubReadDiagnostic.http, 403);
    return true;
  });
});
function authenticatedBudgetFixture() {
  const f = budgetFixture();
  f.scope.diagnosticRetry.format = "incremental-class-allowance-correction-v2";
  f.scope.diagnosticRetry.intermediateCommit = "b".repeat(40);
  Object.assign(f.telemetryComparison, {
    ahead_by: 2,
    total_commits: 2,
    commits: [
      { sha: "b".repeat(40), parents: [{ sha: f.scope.failedHead }] },
      { sha: f.scope.fixedHead, parents: [{ sha: "b".repeat(40) }] },
    ],
  });
  f.bind();
  return f;
}
test("authenticated budget proof keeps the exact two-commit ten-file chain and funds, with inversion", async () => {
  const f = authenticatedBudgetFixture(),
    before = new Map(structuredClone([...f.data]));
  const r = await action(f);
  assert.equal(r.knownAllowanceMismatch, true);
  assert.equal(r.captureTriggered, false);
  assert.equal(f.requests.length, 4);
  preserved(f, before);
  assert.equal((await action(f, "rollback")).phase, "rolled_back");
  assert.deepEqual(
    f.data.get("automatic/pending"),
    before.get("automatic/pending"),
  );
});
for (
  const change of [
    (f) => f.telemetryComparison.commits.shift(),
    (f) => f.telemetryComparison.commits.reverse(),
    (f) => f.telemetryComparison.commits[1].parents[0].sha = f.scope.failedHead,
    (f) =>
      f.telemetryComparison.commits[0].parents.push({ sha: "e".repeat(40) }),
    (f) =>
      f.telemetryComparison.files.push({
        filename: "unexpected.mjs",
        status: "modified",
      }),
    (f) => f.telemetryComparison.files.pop(),
    (f) => f.telemetryComparison.ahead_by = 3,
  ]
) {
  test(
    "authenticated budget proof refuses altered ancestry or file delta " +
      String(change),
    async () => {
      const f = authenticatedBudgetFixture(),
        before = structuredClone([...f.data]);
      change(f);
      await assert.rejects(action(f), /ancestry_or_delta_rejected/);
      assert.deepEqual([...f.data], before);
    },
  );
}
for (const http of [401, 403, 404, 429, 500, 302]) {
  test(
    "authenticated compare preserves fixed GET stage and HTTP " + http,
    async () => {
      const f = authenticatedBudgetFixture(),
        before = structuredClone([...f.data]);
      f.refuseAt(4, http);
      await assert.rejects(action(f), (e) => {
        assert.equal(
          e.githubReadDiagnostic.stage,
          "budget_correction_compare_authenticated",
        );
        assert.equal(e.githubReadDiagnostic.credentialMode, "dedicated_token");
        assert.equal(e.githubReadDiagnostic.http, http);
        return true;
      });
      assert.deepEqual([...f.data], before);
    },
  );
}
test("class allowance correction reviews one exact failed intent, preserves uncertainty and all spent funds, with inversion", async () => {
  const f = budgetFixture(), before = new Map(structuredClone([...f.data]));
  const r = await action(f);
  assert.equal(r.knownAllowanceMismatch, true);
  assert.equal(r.otherBudgetCriteriaUnconfirmed, true);
  assert.equal(r.previousClassB, 128);
  assert.equal(r.nextClassB, 512);
  assert.equal(r.nativeDumpCompleted, true);
  assert.equal(r.automaticAttemptsAuthorized, 1);
  assert.equal(r.captureTriggered, false);
  assert.equal(f.requests.length, 4);
  preserved(f, before);
  assert.equal((await action(f)).status, "automatic_failure_already_reviewed");
  assert.equal((await action(f, "rollback")).phase, "rolled_back");
  assert.deepEqual(
    f.data.get("automatic/pending"),
    before.get("automatic/pending"),
  );
  await assert.rejects(action(f), /replay_rejected/);
});
for (
  const [field, value] of [
    ["nextClassB", 1024],
    ["historicalPackCount", 0],
    ["automaticAttempts", 2],
    ["otherBudgetCriteriaUnconfirmed", false],
    ["nativeDumpBytes", 0],
    ["operationRemainingClassB", 200],
  ]
) {
  test("class allowance proof rejects changed evidence " + field, async () => {
    const f = budgetFixture(), before = structuredClone([...f.data]);
    f.scope.diagnosticRetry[field] = value;
    f.bind();
    await assert.rejects(
      action(f),
      /incremental_budget_correction_evidence_rejected/,
    );
    assert.equal(f.requests.length, 0);
    assert.deepEqual([...f.data], before);
  });
}
test("class allowance comparison rejects omitted files and records the precise refused GET", async () => {
  const f = budgetFixture(), before = structuredClone([...f.data]);
  f.telemetryComparison.files.pop();
  await assert.rejects(action(f), /ancestry_or_delta_rejected/);
  assert.deepEqual([...f.data], before);
  const g = budgetFixture();
  g.refuseAt(4, 403);
  await assert.rejects(action(g), (e) => {
    assert.equal(e.githubReadDiagnostic.stage, "budget_correction_compare");
    assert.equal(e.githubReadDiagnostic.http, 403);
    return true;
  });
});

for (
  const [offset, stage] of [
    "failed_run",
    "failed_run_jobs",
    "automation_ref",
    "telemetry_compare",
    "review_compare",
  ].entries()
) {
  for (const http of [401, 403, 404, 429, 500, 503, 302]) {
    test(
      "diagnostic preserves exact GitHub stage " + stage + " HTTP " + http +
        " before transaction",
      async () => {
        const f = fixture(), before = structuredClone([...f.data]);
        f.refuseAt(offset + 1, http);
        await assert.rejects(action(f), (e) => {
          assert.equal(e.safeCode, "automatic_review_github_read_refused");
          assert.deepEqual(e.githubReadDiagnostic, {
            version: 1,
            method: "GET",
            stage,
            ordinal: offset + 1,
            credentialMode: offset < 3
              ? "dedicated_token"
              : "public_unauthenticated",
            http,
            kind: "http_refused",
          });
          assert(!JSON.stringify(e).includes("private-"));
          return true;
        });
        assert.equal(f.requests.length, offset + 1);
        assert.deepEqual([...f.data], before);
        assert.equal(f.writes.length, 0);
      },
    );
  }
  for (const mode of ["transport", "redirected"]) {
    test("diagnostic bounds " + mode + " failure at " + stage, async () => {
      const f = fixture(), before = structuredClone([...f.data]);
      f.refuseAt(offset + 1, null, { [mode]: true });
      await assert.rejects(action(f), (e) => {
        assert.equal(e.githubReadDiagnostic.stage, stage);
        assert.equal(e.githubReadDiagnostic.ordinal, offset + 1);
        assert.equal(
          e.githubReadDiagnostic.http,
          mode === "transport" ? null : 200,
        );
        assert.equal(
          e.githubReadDiagnostic.kind,
          mode === "transport" ? "transport_failed" : "redirect_refused",
        );
        assert(!JSON.stringify(e).includes("private-"));
        return true;
      });
      assert.equal(f.requests.length, offset + 1);
      assert.deepEqual([...f.data], before);
    });
  }
}

test("diagnostic target status has no provider IO, audit or claimed fix", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  const r = await action(f, "status");
  assert.equal(r.target.failedLeaseMatched, true);
  assert.equal(r.target.pendingMatched, true);
  assert.equal(r.target.timeoutCauseKnown, false);
  assert.equal(r.target.diagnosticRetryPreviouslyAuthorized, false);
  assert.equal(f.requests.length, 0);
  assert.deepEqual([...f.data], before);
});
test("one diagnostic review preserves source use, failed evidence, all money and counters", async () => {
  const f = fixture(), before = new Map(structuredClone([...f.data]));
  const r = await action(f);
  assert.equal(r.status, "automatic_failure_reviewed_retry_not_dispatched");
  assert.equal(r.diagnosticRetryOnly, true);
  assert.equal(r.timeoutCauseKnown, false);
  assert.equal(r.automaticAttemptsAuthorized, 1);
  assert.equal(r.captureTriggered, false);
  assert.equal(r.renewalTriggered, false);
  assert.equal(r.sourceRequests, 23);
  assert.equal(r.maxSourceRequests, 1024);
  assert.equal(f.requests.length, 5);
  assert.equal(f.data.has("automatic/pending"), false);
  preserved(f, before);
  assert.deepEqual(
    new Set(f.writes),
    new Set([
      "automatic/reconciliation/" + f.scope.reviewId,
      "automatic/reconciliation-by-intent/" + f.scope.dispatchId,
      "automatic/native-diagnostic-retry/" + f.scope.operationId,
      "automatic/pending",
    ]),
  );
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.AUTOMATIC_DISPATCH_ENABLED, "false");
  const receipt = await action(f, "status");
  assert.equal(receipt.found, true);
  assert.equal(receipt.timeoutCauseKnown, false);
  assert.equal(f.requests.length, 5);
});
test("rollback restores only original pending and leaves its one-retry index consumed", async () => {
  const f = fixture(), before = new Map(structuredClone([...f.data]));
  await action(f);
  const r = await action(f, "rollback");
  assert.equal(r.phase, "rolled_back");
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v, k);
  assert.equal(
    f.data.get("automatic/native-diagnostic-retry/" + f.scope.operationId),
    f.scope.reviewId,
  );
  assert.equal(f.requests.length, 5);
  await assert.rejects(action(f), /native_diagnostic_replay_rejected/);
  f.scope.reviewId = "33333333-3333-4333-8333-333333333333";
  f.bind();
  await assert.rejects(action(f), /native_diagnostic_retry_already_authorized/);
});
test("repeated and concurrent review cannot release a later intent", async () => {
  const f = fixture();
  const both = await Promise.all([action(f), action(f)]);
  assert(both.some((r) => r.status === "automatic_failure_already_reviewed"));
  const auditWrites = f.writes.length;
  f.data.set("automatic/pending", { newer: true });
  await action(f);
  assert.equal(f.writes.length, auditWrites);
  assert.deepEqual(f.data.get("automatic/pending"), { newer: true });
});
for (
  const [name, edit] of [
    ["missing proof", (f) => delete f.scope.diagnosticRetry],
    ["extra proof", (f) => f.scope.diagnosticRetry.extra = true],
    ["timeout raised", (f) => f.scope.diagnosticRetry.deadlineMs = 1200000],
    [
      "known cause claimed",
      (f) => f.scope.diagnosticRetry.timeoutCauseKnown = true,
    ],
    ["multiple retries", (f) => f.scope.diagnosticRetry.automaticAttempts = 2],
    ["logging expanded", (f) => f.scope.diagnosticRetry.maxEvents = 1000],
    [
      "wrong telemetry head",
      (f) => f.scope.diagnosticRetry.telemetryCommit = "e".repeat(40),
    ],
    [
      "proof predates failure",
      (f) =>
        f.scope.diagnosticRetry.telemetryPublishedAtUTC = new Date(1)
          .toISOString(),
    ],
    ["unknown reason", (f) => f.scope.reason = "native_unknown"],
    ["capture on", (f) => f.env.CAPTURE_ENABLED = "true"],
    ["dispatch on", (f) => f.env.AUTOMATIC_DISPATCH_ENABLED = "true"],
    ["renewal on", (f) => f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true"],
    ["validation on", (f) => f.env.CAPACITY_VALIDATION_ENABLED = "true"],
    [
      "validation closure absent",
      (f) => delete f.env.CAPACITY_VALIDATION_ENABLED,
    ],
  ]
) {
  test("diagnostic scope rejects " + name + " before provider IO", async () => {
    const f = fixture();
    edit(f);
    f.bind();
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f));
    assert.equal(f.requests.length, 0);
    assert.deepEqual([...f.data], before);
  });
}
for (
  const [name, edit] of [
    ["wrong failed head", (f) => f.run.head_sha = "e".repeat(40)],
    ["repeated job run", (f) => f.run.run_attempt = 2],
    ["run successful", (f) => f.run.conclusion = "success"],
    ["missing cleanup", (f) => f.job.steps[4].conclusion = "failure"],
    ["tests failed", (f) => f.job.steps[0].conclusion = "skipped"],
    ["native step order", (f) => f.job.steps[1].number = 5],
    ["branch drift", (f) => f.ref.object.sha = "e".repeat(40)],
    ["telemetry not direct child", (f) => f.telemetryComparison.ahead_by = 2],
    [
      "telemetry unexpected file",
      (f) =>
        f.telemetryComparison.files[0].filename =
          ".github/workflows/production-recurring.yml",
    ],
    [
      "telemetry deleted file",
      (f) => f.telemetryComparison.files[0].status = "removed",
    ],
    [
      "telemetry parent wrong",
      (f) => f.telemetryComparison.commits[0].parents[0].sha = "e".repeat(40),
    ],
    ["review not ancestor", (f) => f.comparison.status = "diverged"],
    [
      "review extra file",
      (f) =>
        f.comparison.files.push({ filename: "other.mjs", status: "added" }),
    ],
    [
      "review changed timeout module",
      (f) =>
        f.comparison.files[1].filename =
          "scripts/backup/production-candidate/native.mjs",
    ],
    [
      "review multi-parent",
      (f) => f.comparison.commits[0].parents.push({ sha: "e".repeat(40) }),
    ],
  ]
) {
  test(
    "diagnostic provider rejects " + name + " without mutation",
    async () => {
      const f = fixture();
      edit(f);
      const before = structuredClone([...f.data]);
      await assert.rejects(action(f));
      assert.deepEqual([...f.data], before);
    },
  );
}
for (
  const [name, edit] of [
    ["active lease", (f) => f.data.get("active-operation").phase = "active"],
    ["other failure", (f) => {
      f.data.get("active-operation").reason = "other";
      f.data.get("operation/" + f.scope.operationId).reason = "other";
    }],
    ["changed timestamp", (f) => f.data.get("last-attempt").at++],
    [
      "inconsistent lease",
      (f) => f.data.get("active-operation").sourceRequests++,
    ],
    ["changed pending", (f) => f.data.get("automatic/pending").runId = "999"],
    [
      "intent mismatch",
      (f) =>
        f.data.get("automatic/intent/" + f.scope.dispatchId).phase = "accepted",
    ],
    ["no counter", (f) => f.data.delete("automatic/count/2026-12")],
    ["new success", (f) =>
      f.data.set("success-health", {
        operationId: "new",
        completedAt: "2027-01-01T00:00:00Z",
      })],
    ["retry already indexed", (f) =>
      f.data.set(
        "automatic/native-diagnostic-retry/" + f.scope.operationId,
        "another-review",
      )],
  ]
) {
  test("diagnostic durable guard rejects " + name, async () => {
    const f = fixture();
    edit(f);
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f));
    assert.deepEqual([...f.data], before);
  });
}
test("window expiry, scope replacement and state races are checked inside the atom", async () => {
  for (const mode of ["expire", "scope", "counter"]) {
    const f = fixture();
    if (mode === "expire") f.expireDuringRead();
    else if (mode === "scope") {
      f.race(() => {
        f.scope.reviewId = "33333333-3333-4333-8333-333333333333";
        f.bind();
      });
    } else f.race(() => f.data.set("automatic/count/2026-12", 0));
    await assert.rejects(action(f));
    assert.equal(f.writes.length, 0);
  }
});
test("partial storage write rolls back all audit and index mutations", async () => {
  const f = fixture();
  f.storageFailure();
  const before = structuredClone([...f.data]);
  await assert.rejects(action(f));
  assert.deepEqual([...f.data], before);
});
for (
  const [name, edit] of [
    [
      "renewal counter changed",
      (f) => f.data.set("automatic-renewal/count/2026-12", 1),
    ],
    [
      "renewal in progress",
      (f) => f.data.set("automatic-renewal/active", "new-renewal"),
    ],
    ["new intent", (f) => f.data.set("automatic/pending", { newIntent: true })],
    ["new capture counter", (f) => f.data.set("automatic/count/2026-12", 4)],
  ]
) {
  test("rollback refuses " + name + " and keeps audit/history", async () => {
    const f = fixture();
    await action(f);
    edit(f);
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f, "rollback"));
    assert.deepEqual([...f.data], before);
  });
}
test("provider refuses HTTP errors, oversized bodies and invalid JSON before any audit", async () => {
  for (const mode of ["http", "size", "json"]) {
    const f = fixture();
    if (mode === "http") f.http(403);
    else if (mode === "size") f.oversized();
    else f.invalidJson();
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f));
    assert.deepEqual([...f.data], before);
  }
});
test("evidence cannot be substituted on replay or rollback", async () => {
  const f = fixture();
  await action(f);
  f.scope.diagnosticRetry.telemetryPublishedAtUTC = new Date(
    Date.parse(f.scope.diagnosticRetry.telemetryPublishedAtUTC) + 1,
  ).toISOString();
  f.bind();
  const before = structuredClone([...f.data]);
  await assert.rejects(action(f));
  await assert.rejects(action(f, "rollback"));
  assert.deepEqual([...f.data], before);
});

test("natural dispatch retains other admission gates and a later failure latches again", async () => {
  const f = fixture();
  const dispatch = createAutomaticDispatch(f.storage, {
    now: () => Date.parse("2026-12-10T10:00:00Z"),
    initialDatabaseCapturedAt: "2026-11-28T11:00:00Z",
  });
  assert.equal(
    (await dispatch.inspectForRenewal()).status,
    "automatic_dispatch_requires_reconciliation",
  );
  await action(f);
  const after = await dispatch.inspectForRenewal();
  assert.notEqual(after.status, "automatic_dispatch_requires_reconciliation");
  // This fixture lacks a complete current admission: reviewing the failure must
  // not manufacture one or create a dispatch intent.
  assert.equal(after.execute, false);
  assert.equal(f.data.has("automatic/pending"), false);
  const next = {
    operationId: "gha-124-1-capture",
    phase: "failed",
    reason: "native_dump_deadline",
  };
  f.data.set("active-operation", structuredClone(next));
  f.data.set("operation/" + next.operationId, structuredClone(next));
  f.data.set("automatic/pending", {
    operationId: next.operationId,
    phase: "claimed",
  });
  assert.equal(
    (await dispatch.inspectForRenewal()).status,
    "automatic_dispatch_requires_reconciliation",
  );
  const before = structuredClone([...f.data]);
  assert.equal((await action(f)).status, "automatic_failure_already_reviewed");
  assert.deepEqual([...f.data], before);
});
