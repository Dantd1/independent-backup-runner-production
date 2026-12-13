import { test } from "node:test";
import assert from "node:assert/strict";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";
import { validateFinancialCapacityAdmission } from "../financial-capacity-admission.mjs";
import { monthlyBackupBudgetAt } from "../monthly-budget.mjs";
const at = Date.parse("2026-12-12T17:17:46.800Z");
function setup() {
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
  const protection = {
    plan: "Pro",
    spendCapEnabled: true,
    allProjectsIncluded: true,
    organizationRef: "aaaaaaaaaaaaaaaaaaaa",
    coveredItems: ["egress", "edge_function_invocations"],
    approvalReference: "synthetic_replay_only",
    observedAtUTC: "2026-12-01T00:00:00Z",
    validUntilUTC: "2026-12-21T00:00:00Z",
    periodEndUTC: "2026-12-21T00:00:00Z",
  };
  const env = {
    FINANCIAL_CONTROL_ENABLED: "true",
    REQUIRE_MONTHLY_ADMISSION: "true",
    SUPABASE_BILLING_ORGANIZATION_REF: protection.organizationRef,
    FINANCIAL_POLICY_JSON: JSON.stringify({
      profile,
      cloudflarePolicy: {
        metrics: Object.fromEntries(
          Object.entries(planned).map(([k, v]) => [k, { planned: v }]),
        ),
      },
      supabaseProtection: protection,
    }),
  };
  const policy = financialPolicyForWorker(env, { now: () => at });
  return {
    policy,
    input: {
      profile,
      planned,
      ledger: {
        month: "2026-12",
        snapshotAtUTC: new Date(at).toISOString(),
        admission: { ready: true, validUntilUTC: "2026-12-21T00:00:00Z" },
        projectedUpperMicroUSD: 5092711,
      },
    },
  };
}
test("December margin funds real 78-attempt replay without discarding prior reserves", () => {
  const f = setup(), before = structuredClone(f);
  const r = validateFinancialCapacityAdmission(f.policy, f.input, at);
  assert.equal(r.remainingMonthAttempts, 78);
  assert.equal(r.perAttemptUpperMicroUSD, 32876);
  assert.equal(r.remainingMonthForecastMicroUSD, 2764328);
  assert.equal(r.projectedMonthUpperMicroUSD, 7857039);
  assert.equal(9900000 - r.projectedMonthUpperMicroUSD, 2042961);
  assert.equal(r.priorReservationsPreserved, true);
  assert.deepEqual(f, before);
  assert(4842711 + 2764328 > 7200000); // Even no operator reserve did not fit the old stop.
});
test("new stop is enforced without selecting a cheaper profile", () => {
  const f = setup();
  f.input.ledger.projectedUpperMicroUSD = 9900000 - 2764328 + 1;
  assert.throws(
    () => validateFinancialCapacityAdmission(f.policy, f.input, at),
    /financial_capacity_remaining_month_exceeds_stop/,
  );
  const g = setup();
  g.input.profile = { ...g.input.profile, stagingAttempts: 0 };
  assert.throws(
    () => validateFinancialCapacityAdmission(g.policy, g.input, at),
    /financial_capacity_profile_mismatch/,
  );
});
test("December only; earlier warning and other months preserved", () => {
  assert.deepEqual(monthlyBackupBudgetAt(at), {
    authorizedMicroUSD: 11000000,
    stopMicroUSD: 9900000,
    alertMicroUSD: 4500000,
  });
  for (const stamp of ["2026-11-30T23:59:59.999Z", "2027-01-01T00:00:00Z"]) {
    assert.deepEqual(monthlyBackupBudgetAt(Date.parse(stamp)), {
      authorizedMicroUSD: 5000000,
      stopMicroUSD: 4500000,
      alertMicroUSD: 3750000,
    });
  }
});
