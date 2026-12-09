// Synthetic provider/storage doubles only; never contact a real service.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  automaticFailureReviewScope,
  createAutomaticFailureReview,
} from "../automatic-failure-review.mjs";
import {
  DATABASE_CONTEXT_FAILURE,
  DATABASE_CONTEXT_REVIEW_FILES,
} from "../database-context-failure-review.mjs";

function fixture() {
  let at = Date.parse("2026-12-09T12:00:00Z"),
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
    reason: DATABASE_CONTEXT_FAILURE,
    fromUTC: new Date(at - 1000).toISOString(),
    untilUTC: new Date(at + 20 * 60000).toISOString(),
    packagingFix: {
      format: "database-context-separate-review-v1",
      recordId: "database",
      dumpProfile: "legacy-v1",
      contextStorage: "separate-v1",
      commit: "b".repeat(40),
      headerLimitBytes: 1048576,
      measuredMinimumHeaderBytes: 1287691,
      contextLimitBytes: 16777216,
      compatibleReaderCodeSHA256: "d".repeat(64),
      offlineCustodyConfirmed: true,
      failedAtUTC: new Date(failedAt).toISOString(),
      measuredAtUTC: new Date(failedAt + 60000).toISOString(),
      deployedAtUTC: new Date(failedAt + 120000).toISOString(),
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
    maxSourceRequests: 4096,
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
    base_commit: { sha: scope.packagingFix.commit },
    merge_base_commit: { sha: scope.packagingFix.commit },
    commits: [{ sha: scope.fixedHead }],
    files: DATABASE_CONTEXT_REVIEW_FILES.map((filename) => ({
      filename,
      status: filename.endsWith("/automatic-failure-review.mjs")
        ? "modified"
        : "added",
    })),
  };
  const ref = { object: { sha: scope.fixedHead } }, requests = [];
  let status = 200, badJson = false, huge = false, race;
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
    if (badJson) return new Response("not-json", { status });
    if (huge) return new Response("x".repeat(131073));
    return Response.json(
      u.pathname.endsWith("/jobs")
        ? { total_count: 1, jobs: [job] }
        : u.pathname.endsWith("/automation")
        ? ref
        : u.pathname.includes("/compare/")
        ? comparison
        : run,
      { status },
    );
  };
  return {
    scope,
    env,
    data,
    writes,
    requests,
    run,
    job,
    comparison,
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
function preserved(f, before) {
  for (const [k, v] of before) {
    if (k !== "automatic/pending") assert.deepEqual(f.data.get(k), v, k);
  }
}

test("context review status shows source counts without provider IO, writes or pretending zero reads", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  const r = await action(f, "status");
  assert.equal(r.target.failedLeaseMatched, true);
  assert.equal(r.target.sourceRequests, 23);
  assert.equal(r.target.maxSourceRequests, 4096);
  assert.equal(r.target.stateChanged, false);
  assert.equal(f.requests.length, 0);
  assert.deepEqual([...f.data], before);
});
test("context review preserves failed lease, source use, money, health and counters and stays closed", async () => {
  const f = fixture(), before = new Map(structuredClone([...f.data]));
  const r = await action(f);
  assert.equal(r.status, "automatic_failure_reviewed_retry_not_dispatched");
  assert.equal(r.sourceRequests, 23);
  assert.equal(r.captureTriggered, false);
  assert.equal(r.renewalTriggered, false);
  assert.equal(f.requests.length, 4);
  assert.equal(f.data.has("automatic/pending"), false);
  preserved(f, before);
  assert.deepEqual(
    new Set(f.writes),
    new Set([
      "automatic/reconciliation/" + f.scope.reviewId,
      "automatic/reconciliation-by-intent/" + f.scope.dispatchId,
      "automatic/pending",
    ]),
  );
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.CAPACITY_VALIDATION_ENABLED, "false");
});
test("context rollback restores exactly the latch without refund, counter rewind or another GET", async () => {
  const f = fixture(), before = new Map(structuredClone([...f.data]));
  await action(f);
  const r = await action(f, "rollback");
  assert.equal(r.phase, "rolled_back");
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v, k);
  assert.equal(f.requests.length, 4);
  await assert.rejects(action(f), /database_context_review_replay_rejected/);
});
test("duplicate and concurrent context review do not unlatch a later intent or duplicate the audit", async () => {
  const f = fixture();
  const both = await Promise.all([action(f), action(f)]);
  assert(both.some((r) => r.status === "automatic_failure_already_reviewed"));
  f.data.set("automatic/pending", { dispatchId: "later" });
  const before = structuredClone([...f.data]);
  await action(f);
  assert.deepEqual([...f.data], before);
});
for (
  const [name, edit] of [
    ["capture enabled", (f) => f.env.CAPTURE_ENABLED = "true"],
    ["dispatch enabled", (f) => f.env.AUTOMATIC_DISPATCH_ENABLED = "true"],
    [
      "renewal enabled",
      (f) => f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true",
    ],
    ["capacity enabled", (f) => f.env.CAPACITY_VALIDATION_ENABLED = "true"],
    [
      "missing capacity closure",
      (f) => delete f.env.CAPACITY_VALIDATION_ENABLED,
    ],
    ["missing proof", (f) => delete f.scope.packagingFix],
    ["unknown proof field", (f) => f.scope.packagingFix.extra = true],
    ["other record", (f) => f.scope.packagingFix.recordId = "file"],
    [
      "restricted profile",
      (f) => f.scope.packagingFix.dumpProfile = "restricted-v1",
    ],
    [
      "wrong storage format",
      (f) => f.scope.packagingFix.contextStorage = "inline",
    ],
    ["raised header cap", (f) => f.scope.packagingFix.headerLimitBytes *= 2],
    [
      "header fits already",
      (f) => f.scope.packagingFix.measuredMinimumHeaderBytes = 1048576,
    ],
    ["raised context cap", (f) => f.scope.packagingFix.contextLimitBytes *= 2],
    [
      "reader absent",
      (f) => f.scope.packagingFix.compatibleReaderCodeSHA256 = "",
    ],
    [
      "offline custody absent",
      (f) => f.scope.packagingFix.offlineCustodyConfirmed = false,
    ],
    ["wrong evidence commit", (f) => f.scope.evidenceCommit = "e".repeat(40)],
    [
      "fix before failure",
      (f) => f.scope.packagingFix.deployedAtUTC = new Date(1).toISOString(),
    ],
  ]
) {
  test("context scope rejects " + name + " before provider IO", async () => {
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
    ["other failed head", (f) => f.run.head_sha = "e".repeat(40)],
    ["second run attempt", (f) => f.run.run_attempt = 2],
    ["run succeeded", (f) => f.run.conclusion = "success"],
    ["cleanup absent", (f) => f.job.steps[4].conclusion = "failure"],
    ["tests did not pass", (f) => f.job.steps[0].conclusion = "skipped"],
    ["step order changed", (f) => f.job.steps[1].number = 5],
    ["branch drift", (f) => f.ref.object.sha = "e".repeat(40)],
    ["fix not ancestor", (f) => f.comparison.status = "diverged"],
    [
      "wrong merge base",
      (f) => f.comparison.merge_base_commit.sha = "e".repeat(40),
    ],
    ["extra commit", (f) => f.comparison.ahead_by = 2],
    [
      "writer touched again",
      (f) =>
        f.comparison.files[1].filename =
          "scripts/backup/production-candidate/incremental.mjs",
    ],
    ["reader deleted", (f) => f.comparison.files[2].status = "removed"],
  ]
) {
  test("context provider rejects " + name + " without mutation", async () => {
    const f = fixture();
    edit(f);
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f));
    assert.deepEqual([...f.data], before);
  });
}
for (
  const [name, edit] of [
    ["active capture", (f) => f.data.get("active-operation").phase = "active"],
    [
      "different durable reason",
      (f) =>
        f.data.get("operation/" + f.scope.operationId).reason =
          "another_failure",
    ],
    [
      "mismatched source counts",
      (f) => f.data.get("active-operation").sourceRequests++,
    ],
    ["source counter over limit", (f) => {
      f.data.get("active-operation").sourceRequests = 4097;
      f.data.get("operation/" + f.scope.operationId).sourceRequests = 4097;
    }],
    ["changed failure timestamp", (f) => f.data.get("last-attempt").at++],
    [
      "another pending run",
      (f) => f.data.get("automatic/pending").runId = "999",
    ],
    ["missing monthly count", (f) => f.data.delete("automatic/count/2026-12")],
    [
      "later success",
      (f) => f.data.get("success-health").completedAt = "2026-12-09T12:00:00Z",
    ],
  ]
) {
  test(
    "context transaction rejects " + name + " and preserves all state",
    async () => {
      const f = fixture();
      edit(f);
      const before = structuredClone([...f.data]);
      await assert.rejects(action(f));
      assert.deepEqual([...f.data], before);
    },
  );
}
test("context provider window expiry and concurrent state changes are rechecked inside transaction", async () => {
  for (const mode of ["expiry", "race"]) {
    const f = fixture();
    if (mode === "expiry") f.expireDuringRead();
    else f.race(() => f.data.set("automatic/pending", { dispatchId: "later" }));
    await assert.rejects(action(f));
    assert.equal(f.writes.length, 0);
    assert.equal(
      f.data.get("operation/" + f.scope.operationId).phase,
      "failed",
    );
  }
});
test("context storage failure rolls back every write in the atom", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  f.storageFailure();
  await assert.rejects(action(f));
  assert.deepEqual([...f.data], before);
  assert.equal(f.writes.length, 0);
});
for (
  const [name, change] of [
    [
      "new pending",
      (f) => f.data.set("automatic/pending", { dispatchId: "later" }),
    ],
    ["counter advanced", (f) => f.data.set("automatic/count/2026-12", 4)],
    ["budget changed in lease", (f) => {
      f.data.get("active-operation").budget.projectedUpperMicroUSD++;
      f.data.get("operation/" + f.scope.operationId).budget
        .projectedUpperMicroUSD++;
    }],
    ["health changed", (f) => f.data.get("success-health").newer = true],
    [
      "intent changed",
      (f) => f.data.get("automatic/intent/" + f.scope.dispatchId).runId = "999",
    ],
  ]
) {
  test(
    "context rollback refuses " + name + " without overwriting newer state",
    async () => {
      const f = fixture();
      await action(f);
      change(f);
      const before = structuredClone([...f.data]);
      await assert.rejects(action(f, "rollback"));
      assert.deepEqual([...f.data], before);
    },
  );
}
test("context evidence cannot be relabeled on idempotent replay or rollback", async () => {
  const f = fixture();
  await action(f);
  f.scope.packagingFix.compatibleReaderCodeSHA256 = "e".repeat(64);
  f.bind();
  const before = structuredClone([...f.data]);
  await assert.rejects(action(f));
  await assert.rejects(action(f, "rollback"));
  assert.deepEqual([...f.data], before);
});
test("context refuses HTTP, invalid JSON and oversized response before an audit", async () => {
  for (const mode of ["http", "json", "size"]) {
    const f = fixture();
    if (mode === "http") f.http(403);
    else if (mode === "json") f.invalidJson();
    else f.oversized();
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f));
    assert.deepEqual([...f.data], before);
  }
});
test("zero source requests is also valid when both preserved lease copies agree", async () => {
  const f = fixture();
  for (const k of ["active-operation", "operation/" + f.scope.operationId]) {
    f.data.get(k).sourceRequests = 0;
  }
  const r = await action(f);
  assert.equal(r.sourceRequests, 0);
  assert.equal(r.priorSourceUsagePreserved, true);
});
test("new reason cannot become an unrestricted review for unknown failure or missing proof", () => {
  const f = fixture();
  f.scope.reason = "batch_unknown";
  f.bind();
  assert.throws(() => automaticFailureReviewScope(f.env));
});
