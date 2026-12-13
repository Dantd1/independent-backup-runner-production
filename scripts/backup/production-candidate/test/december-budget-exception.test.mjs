// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  monthlyBackupBudgetAt,
  readMonthlyBackupBudget,
  reserveMonthlyBackupBudget,
} from "../monthly-budget.mjs";
import { recurringMonthlyBudgetValid } from "../policy.mjs";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";
import { validateFinancialCapacityAdmission } from "../financial-capacity-admission.mjs";
const december = Date.parse("2026-12-03T20:15:57.852Z");
function storage(base = 0) {
  const data = new Map();
  let tail = Promise.resolve();
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
  });
  for (const month of ["2026-12", "2027-01"]) {
    data.set("monthly-backup-budget/" + month, {
      version: 2,
      month,
      observedSpendUpperMicroUSD: base,
      reservedMicroUSD: 0,
      reservationCount: 0,
    });
    data.set("monthly-backup-admission/" + month, {
      version: 1,
      month,
      validUntilUTC: month === "2026-12"
        ? "2027-01-01T00:00:00Z"
        : "2027-02-01T00:00:00Z",
    });
  }
  return {
    data,
    ...view(data),
    transaction(fn) {
      const next = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn(view(copy));
        data.clear();
        for (const row of copy) data.set(...row);
        return result;
      });
      tail = next.catch(() => {});
      return next;
    },
  };
}
const request = (id, cost, at, participant = "production") => ({
  requestId: id,
  participant,
  source: "account_ledger",
  monthUTC: new Date(at).toISOString().slice(0, 7),
  forecastMicroUSD: cost,
});

test("only December 2026 receives the 11/4.50/9.90 exception", () => {
  assert.deepEqual(monthlyBackupBudgetAt(december), {
    authorizedMicroUSD: 11000000,
    alertMicroUSD: 4500000,
    stopMicroUSD: 9900000,
  });
  for (
    const at of [
      Date.parse("2026-11-30T23:59:59.999Z"),
      Date.parse("2027-01-01T00:00:00Z"),
      Date.parse("2027-12-03T00:00:00Z"),
    ]
  ) {
    assert.deepEqual(monthlyBackupBudgetAt(at), {
      authorizedMicroUSD: 5000000,
      alertMicroUSD: 3750000,
      stopMicroUSD: 4500000,
    });
  }
  assert(Object.isFrozen(monthlyBackupBudgetAt(december)));
});

test("December preserves the 4.50 alert, admits up to 9.90 and refuses one additional microUSD", async () => {
  const s = storage();
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("below-alert", 4499999, december),
      december,
    )).earlyAlertRequired,
    false,
  );
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("at-alert", 1, december),
      december,
    )).earlyAlertRequired,
    true,
  );
  const last = await reserveMonthlyBackupBudget(
    s,
    request("at-stop", 5400000, december),
    december,
  );
  assert.equal(last.execute, true);
  assert.equal(last.projectedUpperMicroUSD, 9900000);
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("past-stop", 1, december),
      december,
    )).execute,
    false,
  );
  assert.equal(
    (await readMonthlyBackupBudget(s, december)).reservedMicroUSD,
    9900000,
  );
  assert.equal(
    (await readMonthlyBackupBudget(s, december)).remainingBeforeStopMicroUSD,
    0,
  );
});

test("all five participants compete for the same December stop under concurrency", async () => {
  const s = storage(8700000);
  const results = await Promise.all(
    ["production", "staging", "monitor", "vault", "recovery"].map((p) =>
      reserveMonthlyBackupBudget(
        s,
        request("parallel-" + p, 400000, december, p),
        december,
      )
    ),
  );
  assert.equal(results.filter((r) => r.execute).length, 3);
  assert.equal(
    (await readMonthlyBackupBudget(s, december)).projectedUpperMicroUSD,
    9900000,
  );
  assert.equal(
    (await readMonthlyBackupBudget(s, december)).observedSpendUpperMicroUSD,
    8700000,
  );
});

test("January immediately returns to 5/3.75/4.50 without changing the December ledger", async () => {
  const s = storage(4400000), january = Date.parse("2027-01-01T00:00:00Z");
  await reserveMonthlyBackupBudget(
    s,
    request("december", 800000, december),
    december,
  );
  const before = structuredClone(s.data.get("monthly-backup-budget/2026-12"));
  assert.equal(
    (await reserveMonthlyBackupBudget(
      s,
      request("january", 100001, january),
      january,
    )).execute,
    false,
  );
  assert.deepEqual(s.data.get("monthly-backup-budget/2026-12"), before);
  assert.equal(
    (await readMonthlyBackupBudget(s, january)).remainingBeforeStopMicroUSD,
    100000,
  );
  assert.equal(
    (await readMonthlyBackupBudget(s, january)).earlyAlertRequired,
    true,
  );
  await assert.rejects(
    reserveMonthlyBackupBudget(
      s,
      request("forged-month", 1, december),
      january,
    ),
    /monthly_budget_month_mismatch/,
  );
});

test("December financial grant cannot extend the exception into January", () => {
  const valid = (at) =>
    recurringMonthlyBudgetValid({
      downloadRemainingBytes: 1,
      b2: { storageCapUSD: 0, downloadCapUSD: 0.1 },
      recurringMonthlyBudget: {
        issuer: "shared-backup-ledger-v1",
        monthUTC: new Date(at).toISOString().slice(0, 7),
        operationId: "synthetic-grant",
        expiresAt: new Date(at + 60000).toISOString(),
        authorizedDownloadBytes: 1,
        projectedUpperMicroUSD: 5105246,
      },
    }, at);
  assert.equal(valid(december), true);
  assert.equal(valid(Date.parse("2027-01-01T00:00:00Z")), false);
});

test("authorized December exception admits a bounded synthetic shared forecast locally", () => {
  const candidate = {
    profile: {
      allParticipantsIncluded: true,
      productionAttempts: 62,
      stagingAttempts: 62,
      uploadBytesPerAttempt: 64 * 1048576,
      b2ReadBytesPerAttempt: 872 * 1048576,
      sourceReadBytesPerAttempt: 128 * 1048576,
      otherMicroUSDPerAttempt: 17000,
      controlReserveMicroUSD: 200000,
    },
    cloudflarePolicy: {
      metrics: Object.fromEntries(
        [
          "workerRequests",
          "workerCpuMs",
          "kvReads",
          "kvLists",
          "r2ClassA",
          "r2ClassB",
        ].map((k) => [k, { planned: k === "workerCpuMs" ? 102400 : 1024 }]),
      ),
    },
    supabaseProtection: {
      plan: "Pro",
      organizationRef: "a".repeat(20),
      spendCapEnabled: true,
      allProjectsIncluded: true,
      coveredItems: ["egress", "edge_function_invocations"],
      observedAtUTC: "2026-12-03T20:00:00Z",
      validUntilUTC: "2026-12-21T00:00:00Z",
      periodEndUTC: "2026-12-21T00:00:00Z",
      approvalReference: "synthetic-review",
    },
  };
  const proof = {
    authoritySnapshotAtUTC: new Date(december).toISOString(),
    ledger: {
      admissionReady: true,
      admissionValidUntilUTC: "2027-01-01T00:00:00Z",
      projectedUpperMicroUSD: 1200000,
    },
  };
  const before = structuredClone(proof);
  const selected = financialPolicyForWorker({
    FINANCIAL_CONTROL_ENABLED: "true",
    REQUIRE_MONTHLY_ADMISSION: "true",
    SUPABASE_BILLING_ORGANIZATION_REF:
      candidate.supabaseProtection.organizationRef,
    FINANCIAL_POLICY_JSON: JSON.stringify(candidate),
  }, { now: () => december });
  const result = validateFinancialCapacityAdmission(selected, {
    profile: candidate.profile,
    planned: Object.fromEntries(
      Object.entries(candidate.cloudflarePolicy.metrics).map((
        [k, v],
      ) => [k, v.planned]),
    ),
    ledger: {
      month: "2026-12",
      snapshotAtUTC: proof.authoritySnapshotAtUTC,
      admission: {
        ready: proof.ledger.admissionReady,
        validUntilUTC: proof.ledger.admissionValidUntilUTC,
      },
      projectedUpperMicroUSD: proof.ledger.projectedUpperMicroUSD,
    },
  }, december);
  assert.equal(result.projectedMonthUpperMicroUSD, 5147864);
  assert.equal(9900000 - result.projectedMonthUpperMicroUSD, 4752136);
  assert.deepEqual(proof, before);
});
