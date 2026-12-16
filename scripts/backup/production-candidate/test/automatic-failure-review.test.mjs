// Async doubles preserve the storage/provider promise boundary.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import {
  automaticFailureReviewScope,
  automaticFailureReviewStatus,
  createAutomaticFailureReview,
} from "../automatic-failure-review.mjs";
import { createAutomaticDispatch } from "../automatic-dispatch.mjs";

function setup({ native = false, catalog = false } = {}) {
  let at = Date.parse("2026-12-04T21:00:00Z");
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
    fixedHead: "b".repeat(40),
    evidenceCommit: "c".repeat(40),
    reason: native
      ? "production_native_capability_drift"
      : "account_partition_policy_required",
    fromUTC: new Date(at - 1000).toISOString(),
    untilUTC: new Date(at + 20 * 60000).toISOString(),
  };
  if (native) {
    scope.evidenceCommit = scope.fixedHead;
    scope.configurationFix = {
      format: "native-profile-reduction-v1",
      secretName: "PRODUCTION_BACKUP_INPUT",
      environment: "backup-production",
      updatedAtUTC: new Date(at - 30000).toISOString(),
      beforeCount: 14,
      afterCount: 12,
      removedDefiners: [
        "public.get_rum_dashboard_stats()",
        "public.td_sync_reports_after_establishment_moderation()",
      ],
    };
  }
  const env = {
    AUTOMATIC_FAILURE_REVIEW_ENABLED: "true",
    AUTOMATIC_FAILURE_REVIEW_JSON: JSON.stringify(scope),
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
    BACKUP_REPOSITORY: scope.repository,
    PROJECT_REF: scope.projectRef,
    GITHUB_DISPATCH_TOKEN: "synthetic-only-dispatch-token",
    GITHUB_DISPATCH_EXPIRES_AT: new Date(at + 86400000).toISOString(),
  };
  const pending = {
    dispatchId: scope.dispatchId,
    createdAt: at - 60000,
    phase: "claimed",
    operationId: scope.operationId,
    runId: scope.runId,
  };
  const operation = {
    operationId: scope.operationId,
    projectRef: scope.projectRef,
    repository: scope.repository,
    phase: "failed",
    reason: scope.reason,
    sourceRequests: 0,
    startedAt: at - 59000,
    expiresAt: at + 60000,
    budget: { forecastMicroUSD: 235000 },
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
      at: at - 58000,
    }],
    ["success-health", {
      completedAt: new Date(at - 86400000).toISOString(),
      databaseCapturedAt: new Date(at - 86400000).toISOString(),
      operationId: "old-complete",
    }],
    ["automatic/count/2026-12", 1],
    ["monthly-backup-budget/2026-12", {
      version: 2,
      month: "2026-12",
      observedSpendUpperMicroUSD: 1000000,
      reservedMicroUSD: 607731,
      reservationCount: 8,
    }],
    ["monthly-backup-admission/2026-12", {
      version: 1,
      month: "2026-12",
      validUntilUTC: "2027-01-01T00:00:00Z",
    }],
    ["monthly-reservation/failed-capture", {
      forecastMicroUSD: 235000,
      retained: true,
    }],
  ]);
  let tail = Promise.resolve(), failWrite = false, inTransaction = false;
  const storage = {
    get: async (k) => structuredClone(data.get(k)),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        inTransaction = true;
        try {
          const result = await fn({
            get: async (k) => structuredClone(copy.get(k)),
            put: async (k, v) => {
              if (failWrite && k.includes("by-intent")) {
                throw Error("synthetic_storage_fault");
              }
              copy.set(k, structuredClone(v));
            },
            delete: async (k) => copy.delete(k),
          });
          data.clear();
          for (const row of copy) data.set(...row);
          return result;
        } finally {
          inTransaction = false;
        }
      });
      tail = p.catch(() => {});
      return p;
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
    updated_at: new Date(at - 55000).toISOString(),
  };
  const jobs = {
    total_count: 1,
    jobs: [{
      id: 789,
      name: "capture",
      status: "completed",
      conclusion: "failure",
      steps: [{
        name: "Claim one coordinator intent and capture",
        conclusion: "failure",
      }, {
        name: "Remove private inputs and backup clients",
        conclusion: "success",
      }],
    }],
  };
  const ref = { object: { sha: scope.fixedHead } }, requests = [];
  if (catalog) {
    scope.reason = "source_catalog_changed";
    scope.catalogReview = {format: "source-catalog-diagnostic-retry-v1", observedKey: "monitor:xfinder-health",
      sourceChangeUTC: new Date(at - 58500).toISOString(), observedAtUTC: new Date(at - 2000).toISOString(), maxAutomaticRetries: 1};
    env.CAPACITY_VALIDATION_ENABLED = "false";
    env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(scope);
    for (const key of ["active-operation", "operation/" + scope.operationId]) Object.assign(data.get(key), {reason: scope.reason, sourceRequests: 12, maxSourceRequests: 100});
    data.get("last-attempt").reason = scope.reason;
    jobs.jobs[0].steps = ["Run npm test", "Prepare pinned read-only native client", "Prepare protected inputs", "Claim one coordinator intent and capture", "Remove private inputs and backup clients"]
      .map((name,i) => ({name,number:i+1,conclusion:i===3?"failure":"success"}));
  }
  const fetcher = async (url, options) => {
    assert.equal(inTransaction, false);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    const u = new URL(url);
    assert.equal(u.origin, "https://api.github.com");
    assert(u.pathname.startsWith("/repos/" + scope.repository + "/"));
    requests.push(u.pathname);
    return Response.json(
      u.pathname.endsWith("/jobs")
        ? jobs
        : u.pathname.endsWith("/automation")
        ? ref
        : run,
    );
  };
  return {
    data,
    storage,
    env,
    scope,
    run,
    jobs,
    ref,
    requests,
    review: createAutomaticFailureReview(storage, env, {
      fetcher,
      now: () => at,
    }),
    now: () => at,
    advance: (ms) => at += ms,
    failWrite: () => failWrite = true,
  };
}
const input = (f, action = "reconcile") => ({
  reviewId: f.scope.reviewId,
  action,
});
test("catalog review retains every failed lease, budget, counter and health record; replay cannot unlatch a later intent", async () => {
  const f=setup({catalog:true}), before=new Map(structuredClone([...f.data]));
  const result=await f.review.execute(input(f));
  assert.equal(result.catalogDiagnosticRetryReviewed,true);
  assert.equal(result.captureTriggered,false);
  assert.equal(result.maximumAdditionalAutomaticAttempts,1);
  preserved(f,before);
  f.data.set("automatic/pending",{dispatchId:"later"});
  const after=structuredClone([...f.data]);
  assert.equal((await f.review.execute(input(f))).status,"automatic_failure_already_reviewed");
  assert.deepEqual([...f.data],after);
});
for (const [name, mutate] of [
  ["unmatched active lease",f=>f.data.get("active-operation").sourceRequests++],
  ["unbounded source count",f=>{for(const k of ["active-operation","operation/"+f.scope.operationId])f.data.get(k).sourceRequests=101}],
  ["different recorded failure",f=>f.data.get("last-attempt").reason="other_failure"],
  ["source change before operation",f=>f.scope.catalogReview.sourceChangeUTC=new Date(f.now()-60000).toISOString()],
  ["unreviewed retry count",f=>f.scope.catalogReview.maxAutomaticRetries=2],
  ["observation predates job",f=>f.scope.catalogReview.observedAtUTC=new Date(f.now()-57000).toISOString()],
  ["failed cleanup",f=>f.jobs.jobs[0].steps[4].conclusion="failure"],
  ["capacity validation open",f=>f.env.CAPACITY_VALIDATION_ENABLED="true"],
]) test(`catalog review rejects ${name} without mutation`,async()=>{
  const f=setup({catalog:true});mutate(f);f.env.AUTOMATIC_FAILURE_REVIEW_JSON=JSON.stringify(f.scope);
  const before=structuredClone([...f.data]);await assert.rejects(f.review.execute(input(f)));assert.deepEqual([...f.data],before);
});
test("status exposes only scoped readiness and performs no provider IO", async () => {
  const f = setup(), before = structuredClone([...f.data]);
  const result = await f.review.execute(input(f, "status"));
  assert.equal(result.target.pendingMatched, true);
  assert.equal(result.target.noSourceRequests, true);
  assert.equal(result.target.providerVerificationRequired, true);
  assert.equal(f.requests.length, 0);
  assert.deepEqual([...f.data], before);
  f.env.AUTOMATIC_FAILURE_REVIEW_ENABLED = "false";
  assert.equal((await f.review.execute(input(f, "status"))).target, undefined);
});
for (const field of ["evidenceCommit", "fixedHead"]) {
  test(`rollback refuses changed ${field}`, async () => {
    const f = setup();
    await f.review.execute(input(f));
    f.scope[field] = "d".repeat(40);
    f.env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(f.scope);
    const before = structuredClone([...f.data]);
    await assert.rejects(f.review.execute(input(f, "rollback")));
    assert.deepEqual([...f.data], before);
  });
}
test("invalid failure timestamp is rejected without mutation", async () => {
  const f = setup();
  f.data.get("last-attempt").at = "invalid";
  const before = structuredClone([...f.data]);
  await assert.rejects(f.review.execute(input(f)));
  assert.deepEqual([...f.data], before);
});
function preserved(f, before) {
  for (const [key, value] of before) {
    if (key !== "automatic/pending") {
      assert.deepEqual(f.data.get(key), value, key);
    }
  }
}

test("review archives only the matched failed intent and preserves budget, failure, health and count", async () => {
  const f = setup(), before = new Map(structuredClone([...f.data]));
  const automatic = createAutomaticDispatch(f.storage, { now: f.now });
  assert.equal(
    (await automatic.inspectForRenewal()).status,
    "automatic_dispatch_requires_reconciliation",
  );
  const result = await f.review.execute(input(f));
  assert.equal(
    result.status,
    "automatic_failure_reviewed_retry_not_dispatched",
  );
  assert.equal(result.captureTriggered, false);
  assert.equal(f.requests.length, 3);
  assert.equal(f.data.has("automatic/pending"), false);
  preserved(f, before);
  assert.equal(
    (await automatic.inspectForRenewal()).status,
    "automatic_capacity_renewal_due",
  );
  assert.equal(
    f.data.get("automatic/reconciliation/" + f.scope.reviewId).pending
      .dispatchId,
    f.scope.dispatchId,
  );
});

test("status is read-only with review disabled and defaults remain closed", async () => {
  const f = setup();
  f.env.AUTOMATIC_FAILURE_REVIEW_ENABLED = "false";
  assert.deepEqual(automaticFailureReviewStatus(f.env, f.now()), {
    enabled: false,
  });
  const before = new Map(structuredClone([...f.data]));
  const r = await f.review.execute(input(f, "status"));
  assert.equal(r.found, false);
  assert.deepEqual(f.data, before);
  assert.equal(f.requests.length, 0);
  await assert.rejects(f.review.execute(input(f)), {
    safeCode: "automatic_review_disabled",
  });
});

test("repeated successful review is idempotent and cannot remove a later pending intent", async () => {
  const f = setup();
  await f.review.execute(input(f));
  f.data.set("automatic/pending", { dispatchId: "later-intent" });
  const before = new Map(structuredClone([...f.data]));
  assert.equal(
    (await f.review.execute(input(f))).status,
    "automatic_failure_already_reviewed",
  );
  assert.deepEqual(f.data, before);
});

test("rollback restores the old latch but never changes the failed operation or ledger", async () => {
  const f = setup(), before = new Map(structuredClone([...f.data]));
  await f.review.execute(input(f));
  const r = await f.review.execute(input(f, "rollback"));
  assert.equal(r.status, "automatic_failure_review_rolled_back");
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v, k);
  assert.equal(
    f.data.get("automatic/reconciliation/" + f.scope.reviewId).phase,
    "rolled_back",
  );
  assert.equal(f.requests.length, 3);
  await assert.rejects(f.review.execute(input(f)), {
    safeCode: "automatic_review_already_rolled_back",
  });
});

for (
  const [name, edit] of [
    ["capture open", (f) => f.env.CAPTURE_ENABLED = "true"],
    ["dispatch open", (f) => f.env.AUTOMATIC_DISPATCH_ENABLED = "true"],
    ["renewal open", (f) => f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true"],
    ["expired", (f) => f.advance(21 * 60000)],
    [
      "wrong review",
      (f) => f.scope.reviewId = "33333333-3333-4333-8333-333333333333",
    ],
  ]
) {
  test(`review refuses ${name} before provider IO`, async () => {
    const f = setup();
    edit(f);
    const before = new Map(structuredClone([...f.data]));
    await assert.rejects(f.review.execute(input(f)));
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.data, before);
  });
}

for (
  const [name, edit] of [
    ["successful run", (f) => f.run.conclusion = "success"],
    ["run in progress", (f) => f.run.status = "in_progress"],
    ["second attempt", (f) => f.run.run_attempt = 2],
    ["foreign head", (f) => f.run.head_sha = "d".repeat(40)],
    ["missing cleanup", (f) => f.jobs.jobs[0].steps[1].conclusion = "failure"],
    ["another job", (f) => f.jobs.total_count = 2],
    ["fixed branch drift", (f) => f.ref.object.sha = "d".repeat(40)],
  ]
) {
  test(`review refuses ${name} without storage mutation`, async () => {
    const f = setup();
    edit(f);
    const before = new Map(structuredClone([...f.data]));
    await assert.rejects(f.review.execute(input(f)));
    assert.deepEqual(f.data, before);
  });
}

for (
  const [name, edit] of [
    ["active capture", (f) => f.data.get("active-operation").phase = "active"],
    [
      "wrong failure",
      (f) =>
        f.data.get("operation/" + f.scope.operationId).reason =
          "another_failure",
    ],
    [
      "source already read",
      (f) => f.data.get("active-operation").sourceRequests = 1,
    ],
    ["changed intent", (f) => f.data.get("automatic/pending").runId = "999"],
    [
      "unknown intent metadata",
      (f) => f.data.get("automatic/pending").unexpected = true,
    ],
    ["new health", (f) =>
      f.data.set("success-health", {
        completedAt: new Date(f.now()).toISOString(),
      })],
    ["missing count", (f) => f.data.delete("automatic/count/2026-12")],
  ]
) {
  test(`review refuses ${name} atomically`, async () => {
    const f = setup();
    edit(f);
    const before = new Map(structuredClone([...f.data]));
    await assert.rejects(f.review.execute(input(f)));
    assert.deepEqual(f.data, before);
  });
}

test("storage failure rolls back the entire audit/unlatch transaction", async () => {
  const f = setup(), before = new Map(structuredClone([...f.data]));
  f.failWrite();
  await assert.rejects(f.review.execute(input(f)));
  assert.deepEqual(f.data, before);
});
for (
  const [name, edit] of [
    [
      "new pending",
      (f) => f.data.set("automatic/pending", { dispatchId: "later-intent" }),
    ],
    ["counter advanced", (f) => f.data.set("automatic/count/2026-12", 2)],
    ["new health", (f) =>
      f.data.set("success-health", {
        completedAt: new Date(f.now()).toISOString(),
      })],
  ]
) {
  test(`rollback refuses ${name} and preserves newer state`, async () => {
    const f = setup();
    await f.review.execute(input(f));
    edit(f);
    const before = new Map(structuredClone([...f.data]));
    await assert.rejects(f.review.execute(input(f, "rollback")));
    assert.deepEqual(f.data, before);
  });
}

test("scope cannot select another account, reason or an unbounded maintenance window", () => {
  for (
    const edit of [
      (s) => s.projectRef = "q".repeat(20),
      (s) => s.reason = "any_error",
      (s) =>
        s.untilUTC = new Date(Date.parse(s.fromUTC) + 26 * 60000).toISOString(),
    ]
  ) {
    const f = setup();
    edit(f.scope);
    f.env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(f.scope);
    assert.throws(() => automaticFailureReviewScope(f.env, f.now()));
  }
});

test("native configuration review unlatches only the exact failed intent and remains reversible", async () => {
  const f = setup({ native: true }),
    before = new Map(structuredClone([...f.data]));
  assert.equal(
    (await createAutomaticDispatch(f.storage, { now: f.now })
      .inspectForRenewal()).status,
    "automatic_dispatch_requires_reconciliation",
  );
  const r = await f.review.execute(input(f));
  assert.equal(r.nativeConfigurationReductionReviewed, true);
  assert.equal(r.secretContentsReadBack, false);
  assert.equal(r.captureTriggered, false);
  assert.equal(f.requests.length, 3);
  assert.equal(f.data.has("automatic/pending"), false);
  preserved(f, before);
  assert.equal(
    (await createAutomaticDispatch(f.storage, { now: f.now })
      .inspectForRenewal()).status,
    "automatic_capacity_renewal_due",
  );
  await f.review.execute(input(f, "rollback"));
  assert.deepEqual(
    f.data.get("automatic/pending"),
    before.get("automatic/pending"),
  );
  assert.deepEqual(
    f.data.get("monthly-backup-budget/2026-12"),
    before.get("monthly-backup-budget/2026-12"),
  );
});
for (
  const [name, edit] of [
    ["count expansion", (f) => f.scope.configurationFix.afterCount = 15],
    [
      "other removed function",
      (f) =>
        f.scope.configurationFix.removedDefiners[0] = "public.unreviewed()",
    ],
    [
      "wrong secret",
      (f) => f.scope.configurationFix.secretName = "OTHER_SECRET",
    ],
    [
      "staging input",
      (f) => f.scope.configurationFix.environment = "backup-staging",
    ],
    ["missing proof", (f) => delete f.scope.configurationFix],
    [
      "proof before failure",
      (f) =>
        f.scope.configurationFix.updatedAtUTC = new Date(f.now() - 90000)
          .toISOString(),
    ],
    [
      "future proof",
      (f) =>
        f.scope.configurationFix.updatedAtUTC = new Date(f.now() + 1000)
          .toISOString(),
    ],
    [
      "mismatched evidence commit",
      (f) => f.scope.evidenceCommit = "c".repeat(40),
    ],
    ["unknown proof field", (f) => f.scope.configurationFix.extra = true],
    [
      "wrong durable failure",
      (f) =>
        f.data.get("operation/" + f.scope.operationId).reason =
          "account_partition_policy_required",
    ],
    [
      "source requests",
      (f) => f.data.get("active-operation").sourceRequests = 1,
    ],
  ]
) {
  test("native review rejects " + name + " without mutation", async () => {
    const f = setup({ native: true });
    edit(f);
    f.env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(f.scope);
    const before = new Map(structuredClone([...f.data]));
    await assert.rejects(f.review.execute(input(f)));
    assert.deepEqual(f.data, before);
  });
}
test("native rollback refuses a changed configuration proof", async () => {
  const f = setup({ native: true });
  await f.review.execute(input(f));
  f.scope.configurationFix.updatedAtUTC = new Date(f.now() - 20000)
    .toISOString();
  f.env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(f.scope);
  const before = new Map(structuredClone([...f.data]));
  await assert.rejects(f.review.execute(input(f, "rollback")));
  assert.deepEqual(f.data, before);
});

test("native replay cannot relabel an old review with changed configuration evidence", async () => {
  const f = setup({ native: true });
  await f.review.execute(input(f));
  f.scope.configurationFix.updatedAtUTC = new Date(f.now() - 20000)
    .toISOString();
  f.env.AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(f.scope);
  const before = new Map(structuredClone([...f.data]));
  await assert.rejects(f.review.execute(input(f)));
  assert.deepEqual(f.data, before);
});
