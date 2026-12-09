// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackupCoordinator } from "../coordinator-state.mjs";
import { createAutomaticDispatch } from "../automatic-dispatch.mjs";
import { fixture } from "../fixture.mjs";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";

function setup({ base = 0, paid = false, policyProvider } = {}) {
  let at = Date.parse("2026-12-03T19:00:00Z"), tail = Promise.resolve();
  const data = new Map();
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
  });
  const storage = {
    ...view(data),
    transaction(fn) {
      const next = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn(view(copy));
        data.clear();
        for (const item of copy) data.set(...item);
        return result;
      });
      tail = next.catch(() => {});
      return next;
    },
  };
  const c = fixture(at), p = c.anchors.production;
  const dispatchId = "11111111-1111-4111-8111-111111111111";
  data.set("monthly-backup-admission/2026-12", {
    version: 1,
    month: "2026-12",
    validUntilUTC: "2027-01-01T00:00:00Z",
  });
  data.set("monthly-backup-budget/2026-12", {
    version: 2,
    month: "2026-12",
    observedSpendUpperMicroUSD: base,
    reservedMicroUSD: 0,
    reservationCount: 0,
  });
  data.set("success-health", {
    completedAt: new Date(at - 12 * 3600000).toISOString(),
    databaseCapturedAt: new Date(at - 12 * 3600000).toISOString(),
  });
  data.set("automatic/capacity", {
    version: 1,
    observedAt: new Date(at).toISOString(),
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 17000,
    quota: c.quota,
  });
  const financialPolicy = {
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
        ]
          .map((k) => [k, { planned: k === "workerCpuMs" ? 102400 : 1024 }]),
      ),
    },
    options: paid ? {} : {
      mode: "spend-cap-protected",
      sourceProtection: {
        spendCapEnabled: true,
        observedAtUTC: new Date(at).toISOString(),
        validUntilUTC: "2026-12-22T00:00:00Z",
        periodEndUTC: "2026-12-22T00:00:00Z",
        approvalReference: "synthetic-only-not-remote-approval",
      },
    },
  };
  const coordinator = createBackupCoordinator(storage, {
    projectRef: p.projectRef,
    repository: p.repository,
    now: () => at,
    requireInitialPoint: true,
    requireMonthlyAdmission: true,
    requireAutomaticDispatch: true,
    financialPolicy: policyProvider ?? (paid
      ? financialPolicyForWorker({
        FINANCIAL_CONTROL_ENABLED: "true",
        REQUIRE_MONTHLY_ADMISSION: "true",
        FINANCIAL_POLICY_JSON: JSON.stringify({
          profile: financialPolicy.profile,
          cloudflarePolicy: financialPolicy.cloudflarePolicy,
        }),
      })
      : financialPolicy),
  });
  const automatic = createAutomaticDispatch(storage, {
    now: () => at,
    randomUUID: () => dispatchId,
  });
  const request = {
    projectRef: p.projectRef,
    repository: p.repository,
    operationId: "gha-123-1-capture",
    dispatchId,
    leaseMs: 60000,
    maxUploadBytes: 64 * 1048576,
    maxDestinationBytes: 872 * 1048576,
    maxSourceRequests: 1024,
    budget: { forecastMicroUSD: 0, reportedMonthSpendUpperMicroUSD: 0 },
  };
  return { data, coordinator, automatic, request, advance: (ms) => at += ms };
}

test("E2 intent, financial reservation and lease use one shared ledger without double charging", async () => {
  const f = setup();
  assert.equal((await f.automatic.prepare()).execute, true);
  const results = await Promise.all(
    Array.from({ length: 12 }, () => f.coordinator.claim(f.request)),
  );
  assert.equal(results.filter((r) => r.execute).length, 1);
  const ledger = f.data.get("monthly-backup-budget/2026-12");
  assert.equal(ledger.reservedMicroUSD, 232876);
  assert.equal(ledger.reservationCount, 2);
  assert.equal(f.data.get("automatic/pending").phase, "claimed");
  assert.equal(
    (await f.coordinator.monitorState()).budget.reservedMicroUSD,
    232876,
  );
  await f.coordinator.fail({
    operationId: f.request.operationId,
    reason: "synthetic_failure",
  });
  assert.equal(
    (await f.coordinator.monitorState()).budget.reservedMicroUSD,
    232876,
  );
  await assert.rejects(
    f.coordinator.authorizeSource({
      operationId: f.request.operationId,
      kind: "storage",
    }),
  );
});

test("paid E2 refusal preserves unclaimed intent and exposes ceiling to existing monitor", async () => {
  const f = setup({ base: 3100000, paid: true });
  await f.automatic.prepare();
  assert.equal(
    (await f.coordinator.claim(f.request)).status,
    "blocked_before_ceiling",
  );
  assert.equal(f.data.get("automatic/pending").phase, "intent");
  assert.equal(f.data.has("active-operation"), false);
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
  assert.equal(
    (await f.coordinator.monitorState()).budget.status,
    "blocked_before_ceiling",
  );
});

for (
  const [name, edit] of [
    ["upload", { maxUploadBytes: 65 * 1048576 }],
    ["download", { maxDestinationBytes: 873 * 1048576 }],
    ["requests", { maxSourceRequests: 1025 }],
  ]
) {
  test(`E2 rejects excessive ${name} before financial reservation or lease`, async () => {
    const f = setup();
    await f.automatic.prepare();
    await assert.rejects(
      f.coordinator.claim({ ...f.request, ...edit }),
      /financial_capture_profile_exceeded/,
    );
    assert.equal(
      f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD,
      0,
    );
    assert.equal(f.data.get("automatic/pending").phase, "intent");
  });
}

test("financial integration does not bypass missing current capacity", async () => {
  const f = setup();
  await f.automatic.prepare();
  f.data.delete("automatic/capacity");
  await assert.rejects(
    f.coordinator.claim(f.request),
    /automatic_current_shared_capacity_required/,
  );
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
});

test("financial integration preserves twelve hour cadence", async () => {
  const f = setup();
  f.advance(-1000);
  assert.equal(
    (await f.coordinator.claim(f.request)).status,
    "twelve_hour_interval_not_elapsed",
  );
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
});

test("current capacity forecast cannot exceed the funded financial profile", async () => {
  const f = setup();
  await f.automatic.prepare();
  const cap = f.data.get("automatic/capacity");
  f.data.set("automatic/capacity", { ...cap, otherCostUpperMicroUSD: 17001 });
  await assert.rejects(
    f.coordinator.claim(f.request),
    /financial_current_forecast_exceeds_profile/,
  );
  assert.equal(f.data.get("automatic/pending").phase, "intent");
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
});

test("expired lazy financial policy blocks capture without disabling monitor status", async () => {
  let calls = 0;
  const f = setup({
    policyProvider: () => {
      calls++;
      throw Error("financial_supabase_protection_invalid_or_expired");
    },
  });
  assert.equal(calls, 0);
  assert.equal(
    (await f.coordinator.monitorState()).budget.projectedUpperMicroUSD,
    0,
  );
  assert.equal(calls, 0);
  await f.automatic.prepare();
  await assert.rejects(
    f.coordinator.claim(f.request),
    /financial_supabase_protection_invalid_or_expired/,
  );
  assert.equal(calls, 1);
  assert.equal(f.data.has("active-operation"), false);
  assert.equal((await f.coordinator.monitorState()).budget.reservedMicroUSD, 0);
});
