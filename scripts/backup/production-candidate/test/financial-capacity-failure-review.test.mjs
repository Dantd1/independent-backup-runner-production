// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { reviewFailedCapacityValidation } from "../capacity-validation-scope.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function fixture() {
  const failed = Date.parse("2026-12-08T00:52:35.572Z"),
    at = Date.parse("2026-12-08T16:00:00Z");
  const prior = "capacity-auto-1996323", next = "capacity-auto-" + at;
  const profile = {
    allParticipantsIncluded: true,
    productionAttempts: 62,
    stagingAttempts: 62,
    uploadBytesPerAttempt: 67108864,
    b2ReadBytesPerAttempt: 914358272,
    sourceReadBytesPerAttempt: 134217728,
    otherMicroUSDPerAttempt: 17000,
    controlReserveMicroUSD: 200000,
  };
  const planned = Object.fromEntries(
    [
      "workerRequests",
      "workerCpuMs",
      "kvReads",
      "kvLists",
      "r2ClassA",
      "r2ClassB",
    ].map((k) => [k, k === "workerCpuMs" ? 102400 : 1024]),
  );
  const policy = {
    profile,
    cloudflarePolicy: {
      metrics: Object.fromEntries(
        Object.entries(planned).map(([k, v]) => [k, { planned: v }]),
      ),
    },
    supabaseProtection: {
      plan: "Pro",
      spendCapEnabled: true,
      allProjectsIncluded: true,
      organizationRef: "a".repeat(20),
      coveredItems: ["egress", "edge_function_invocations"],
      observedAtUTC: "2026-12-03T20:09:49Z",
      validUntilUTC: "2026-12-21T00:00:00Z",
      periodEndUTC: "2026-12-21T00:00:00Z",
      approvalReference: "synthetic-local-review",
    },
  };
  const review = {
    version: 1,
    priorOperationId: prior,
    nextOperationId: next,
    code: "financial_capacity_remaining_month_exceeds_stop",
    source: null,
    httpStatus: null,
    renewalFailedAt: failed,
    blockAt: failed,
    evidenceCommit: "a".repeat(40),
  };
  const env = {
    SUPABASE_BILLING_ORGANIZATION_REF:
      policy.supabaseProtection.organizationRef,
    GITHUB_CAPACITY_AUTH_MODE: "existing-dispatch-token-v1",
    REQUIRE_MONTHLY_ADMISSION: "true",
    FINANCIAL_POLICY_JSON: JSON.stringify(policy),
    CAPACITY_POLICY_JSON: JSON.stringify({ profile, planned }),
  };
  validationEnv(env, at, next);
  env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
  const data = new Map([
    ["automatic-renewal/active", prior],
    ["automatic-renewal/operation/" + prior, {
      phase: "failed",
      code: review.code,
      at: failed,
    }],
    ["capacity/blocked", { operationId: prior, code: review.code, at: failed }],
    ["b2-capacity/operation/" + prior + "-b2", {
      phase: "complete",
      completedAtUTC: "2026-12-08T00:52:33.000Z",
    }],
    ["monthly-backup-budget/2026-12", {
      version: 2,
      month: "2026-12",
      observedSpendUpperMicroUSD: 1000000,
      reservedMicroUSD: 1135736,
      reservationCount: 20,
    }],
    ["monthly-backup-admission/2026-12", {
      version: 1,
      month: "2026-12",
      validUntilUTC: "2027-01-01T00:00:00Z",
    }],
    ["automatic-renewal/count/2026-12", 10],
    ["success-health", { preserved: true }],
    ["automatic/pending", { preserved: true }],
  ]);
  const tx = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => data.set(k, structuredClone(v)),
  };
  return { failed, at, prior, next, review, env, data, tx, policy };
}
test("exact financial failure writes one audit and preserves funds, failure, block, pointer, intent, counters and health", async () => {
  const f = fixture();
  f.env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(
    f.review,
  );
  const before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.at);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(f.data.size, before.length + 1);
  const audit = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(audit.fundedDecemberPolicyRechecked, true);
  assert.equal(audit.financialAdmissionRechecked, true);
  assert.equal(audit.admissionWasAbsent, true);
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.at),
  );
  assert.equal(f.data.size, before.length + 1);
});
for (
  const [name, edit] of Object.entries({
    "wrong incident": (f) =>
      f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = "capacity-auto-1996324",
    "wrong timestamp": (f) => f.review.blockAt++,
    "wrong code": (f) => f.review.code = "http_response_rejected",
    "wrong source": (f) => f.review.source = "b2",
    "invented provider HTTP": (f) => f.review.httpStatus = 403,
    "different active": (f) =>
      f.data.set("automatic-renewal/active", "capacity-auto-1996324"),
    "missing B2 evidence": (f) =>
      f.data.delete("b2-capacity/operation/" + f.prior + "-b2"),
    "B2 incomplete": (f) =>
      f.data.get("b2-capacity/operation/" + f.prior + "-b2").phase = "failed",
    "B2 future": (f) =>
      f.data.get("b2-capacity/operation/" + f.prior + "-b2").completedAtUTC =
        new Date(f.failed + 1).toISOString(),
    "unexpected admission": (f) =>
      f.data.set("capacity/operation/" + f.prior, { phase: "complete" }),
    "active admission": (f) =>
      f.data.set("capacity/active-operation", "another"),
    "already reviewed": (f) =>
      f.data.set("capacity-validation/review/" + f.prior, { preserved: true }),
    "unfunded forecast": (f) =>
      f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD = 4000000,
    "missing admission": (f) =>
      f.data.delete("monthly-backup-admission/2026-12"),
    "expired protection": (f) => {
      f.policy.supabaseProtection.validUntilUTC = "2026-12-08T00:00:00Z";
      f.env.FINANCIAL_POLICY_JSON = JSON.stringify(f.policy);
    },
    "changed profile": (f) =>
      f.env.CAPACITY_POLICY_JSON = JSON.stringify({
        profile: { ...f.policy.profile, stagingAttempts: 1 },
        planned: {},
      }),
    "capture enabled": (f) => f.env.CAPTURE_ENABLED = "true",
    "renewal enabled": (f) => f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true",
    "additional review": (f) =>
      f.env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON = "{}",
  })
) {
  test("financial review refuses " + name + " without writes", async () => {
    const f = fixture();
    edit(f);
    f.env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(
      f.review,
    );
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.at),
    );
    assert.deepEqual([...f.data], before);
  });
}
