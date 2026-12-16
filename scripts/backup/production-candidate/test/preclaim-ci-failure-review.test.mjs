// Async storage/provider doubles; never access a real service or credential.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { createAutomaticFailureReview } from "../automatic-failure-review.mjs";
import {
  PRECLAIM_CI_REASON,
  PRECLAIM_CLIENT_REASON,
} from "../preclaim-ci-failure-review.mjs";

function fixture(nativeClient = false) {
  let at = Date.parse("2026-12-09T02:30:00Z");
  const scope = {
    version: 1,
    reviewId: "11111111-1111-4111-8111-111111111111",
    dispatchId: "22222222-2222-4222-8222-222222222222",
    operationId: "gha-48210480956-1-capture",
    runId: "48210480956",
    jobId: "147985125363",
    workflowId: "434269754",
    repository: "example/backup-production",
    projectRef: "p".repeat(20),
    failedHead: "a".repeat(40),
    fixedHead: "b".repeat(40),
    evidenceCommit: "b".repeat(40),
    reason: nativeClient ? PRECLAIM_CLIENT_REASON : PRECLAIM_CI_REASON,
    fromUTC: new Date(at - 1000).toISOString(),
    untilUTC: new Date(at + 20 * 60000).toISOString(),
  };
  const env = {
    AUTOMATIC_FAILURE_REVIEW_ENABLED: "true",
    AUTOMATIC_FAILURE_REVIEW_JSON: JSON.stringify(scope),
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
    BACKUP_REPOSITORY: scope.repository,
    PROJECT_REF: scope.projectRef,
    GITHUB_DISPATCH_TOKEN: "synthetic-only-no-real-access",
    GITHUB_DISPATCH_EXPIRES_AT: new Date(at + 86400000).toISOString(),
  };
  const pending = {
    dispatchId: scope.dispatchId,
    createdAt: at - 62000,
    phase: "accepted",
  };
  const data = new Map([
    ["automatic/pending", pending],
    ["automatic/intent/" + scope.dispatchId, structuredClone(pending)],
    ["active-operation", { operationId: "old-failed", phase: "failed" }],
    ["last-attempt", {
      operationId: "old-failed",
      phase: "failed",
      reason: "old_reason",
      at: at - 86400000,
    }],
    ["success-health", {
      operationId: "old-success",
      completedAt: new Date(at - 2 * 86400000).toISOString(),
    }],
    ["automatic/count/2026-12", 3],
    ["monthly-backup-budget/2026-12", {
      reservedMicroUSD: 1297124,
      observedSpendUpperMicroUSD: 1000000,
    }],
    ["monthly-reservation/old", { retained: true, forecastMicroUSD: 46000 }],
  ]);
  const writes = [];
  const tx = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => {
      writes.push(k);
      data.set(k, structuredClone(v));
    },
    delete: async (k) => {
      writes.push(k);
      data.delete(k);
    },
  };
  const storage = {
    ...tx,
    transaction: async (fn) => {
      const before = structuredClone([...data]), n = writes.length;
      try {
        return await fn(tx);
      } catch (e) {
        data.clear();
        for (const p of before) data.set(...p);
        writes.splice(n);
        throw e;
      }
    },
  };
  const run = {
    id: Number(scope.runId),
    run_attempt: 1,
    workflow_id: Number(scope.workflowId),
    head_branch: "automation",
    head_sha: scope.failedHead,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "failure",
    display_title: "Production E2 " + scope.dispatchId,
    repository: { full_name: scope.repository },
    created_at: new Date(at - 60000).toISOString(),
    updated_at: new Date(at - 30000).toISOString(),
  };
  const steps = [
    {
      name: "Run npm test",
      number: 5,
      conclusion: nativeClient ? "success" : "failure",
    },
    {
      name: "Prepare pinned read-only native client",
      number: 6,
      conclusion: nativeClient ? "failure" : "skipped",
    },
    { name: "Prepare protected inputs", number: 7, conclusion: "skipped" },
    {
      name: "Claim one coordinator intent and capture",
      number: 8,
      conclusion: "skipped",
    },
    {
      name: "Remove private inputs and backup clients",
      number: 9,
      conclusion: "success",
    },
  ];
  const job = {
    id: Number(scope.jobId),
    name: "capture",
    status: "completed",
    conclusion: "failure",
    steps,
  };
  let calls = 0, expireOnRef = false;
  const fetcher = async (url, opts) => {
    calls++;
    assert.equal(opts.method, "GET");
    assert.equal(opts.redirect, "manual");
    if (url.endsWith("/git/ref/heads/automation")) {
      if (expireOnRef) at += 21 * 60000;
      return Response.json({ object: { sha: scope.fixedHead } });
    }
    if (url.includes("/jobs?")) {
      return Response.json({ total_count: 1, jobs: [job] });
    }
    return Response.json(run);
  };
  const api = createAutomaticFailureReview(storage, env, {
    fetcher,
    now: () => at,
  });
  return {
    scope,
    env,
    data,
    writes,
    run,
    job,
    api,
    get calls() {
      return calls;
    },
    expire() {
      expireOnRef = true;
    },
  };
}
const action = (f, act) =>
  f.api.execute({ action: act, reviewId: f.scope.reviewId });
test("native client pull failure is reconciled only before input preparation and claim", async () => {
  const f = fixture(true), before = structuredClone([...f.data]);
  const r = await action(f, "reconcile");
  assert.equal(r.captureTriggered, false);
  assert.equal(r.claimWasAbsent, true);
  assert(!f.data.has("automatic/pending"));
  for (const [k, v] of before) {
    if (k !== "automatic/pending") assert.deepEqual(f.data.get(k), v);
  }
});
for (
  const [name, change] of Object.entries({
    testsFailed: (f) => f.job.steps[0].conclusion = "failure",
    clientSucceeded: (f) => f.job.steps[1].conclusion = "success",
    inputsPrepared: (f) => f.job.steps[2].conclusion = "success",
    claimStarted: (f) => f.job.steps[3].conclusion = "failure",
    cleanupFailed: (f) => f.job.steps[4].conclusion = "failure",
    duplicateClient: (f) => f.job.steps.push({ ...f.job.steps[1] }),
    reorderedClient: (f) => f.job.steps[1].number = 10,
    operationPresent: (f) =>
      f.data.set("operation/" + f.scope.operationId, { phase: "failed" }),
    activeCapture: (f) => f.data.set("active-operation", { phase: "active" }),
  })
) {
  test(
    "native client preclaim review refuses " + name + " without writes",
    async () => {
      const f = fixture(true);
      change(f);
      const before = structuredClone([...f.data]);
      await assert.rejects(action(f, "reconcile"));
      assert.deepEqual([...f.data], before);
      assert.deepEqual(f.writes, []);
    },
  );
}
test("preclaim status reads matching latch and absent operation without provider calls or writes", async () => {
  const f = fixture(), r = await action(f, "status");
  assert.equal(r.target.pendingMatched, true);
  assert.equal(r.target.operationAbsent, true);
  assert.equal(r.target.activeCaptureAbsent, true);
  assert.equal(f.calls, 0);
  assert.deepEqual(f.writes, []);
});
test("only exact preclaim latch is archived/unlatched; health operations counters and funds remain unchanged", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  const r = await action(f, "reconcile");
  assert.equal(r.status, "preclaim_ci_failure_reviewed_no_dispatch");
  assert.equal(r.claimWasAbsent, true);
  assert.equal(r.captureTriggered, false);
  assert.equal(f.calls, 3);
  assert(!f.data.has("automatic/pending"));
  assert(!f.data.has("operation/" + f.scope.operationId));
  for (const [k, v] of before) {
    if (k !== "automatic/pending") assert.deepEqual(f.data.get(k), v, k);
  }
  assert.deepEqual(f.writes, [
    "automatic/reconciliation/" + f.scope.reviewId,
    "automatic/reconciliation-by-intent/" + f.scope.dispatchId,
    "automatic/pending",
  ]);
  const again = await action(f, "reconcile");
  assert.equal(again.reviewedAtUTC, r.reviewedAtUTC);
  assert.equal(f.writes.length, 3);
});
test("preclaim rollback restores latch alone and status remains available after review flag is disabled", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  await action(f, "reconcile");
  const r = await action(f, "rollback");
  assert.equal(r.phase, "rolled_back");
  assert.equal(f.calls, 3);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v, k);
  f.env.AUTOMATIC_FAILURE_REVIEW_ENABLED = "false";
  const s = await action(f, "status");
  assert.equal(s.found, true);
  assert.equal(s.phase, "rolled_back");
});
for (
  const [label, edit] of [
    [
      "operation created",
      (f) =>
        f.data.set("operation/" + f.scope.operationId, { phase: "failed" }),
    ],
    [
      "active transfer",
      (f) => f.data.set("active-operation", { phase: "active" }),
    ],
    ["claimed latch", (f) => f.data.get("automatic/pending").phase = "claimed"],
    [
      "another dispatch",
      (f) =>
        f.data.get("automatic/pending").dispatchId =
          "33333333-3333-4333-8333-333333333333",
    ],
    ["foreign run id", (f) => f.data.get("automatic/pending").runId = "999"],
    ["lost counter", (f) => f.data.set("automatic/count/2026-12", 0)],
    ["new success", (f) =>
      f.data.set("success-health", {
        operationId: "new",
        completedAt: "2026-12-09T02:29:59Z",
      })],
    ["rerun attempt", (f) => f.run.run_attempt = 2],
    ["wrong run head", (f) => f.run.head_sha = "c".repeat(40)],
    ["protected inputs executed", (f) => f.job.steps[2].conclusion = "success"],
    ["capture not skipped", (f) => f.job.steps[3].conclusion = "success"],
    ["cleanup not confirmed", (f) => f.job.steps[4].conclusion = "skipped"],
    ["malformed provider timestamp", (f) => f.run.created_at = "not-a-date"],
  ]
) {
  test(
    "preclaim review rejects " + label + " without storage mutation",
    async () => {
      const f = fixture();
      edit(f);
      const before = structuredClone([...f.data]);
      await assert.rejects(action(f, "reconcile"));
      assert.deepEqual([...f.data], before);
      assert.deepEqual(f.writes, []);
    },
  );
}
test("window expiration during provider verification is rechecked before transaction writes", async () => {
  const f = fixture();
  f.expire();
  await assert.rejects(
    action(f, "reconcile"),
    /automatic_review_window_expired/,
  );
  assert.deepEqual(f.writes, []);
});
test("rollback rejects a replacement latch or a changed success point", async () => {
  for (
    const change of [
      (f) => f.data.set("automatic/pending", { dispatchId: "new" }),
      (f) => f.data.set("success-health", { operationId: "new" }),
    ]
  ) {
    const f = fixture();
    await action(f, "reconcile");
    change(f);
    const before = structuredClone([...f.data]);
    await assert.rejects(action(f, "rollback"));
    assert.deepEqual([...f.data], before);
  }
});
