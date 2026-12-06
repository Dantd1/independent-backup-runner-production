import { test } from "node:test";
import assert from "node:assert/strict";
import {
  consolidateSharedCapacity,
  otherProviderForecast,
  waitForLedgerObservation,
} from "../shared-capacity-plan.mjs";
import { CAPACITY_METRICS } from "../cloudflare-capacity-control.mjs";

test("ledger timestamp briefly ahead waits without changing data or doing network", async () => {
  let at = Date.parse("2026-11-29T11:00:00Z"), waits = 0;
  const ledger = {
    snapshotAtUTC: new Date(at + 900).toISOString(),
    reservedMicroUSD: 672,
  };
  const before = structuredClone(ledger);
  const result = await waitForLedgerObservation(ledger, {
    now: () => at,
    wait: (ms) => {
      waits++;
      at += ms;
    },
  });
  assert.equal(result.waitedMs, 900);
  assert.equal(waits, 1);
  assert.deepEqual(ledger, before);
  assert.equal(result.ledger, ledger);
});

test("an early timer wake rechecks the original ledger timestamp within the wait bound", async () => {
  let at = Date.parse("2026-11-29T12:00:00Z"), waits = 0;
  const ledger = { snapshotAtUTC: new Date(at + 900).toISOString() };
  const before = structuredClone(ledger);
  const result = await waitForLedgerObservation(ledger, {
    now: () => at,
    wait: (ms) => {
      waits++;
      at += waits === 1 ? ms - 1 : ms;
      return Promise.resolve();
    },
  });
  assert.equal(waits, 2);
  assert.equal(result.waitedMs, 925);
  assert.deepEqual(ledger, before);
});

test("a clock that never reaches the ledger stamp stops without admitting or redating it", async () => {
  const at = Date.parse("2026-11-29T12:00:00Z");
  const ledger = { snapshotAtUTC: new Date(at + 60000).toISOString() };
  const before = structuredClone(ledger);
  let requested = 0;
  await assert.rejects(
    waitForLedgerObservation(ledger, {
      now: () => at,
      wait: (ms) => {
        requested += ms;
        return Promise.resolve();
      },
    }),
    /capacity_current_shared_budget_required/,
  );
  assert.equal(requested, 60000);
  assert.deepEqual(ledger, before);
});
test("excessive clock difference, stale data and an unchanged clock fail closed", async () => {
  const at = Date.parse("2026-11-29T11:00:00Z");
  for (const delta of [60001, -1800001]) {
    let waits = 0;
    await assert.rejects(
      waitForLedgerObservation({
        snapshotAtUTC: new Date(at + delta).toISOString(),
      }, {
        now: () => at,
        wait: () => {
          waits++;
        },
      }),
    );
    assert.equal(waits, 0);
  }
  let waits = 0;
  await assert.rejects(
    waitForLedgerObservation({
      snapshotAtUTC: new Date(at + 100).toISOString(),
    }, {
      now: () => at,
      wait: () => {
        waits++;
      },
    }),
  );
  assert(waits > 0 && waits <= 16);
});
const at = Date.parse("2026-11-29T11:00:00Z"),
  observedAt = new Date(at).toISOString();
function fixture() {
  const names = [
    "xfinder-backup-production",
    "xfinder-backup-staging-20261120",
  ];
  const limits = {
    r2ClassA: 1e6,
    r2ClassB: 1e7,
    kvReads: 1e7,
    kvLists: 1e6,
    workerRequests: 1e7,
    workerCpuMs: 3e7,
  };
  return {
    inventory: {
      inventoryComplete: true,
      fileBodiesRead: false,
      observedAt,
      totalStoredBytes: 3250000000,
      buckets: [{ bucketName: names[0], totalStoredBytes: 850000000 }, {
        bucketName: names[1],
        totalStoredBytes: 2400000000,
      }],
    },
    panels: {
      allParticipantsIncluded: true,
      b2: {
        observedAt,
        storageCapUSD: 0,
        downloadCapUSD: .1,
        downloadRemainingLowerBytes: 9e9,
      },
      supabase: {
        observedAt,
        spendCapEnabled: true,
        periodEndUTC: "2026-12-21T00:00:00Z",
        egressLimitBytes: 250e9,
        egressUsedUpperBytes: 3e9,
        pendingUpperBytes: 25e9,
        edgeInvocationsLimit: 2000000,
        edgeInvocationsUsedUpper: 40000,
        edgeInvocationMargin: 100000,
      },
      github: { observedAt },
      cloudflare: {
        observedAt,
        workersPlan: "paid",
        r2StorageClass: "standard",
        cycleStartLowerUTC: "2026-11-21T00:00:00Z",
        cycleEndLowerUTC: "2026-12-21T00:00:00Z",
      },
    },
    github: {
      observedAt,
      repositories: names.map((name) => ({
        name,
        visibility: "public",
        runner: "ubuntu-24.04",
        artifacts: false,
        cache: false,
        workflowsVerified: true,
      })),
    },
    ledger: {
      snapshotAtUTC: observedAt,
      status: "account_budget_observed",
      admission: { ready: true, validUntilUTC: "2026-12-01T00:00:00Z" },
      projectedUpperMicroUSD: 1200000,
      reservedMicroUSD: 200000,
    },
    cloudflare: {
      version: 1,
      status: "cloudflare_account_usage_collected",
      accountId: "251e823769fb08170ddc30eacefa2b6c",
      issuerId: "a".repeat(32),
      observedAt,
      expiresAt: "2027-02-27T02:59:00Z",
      accountWide: true,
      windows: { month: "2026-11-01T00:00:00.000Z" },
      usage: {
        month: Object.fromEntries(CAPACITY_METRICS.map((m) => [m, 100])),
      },
    },
    cloudflarePolicy: {
      verified: true,
      observedAt,
      accountId: "251e823769fb08170ddc30eacefa2b6c",
      allParticipantsIncluded: true,
      metrics: Object.fromEntries(
        CAPACITY_METRICS.map(
          (m) => [m, {
            window: "month",
            since: "2026-11-01T00:00:00.000Z",
            limit: limits[m],
            pendingUpper: 1000,
            planned: m === "workerCpuMs" ? 102400 : 1024,
          }],
        ),
      ),
    },
    profile: {
      allParticipantsIncluded: true,
      productionAttempts: 62,
      stagingAttempts: 62,
      monitorChecks: 5952,
      uploadBytesPerAttempt: 64 * 1048576,
      b2ReadBytesPerAttempt: 872 * 1048576,
      otherMicroUSDPerAttempt: 17000,
      controlReserveMicroUSD: 200000,
      futureRetentionBytes: 2 * 62 * 16 * 1048576,
      accountPartitions: {
        version: 1,
        otherStorageReservedBytes: 1000000000,
        buckets: [
          { name: "xfinder-backup-production", storageCapBytes: 4000000000 },
          {
            name: "xfinder-backup-staging-20261120",
            storageCapBytes: 4000000000,
          },
        ],
      },
      environmentGrowthBytes: Object.fromEntries(
        names.map((n) => [n, 62 * 16 * 1048576]),
      ),
      sourceReadBytesPerAttempt: 128 * 1048576,
    },
  };
}
test("consolidation preserves all dates, prior reservations and disabled controls", () => {
  const input = fixture(),
    before = structuredClone(input),
    r = consolidateSharedCapacity(input, at);
  assert.deepEqual(input, before);
  assert.equal(r.status, "shared_capacity_consolidated");
  assert.equal(r.capacity.allProvidersIncluded, true);
  assert.equal(r.monthlyForecast.perAttemptUpperMicroUSD, 32876);
  assert.equal(r.monthlyForecast.full31DayScenarioMicroUSD, 4276624);
  assert(r.monthlyForecast.projectedMonthUpperMicroUSD < 4500000);
  assert.equal(r.capacity.otherCostUpperMicroUSD, 17000);
  assert.equal(otherProviderForecast(input.cloudflarePolicy), 16965);
  assert.equal(r.runtimeInstallationVerified, false);
  assert.equal(r.captureEnabled, false);
  assert.equal(r.scheduleEnabled, false);
});
for (
  const [name, edit] of [
    ["stale inventory", (x) => x.inventory.observedAt = "2026-11-28T11:00:00Z"],
    [
      "expired admission",
      (x) => x.ledger.admission.validUntilUTC = new Date(at).toISOString(),
    ],
    ["ledger near stop", (x) => x.ledger.projectedUpperMicroUSD = 4499999],
    ["missing participant", (x) => x.profile.allParticipantsIncluded = false],
    ["private runner", (x) => x.github.repositories[0].visibility = "private"],
    ["artifact storage", (x) => x.github.repositories[1].artifacts = true],
    [
      "per environment retention",
      (x) => x.inventory.buckets[1].totalStoredBytes = 3999999999,
    ],
    ["total retention", (x) => x.inventory.totalStoredBytes = 8999999999],
    ["source egress", (x) => x.panels.supabase.egressLimitBytes = 28e9],
    [
      "edge invocations",
      (x) => x.panels.supabase.edgeInvocationsLimit = 100000,
    ],
    ["understated other cost", (x) => x.profile.otherMicroUSDPerAttempt = 1000],
    ["full month over stop", (x) => x.profile.otherMicroUSDPerAttempt = 100000],
    [
      "Cloudflare period headroom",
      (x) => x.cloudflarePolicy.metrics.r2ClassA.limit = 110000,
    ],
    [
      "wrong billing period",
      (x) => x.panels.cloudflare.cycleStartLowerUTC = "2026-10-22T00:00:00Z",
    ],
    [
      "future observation",
      (x) => x.panels.b2.observedAt = new Date(at + 1).toISOString(),
    ],
  ]
) {
  test(name + " blocks without a mutation", () => {
    const x = fixture();
    edit(x);
    const before = structuredClone(x);
    assert.throws(() => consolidateSharedCapacity(x, at));
    assert.deepEqual(x, before);
  });
}
