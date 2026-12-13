import { test } from "node:test";
import assert from "node:assert/strict";
import { validateFinancialCapacityAdmission } from "../financial-capacity-admission.mjs";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";
import { createCapacityRuntime } from "../capacity-runtime.mjs";

const at = Date.parse("2026-12-03T19:00:00Z");
function setup(attempts = 62, base = 0) {
  const profile = {
    allParticipantsIncluded: true,
    productionAttempts: attempts,
    stagingAttempts: attempts,
    uploadBytesPerAttempt: 64 * 1048576,
    b2ReadBytesPerAttempt: 872 * 1048576,
    sourceReadBytesPerAttempt: 128 * 1048576,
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
  const policy = financialPolicyForWorker({
    FINANCIAL_CONTROL_ENABLED: "true",
    REQUIRE_MONTHLY_ADMISSION: "true",
    FINANCIAL_POLICY_JSON: JSON.stringify({
      profile,
      cloudflarePolicy: {
        metrics: Object.fromEntries(
          Object.entries(planned).map(([k, v]) => [k, { planned: v }]),
        ),
      },
    }),
  });
  const ledger = {
    month: "2026-12",
    snapshotAtUTC: new Date(at).toISOString(),
    admission: { ready: true, validUntilUTC: "2027-01-01T00:00:00Z" },
    projectedUpperMicroUSD: base,
  };
  return { policy, input: { profile, planned, ledger } };
}

test("unfunded 124-attempt paid profile cannot borrow the protected forecast", () => {
  const f = setup();
  f.policy.profile.otherMicroUSDPerAttempt = 20000;
  f.input.profile.otherMicroUSDPerAttempt = 20000;
  const before = structuredClone(f);
  assert.throws(
    () => validateFinancialCapacityAdmission(f.policy, f.input, at),
    /financial_capacity_full_month_exceeds_stop/,
  );
  assert.deepEqual(f, before);
});

test("small synthetic profile includes egress and both invoice-package reserves", () => {
  const f = setup(1);
  const result = validateFinancialCapacityAdmission(f.policy, f.input, at);
  assert.equal(result.full31DayScenarioMicroUSD, 4289912);
  assert.equal(result.projectedMonthUpperMicroUSD, 4289912);
  assert.equal(result.perAttemptUpperMicroUSD, 44956);
  assert.equal(result.priorReservationsPreserved, true);
});

test("prior shared expenses block remaining-month admission and are never reset", () => {
  const f = setup(1, 6000000), before = structuredClone(f);
  assert.throws(
    () => validateFinancialCapacityAdmission(f.policy, f.input, at),
    /financial_capacity_remaining_month_exceeds_stop/,
  );
  assert.deepEqual(f, before);
});

for (
  const key of [
    "uploadBytesPerAttempt",
    "sourceReadBytesPerAttempt",
    "otherMicroUSDPerAttempt",
    "productionAttempts",
  ]
) {
  test(`capacity cannot disagree with funded ${key}`, () => {
    const f = setup(1);
    f.input.profile = { ...f.input.profile, [key]: f.input.profile[key] - 1 };
    assert.throws(
      () => validateFinancialCapacityAdmission(f.policy, f.input, at),
      /financial_capacity_profile_mismatch/,
    );
  });
}

test("capacity cannot lower Cloudflare planned usage or select protected pricing", () => {
  const f = setup(1);
  assert.throws(
    () =>
      validateFinancialCapacityAdmission(f.policy, {
        ...f.input,
        planned: { ...f.input.planned, workerRequests: 1 },
      }, at),
    /financial_capacity_profile_mismatch/,
  );
  assert.throws(
    () =>
      validateFinancialCapacityAdmission(
        { ...f.policy, options: { mode: "spend-cap-protected" } },
        f.input,
        at,
      ),
    /financial_supabase_protection_invalid_or_expired/,
  );
});

test("stale, expired and cross-month ledger inputs fail closed", () => {
  const f = setup(1);
  for (
    const edit of [
      { snapshotAtUTC: new Date(at - 1800001).toISOString() },
      { snapshotAtUTC: new Date(at + 1).toISOString() },
      { month: "2026-11" },
      { projectedUpperMicroUSD: NaN },
      { admission: { ready: false } },
      { admission: { ready: true, validUntilUTC: new Date(at).toISOString() } },
    ]
  ) {
    assert.throws(
      () =>
        validateFinancialCapacityAdmission(f.policy, {
          ...f.input,
          ledger: { ...f.input.ledger, ...edit },
        }, at),
      /financial_capacity_current_ledger_required/,
    );
  }
});

test("runtime rejects unaffordable profile before inventory, collection, reservation or snapshot write", async () => {
  const f = setup();
  f.policy.profile.otherMicroUSDPerAttempt = 20000;
  f.input.profile.otherMicroUSDPerAttempt = 20000;
  let reads = 0, network = 0, writes = 0;
  const ledgerRecord = {
    version: 2,
    month: "2026-12",
    observedSpendUpperMicroUSD: 0,
    reservedMicroUSD: 0,
    reservationCount: 0,
  };
  const admission = {
    version: 1,
    month: "2026-12",
    validUntilUTC: "2027-01-01T00:00:00Z",
  };
  const storage = {
    get: (k) =>
      k === "monthly-backup-budget/2026-12" ? ledgerRecord : admission,
    put: () => {
      writes++;
    },
    transaction: () => {
      writes++;
    },
  };
  const runtime = createCapacityRuntime(storage, {
    CAPACITY_FEED_ENABLED: "true",
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    CAPACITY_POLICY_JSON: JSON.stringify({
      profile: f.input.profile,
      planned: f.input.planned,
    }),
  }, {
    now: () => at,
    financialPolicy: f.policy,
    readB2Inventory: () => {
      reads++;
    },
    collect: () => {
      network++;
    },
  });
  await assert.rejects(
    runtime.admit({ operationId: "synthetic-financial-denial" }),
    /financial_capacity_full_month_exceeds_stop/,
  );
  assert.deepEqual({ reads, network, writes }, {
    reads: 0,
    network: 0,
    writes: 0,
  });
  assert.equal(ledgerRecord.reservedMicroUSD, 0);
});

function protect(f) {
  return {
    ...f.policy,
    options: {
      mode: "spend-cap-protected",
      sourceProtection: {
        plan: "Pro",
        spendCapEnabled: true,
        allProjectsIncluded: true,
        organizationRef: "b".repeat(20),
        coveredItems: ["egress", "edge_function_invocations"],
        observedAtUTC: "2026-12-03T18:00:00Z",
        validUntilUTC: "2026-12-21T00:00:00Z",
        periodEndUTC: "2026-12-22T00:00:00Z",
        approvalReference: "synthetic-review",
      },
    },
  };
}

test("protected capacity uses the same 4.28 full-month model as leases", () => {
  const f = setup(), p = protect(f);
  const result = validateFinancialCapacityAdmission(p, f.input, at);
  assert.equal(result.full31DayScenarioMicroUSD, 4276624);
  assert.equal(result.perAttemptUpperMicroUSD, 32876);
  assert.equal(result.pricingMode, "spend-cap-protected");
  assert.equal(
    result.protectionValidUntilUTC,
    p.options.sourceProtection.validUntilUTC,
  );
});

test("December authorization admits the historical balance without resetting it", () => {
  const f = setup(62, 1054530), before = structuredClone(f.input);
  assert.equal(
    validateFinancialCapacityAdmission(protect(f), f.input, at)
      .projectedMonthUpperMicroUSD,
    5002394,
  );
  assert.deepEqual(f.input, before);
});

test("December increase admits the saved 8 December balance with the full conservative forecast and no deduction", () => {
  const f = setup(62, 2135736), p = protect(f);
  const snapshot = Date.parse("2026-12-08T15:57:52.189Z");
  f.input.ledger.snapshotAtUTC = new Date(snapshot).toISOString();
  const before = structuredClone(f.input);
  const result = validateFinancialCapacityAdmission(p, f.input, snapshot);
  assert.equal(result.remainingMonthAttempts, 94);
  assert.equal(result.remainingMonthForecastMicroUSD, 3290344);
  assert.equal(result.projectedMonthUpperMicroUSD, 5426080);
  assert.equal(result.projectedMonthUpperMicroUSD > 5400000, true);
  assert.equal(result.projectedMonthUpperMicroUSD < 7200000, true);
  assert.equal(result.priorReservationsPreserved, true);
  assert.equal(result.fixedReserveIncluded, true);
  assert.deepEqual(f.input, before);
});

test("protected capacity rechecks expiry at admission and cannot silently switch pricing", () => {
  const f = setup(), p = protect(f);
  const later = Date.parse(p.options.sourceProtection.validUntilUTC);
  assert.throws(
    () => validateFinancialCapacityAdmission(p, f.input, later),
    /financial_supabase_protection_invalid_or_expired/,
  );
  assert.equal(p.options.mode, "spend-cap-protected");
});
