// Async local doubles preserve the production promise boundary; no external IO.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { consolidateSharedCapacity } from "../shared-capacity-plan.mjs";
import {
  createAutomaticDispatch,
  validateAutomaticCapacity,
} from "../automatic-dispatch.mjs";
import { createBackupCoordinator } from "../coordinator-state.mjs";
import { prepareAutomaticInput } from "../automatic-input.mjs";
import { capacityDecision } from "../policy.mjs";
import { financialPolicyForWorker } from "../financial-worker-policy.mjs";
import { FINANCIAL_INVENTORY_MODE } from "../financial-inventory-basis.mjs";
import { createRuntimeCapacitySources } from "../runtime-capacity-sources.mjs";
import { createAutomaticCapacityRenewal } from "../automatic-capacity-renewal.mjs";
import { createCapacityRuntime } from "../capacity-runtime.mjs";
import { fixture as configFixture } from "../fixture.mjs";

const at = Date.parse("2026-12-03T21:30:00Z");
function fixture() {
  const stamp = new Date(at).toISOString(),
    metrics = {
      r2ClassA: 1e6,
      r2ClassB: 1e7,
      kvReads: 1e7,
      kvLists: 1e6,
      workerRequests: 1e7,
      workerCpuMs: 3e7,
    };
  const names = [
    "xfinder-backup-production",
    "xfinder-backup-staging-20261120",
  ];
  const profile = {
    allParticipantsIncluded: true,
    productionAttempts: 62,
    stagingAttempts: 62,
    monitorChecks: 5952,
    uploadBytesPerAttempt: 64 * 1048576,
    b2ReadBytesPerAttempt: 872 * 1048576,
    sourceReadBytesPerAttempt: 128 * 1048576,
    otherMicroUSDPerAttempt: 17000,
    controlReserveMicroUSD: 200000,
    futureRetentionBytes: 2 * 62 * 16 * 1048576,
    accountPartitions: {
      version: 1,
      otherStorageReservedBytes: 1000000000,
      buckets: names.map((name) => ({ name, storageCapBytes: 4000000000 })),
    },
    environmentGrowthBytes: Object.fromEntries(
      names.map((n) => [n, 62 * 16 * 1048576]),
    ),
  };
  const cfPolicy = {
    verified: true,
    accountId: "251e823769fb08170ddc30eacefa2b6c",
    observedAt: stamp,
    allParticipantsIncluded: true,
    metrics: Object.fromEntries(
      Object.entries(metrics).map(([k, v]) => [k, {
        window: "month",
        since: "2026-12-01T00:00:00.000Z",
        limit: v,
        pendingUpper: 1000,
        planned: k === "workerCpuMs" ? 102400 : 1024,
      }]),
    ),
  };
  const protection = {
    plan: "Pro",
    spendCapEnabled: true,
    allProjectsIncluded: true,
    organizationRef: "a".repeat(20),
    coveredItems: ["egress", "edge_function_invocations"],
    approvalReference: "synthetic-reviewed",
    observedAtUTC: "2026-12-03T20:00:00Z",
    validUntilUTC: "2026-12-21T00:00:00Z",
    periodEndUTC: "2026-12-21T00:00:00Z",
  };
  const env = {
    FINANCIAL_CONTROL_ENABLED: "true",
    REQUIRE_MONTHLY_ADMISSION: "true",
    SUPABASE_BILLING_ORGANIZATION_REF: protection.organizationRef,
    FINANCIAL_POLICY_JSON: JSON.stringify({
      profile,
      cloudflarePolicy: cfPolicy,
      supabaseProtection: protection,
    }),
    CAPACITY_ADMISSION_MODE: FINANCIAL_INVENTORY_MODE,
  };
  const input = {
    inventory: {
      inventoryComplete: true,
      fileBodiesRead: false,
      observedAt: stamp,
      totalStoredBytes: 3250000000,
      buckets: names.map((n, i) => ({
        bucketName: n,
        totalStoredBytes: i ? 2400000000 : 850000000,
      })),
    },
    panels: {
      allParticipantsIncluded: true,
      github: { observedAt: stamp },
      cloudflare: {
        observedAt: stamp,
        workersPlan: "paid",
        r2StorageClass: "standard",
        cycleStartLowerUTC: "2026-12-01T00:00:00.000Z",
        cycleEndLowerUTC: "2027-01-01T00:00:00Z",
      },
    },
    github: {
      observedAt: stamp,
      repositories: names.map(() => ({
        visibility: "public",
        runner: "ubuntu-24.04",
        artifacts: false,
        cache: false,
        workflowsVerified: true,
      })),
    },
    ledger: {
      month: "2026-12",
      status: "account_budget_observed",
      snapshotAtUTC: stamp,
      admission: { ready: true, validUntilUTC: "2027-01-01T00:00:00Z" },
      projectedUpperMicroUSD: 1177394,
      reservedMicroUSD: 177394,
    },
    cloudflare: {
      version: 1,
      status: "cloudflare_account_usage_collected",
      accountId: cfPolicy.accountId,
      issuerId: "a".repeat(32),
      observedAt: stamp,
      expiresAt: "2027-02-01T00:00:00Z",
      accountWide: true,
      windows: { month: "2026-12-01T00:00:00.000Z" },
      usage: {
        month: Object.fromEntries(Object.keys(metrics).map((k) => [k, 100])),
      },
    },
    cloudflarePolicy: cfPolicy,
    profile,
  };
  const policy = () => financialPolicyForWorker(env, { now: () => at });
  const build = () =>
    consolidateSharedCapacity(input, at, { financialPolicy: policy() });
  return { input, env, policy, build };
}

test("one partition policy permits the candidate staging projection and travels unchanged into automatic runner input", () => {
  const f = fixture();
  f.input.inventory.buckets[1].totalStoredBytes = 2900000000;
  f.input.inventory.totalStoredBytes = 3750000000;
  assert.throws(f.build, /capacity_environment_retention_exceeds_guard/);
  f.input.profile.accountPartitions.buckets[0].storageCapBytes = 3000000000;
  f.input.profile.accountPartitions.buckets[1].storageCapBytes = 5000000000;
  const result = f.build();
  assert.deepEqual(
    result.capacity.quota.accountPartitions,
    f.input.profile.accountPartitions,
  );
  assert.equal(result.retention.review.buckets[1].storageCapBytes, 5000000000);
  const config = configFixture(at);
  config.anchors.production.b2Name = "xfinder-backup-production";
  config.anchors.staging.b2Name = "xfinder-backup-staging-20261120";
  const execution = {
    limits: {
      maxUploadBytes: 64 * 1048576,
      maxDestinationBytes: 872 * 1048576,
      maxDumpBytes: 64 * 1048576,
      sourceLimits: { maxBytes: 64 * 1048576, maxRequests: 1024 },
    },
  };
  config.quota.accountPartitions = structuredClone(
    f.input.profile.accountPartitions,
  );
  assert.deepEqual(
    prepareAutomaticInput({ config, execution }, result.capacity, at).config
      .quota.accountPartitions,
    f.input.profile.accountPartitions,
  );
  config.quota.accountPartitions.buckets[0].storageCapBytes = 4000000000;
  config.quota.accountPartitions.buckets[1].storageCapBytes = 4000000000;
  assert.throws(
    () => prepareAutomaticInput({ config, execution }, result.capacity, at),
    /automatic_partition_policy_drift/,
  );
});

test("funded inventory criterion admits without fictional B2 balances or a redated Supabase meter", () => {
  const f = fixture(), before = structuredClone(f.input), r = f.build();
  assert.deepEqual(f.input, before);
  assert.equal(r.capacity.version, 2);
  assert.equal(r.monthlyForecast.projectedMonthUpperMicroUSD, 5125258);
  assert.equal(r.capacity.quota.b2.storageCapUSD, undefined);
  assert.equal(r.capacity.quota.supabaseEgressRemainingBytes, undefined);
  assert.equal(r.capacity.quota.supabase.observedAt, "2026-12-03T20:00:00Z");
  assert.equal(r.capacity.quota.providerBalancesObserved, false);
  assert.equal(r.capacity.quota.availabilityGuaranteed, false);
  assert.equal(validateAutomaticCapacity(r.capacity, at), r.capacity);
  assert.equal(capacityDecision(r.capacity.quota, at).allowed, false);
  const q = structuredClone(r.capacity.quota);
  q.recurringMonthlyBudget = {
    issuer: "shared-backup-ledger-v1",
    operationId: "synthetic-claim",
    monthUTC: "2026-12",
    expiresAt: new Date(at + 60000).toISOString(),
    authorizedDownloadBytes: 872 * 1048576,
    projectedUpperMicroUSD: 1210270,
  };
  assert.equal(capacityDecision(q, at).allowed, true);
  q.recurringMonthlyBudget.projectedUpperMicroUSD = 7200001;
  assert.equal(capacityDecision(q, at).allowed, false);
});

for (
  const [label, edit] of [
    [
      "stale inventory",
      (f) => f.input.inventory.observedAt = "2026-12-01T00:00:00Z",
    ],
    ["uncertain inventory", (f) => f.input.inventory.inventoryComplete = false],
    ["retention", (f) => f.input.inventory.totalStoredBytes = 9e9],
    [
      "private runner",
      (f) => f.input.github.repositories[0].visibility = "private",
    ],
    [
      "unfunded shared ledger",
      (f) => f.input.ledger.projectedUpperMicroUSD = 3300000,
    ],
    [
      "Cloudflare headroom",
      (f) => f.input.cloudflare.usage.month.kvLists = 1e6,
    ],
    [
      "Cloudflare cycle",
      (f) =>
        f.input.panels.cloudflare.cycleStartLowerUTC = "2026-11-22T00:00:00Z",
    ],
  ]
) {
  test(`revised criterion rejects ${label}`, () => {
    const f = fixture();
    edit(f);
    assert.throws(f.build);
  });
}

test("expired review and UTC month rollover cannot reuse a December admission", () => {
  const r = fixture().build();
  assert.throws(() =>
    validateAutomaticCapacity(r.capacity, Date.parse("2026-12-21T00:00:00Z"))
  );
  assert.throws(() =>
    validateAutomaticCapacity(r.capacity, Date.parse("2027-01-01T00:00:00Z"))
  );
  const q = structuredClone(r.capacity.quota);
  q.supabase.observedAt = q.b2.observedAt;
  assert.throws(
    () => validateAutomaticCapacity({ ...r.capacity, quota: q }, at),
    /capacity_protection_date_changed/,
  );
});

test("native B2 reader is enough in reviewed mode; no unsupported limits API is called", async () => {
  const f = fixture();
  let calls = 0;
  const s = createRuntimeCapacitySources({
    ...f.env,
    B2_CAPACITY_READER_KEY: "synthetic-key-value",
    B2_CAPACITY_READER_EXPIRES_AT: "2027-01-01T00:00:00Z",
  }, {
    now: () => at,
    financialPolicy: f.policy,
    b2Capacity: {
      refresh: async () => {
        calls++;
        return {
          status: "b2_capacity_automatic_refresh_complete",
          observation: f.input.inventory,
        };
      },
    },
  });
  assert.equal(s.b2.supported, true);
  const r = await s.b2.collect({ operationId: "synthetic" });
  assert.equal(r.panel, undefined);
  assert.equal(r.basis, "native-inventory-and-ledger");
  assert.equal(calls, 1);
});

test("expired protection or an invalid selector is rejected before B2 IO", async () => {
  for (const invalidMode of [false, true]) {
    const f = fixture();
    let calls = 0;
    if (invalidMode) f.env.CAPACITY_ADMISSION_MODE = "unreviewed-mode";
    else {
      const json = JSON.parse(f.env.FINANCIAL_POLICY_JSON);
      json.supabaseProtection.validUntilUTC = new Date(at).toISOString();
      f.env.FINANCIAL_POLICY_JSON = JSON.stringify(json);
    }
    const sources = createRuntimeCapacitySources({
      ...f.env,
      B2_CAPACITY_READER_KEY: "synthetic-key-value",
      B2_CAPACITY_READER_EXPIRES_AT: "2027-01-01T00:00:00Z",
    }, {
      now: () => at,
      financialPolicy: f.policy,
      b2Capacity: {
        refresh: async () => {
          calls++;
        },
      },
      providers: {
        b2Limits: {
          supported: true,
          collect: async () => {
            calls++;
          },
        },
      },
    });
    await assert.rejects(sources.b2.collect({ operationId: "synthetic" }));
    assert.equal(calls, 0);
  }
});

test("disabled renewal performs no IO; local enabled simulation omits Supabase collection", async () => {
  const f = fixture(), data = new Map();
  let calls = 0, admissions = 0;
  const storage = {
    get: async (k) => data.get(k),
    put: async (k, v) => data.set(k, v),
    delete: async (k) => data.delete(k),
    transaction: async (fn) => fn(storage),
  };
  const env = {
    ...f.env,
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
  };
  const sources = Object.fromEntries(
    ["b2", "github", "cloudflare"].map((n) => [n, {
      supported: true,
      collect: async () => {
        calls++;
        return {
          verified: true,
          allParticipantsIncluded: true,
          observedAt: new Date(at).toISOString(),
        };
      },
    }]),
  );
  const renewal = createAutomaticCapacityRenewal(storage, env, {
    now: () => at,
    financialPolicy: f.policy,
    automatic: { inspectForRenewal: async () => ({ execute: true }) },
    sources,
    admit: async () => {
      admissions++;
      const r = f.build();
      return { status: "capacity_admitted", observedAt: r.capacity.observedAt };
    },
  });
  assert.equal(
    (await renewal.renew()).status,
    "automatic_capacity_renewal_disabled",
  );
  assert.equal(calls, 0);
  env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true";
  env.CAPTURE_ENABLED = "true";
  env.AUTOMATIC_DISPATCH_ENABLED = "true";
  assert.equal((await renewal.renew()).status, "automatic_capacity_renewed");
  assert.equal(calls, 3);
  assert.equal(admissions, 1);
});

test("runner input preserves revised basis and still requires a live funded lease", () => {
  const capacity = fixture().build().capacity;
  const config = configFixture(at);
  config.anchors.production.b2Name = "xfinder-backup-production";
  config.anchors.staging.b2Name = "xfinder-backup-staging-20261120";
  config.quota.accountPartitions = {
    version: 1,
    buckets: [config.anchors.production, config.anchors.staging].map((a) => ({
      name: a.b2Name,
      storageCapBytes: 4000000000,
    })),
    otherStorageReservedBytes: 1000000000,
  };
  const result = prepareAutomaticInput(
    {
      config,
      execution: {
        limits: {
          maxUploadBytes: 64 * 1048576,
          maxDestinationBytes: 872 * 1048576,
          maxDumpBytes: 64 * 1048576,
          sourceLimits: { maxBytes: 64 * 1048576, maxRequests: 1024 },
        },
      },
    },
    capacity,
    at,
  );
  assert.equal(result.config.quota.basis, FINANCIAL_INVENTORY_MODE);
  assert.equal(capacityDecision(result.config.quota, at).allowed, false);
});

test("feed-off runtime refuses the new criterion without IO, reservations or native inventory", async () => {
  const f = fixture();
  let calls = 0;
  const runtime = createCapacityRuntime({ get: async () => undefined }, {
    ...f.env,
    CAPACITY_FEED_ENABLED: "false",
  }, {
    now: () => at,
    financialPolicy: f.policy,
    readB2Inventory: async () => {
      calls++;
      return f.input.inventory;
    },
  });
  await assert.rejects(
    runtime.admit({ operationId: "synthetic" }),
    /capacity_feed_disabled/,
  );
  assert.equal(calls, 0);
  const status = await runtime.status();
  assert.equal(status.admissionMode, FINANCIAL_INVENTORY_MODE);
  assert.equal(status.financialInventoryReview.valid, true);
  assert.equal(
    status.financialInventoryReview.observedAtUTC,
    "2026-12-03T20:00:00Z",
  );
  assert.equal(status.renewalEnabled, false);
  assert.deepEqual(status.validationScope, { enabled: false, active: false });
  assert.equal(calls, 0);
});

test("disabled status reports expired review without throwing, IO or renewing it", async () => {
  const f = fixture();
  let calls = 0;
  const json = JSON.parse(f.env.FINANCIAL_POLICY_JSON);
  json.supabaseProtection.validUntilUTC = new Date(at).toISOString();
  f.env.FINANCIAL_POLICY_JSON = JSON.stringify(json);
  const runtime = createCapacityRuntime({ get: async () => undefined }, f.env, {
    now: () => at,
    financialPolicy: f.policy,
    readB2Inventory: async () => {
      calls++;
    },
  });
  const status = await runtime.status();
  assert.deepEqual(status.financialInventoryReview, { valid: false });
  assert.equal(status.capacityCurrent, false);
  assert.equal(calls, 0);
});

for (const expiresDuringRead of [false, true]) {
  test(
    expiresDuringRead
      ? "expiry during collection prevents admission and retains its spent reserve"
      : "real local admission, concurrent intent/claim and monitor share retained reservations",
    async () => {
      const f = fixture(), data = new Map();
      let clock = at;
      if (expiresDuringRead) {
        const json = JSON.parse(f.env.FINANCIAL_POLICY_JSON);
        json.supabaseProtection.validUntilUTC = new Date(at + 1000)
          .toISOString();
        f.env.FINANCIAL_POLICY_JSON = JSON.stringify(json);
      }
      let tail = Promise.resolve(), inside = false, reads = 0;
      const view = (m) => ({
        get: async (k) => structuredClone(m.get(k)),
        put: async (k, v) => m.set(k, structuredClone(v)),
        delete: async (k) => m.delete(k),
      });
      const storage = {
        ...view(data),
        transaction(fn) {
          const p = tail.then(async () => {
            const copy = new Map(structuredClone([...data]));
            inside = true;
            try {
              const r = await fn(view(copy));
              data.clear();
              for (const x of copy) data.set(...x);
              return r;
            } finally {
              inside = false;
            }
          });
          tail = p.catch(() => {});
          return p;
        },
      };
      data.set("monthly-backup-budget/2026-12", {
        version: 2,
        month: "2026-12",
        observedSpendUpperMicroUSD: 1000000,
        reservedMicroUSD: 177394,
        reservationCount: 5,
      });
      data.set("monthly-backup-admission/2026-12", {
        version: 1,
        month: "2026-12",
        validUntilUTC: "2027-01-01T00:00:00Z",
      });
      const prior = new Date(at - 12 * 3600000).toISOString();
      data.set("success-health", {
        completedAt: prior,
        databaseCapturedAt: prior,
      });
      const cf = f.input.cloudflarePolicy;
      const env = {
        ...f.env,
        CAPACITY_FEED_ENABLED: "true",
        CAPACITY_PROBE_ENABLED: "false",
        CAPTURE_ENABLED: "false",
        AUTOMATIC_DISPATCH_ENABLED: "false",
        CLOUDFLARE_CAPACITY_READER: "synthetic-reader",
        CAPACITY_READER_ISSUER_ID: "a".repeat(32),
        CAPACITY_READER_EXPIRES_AT: "2027-02-01T00:00:00Z",
        CAPACITY_POLICY_JSON: JSON.stringify({
          version: 1,
          monthlyUSD: 5,
          profile: f.input.profile,
          limits: Object.fromEntries(
            Object.entries(cf.metrics).map(([k, v]) => [k, v.limit]),
          ),
          margins: Object.fromEntries(
            Object.entries(cf.metrics).map(([k, v]) => [k, v.pendingUpper]),
          ),
          planned: Object.fromEntries(
            Object.entries(cf.metrics).map(([k, v]) => [k, v.planned]),
          ),
        }),
      };
      const runtime = createCapacityRuntime(storage, env, {
        now: () => clock,
        financialPolicy: () =>
          financialPolicyForWorker(f.env, { now: () => clock }),
        readB2Inventory: async () => {
          assert.equal(inside, false);
          reads++;
          return f.input.inventory;
        },
        collect: async () => {
          assert.equal(inside, false);
          reads++;
          if (expiresDuringRead) clock += 1000;
          return f.input.cloudflare;
        },
      });
      if (expiresDuringRead) {
        await assert.rejects(
          runtime.admit({
            operationId: "synthetic-admission",
            panels: f.input.panels,
            github: f.input.github,
          }),
          /financial_supabase_protection_invalid_or_expired/,
        );
        assert.equal(data.get("automatic/capacity"), undefined);
        assert.equal(
          data.get("monthly-backup-budget/2026-12").reservedMicroUSD,
          177494,
        );
        assert.equal(
          data.get("capacity/blocked").code,
          "financial_supabase_protection_invalid_or_expired",
        );
        return;
      }
      const result = await runtime.admit({
        operationId: "synthetic-admission",
        panels: f.input.panels,
        github: f.input.github,
      });
      assert.equal(result.status, "capacity_admitted");
      assert.equal(reads, 2);
      assert.equal(data.get("automatic/capacity").version, 2);
      assert.equal(
        data.get("monthly-backup-budget/2026-12").reservedMicroUSD,
        177494,
      );
      assert.equal((await runtime.status()).captureEnabled, false);
      assert.equal((await runtime.status()).dispatchEnabled, false);
      const qualified = await runtime.status({
        operationId: "synthetic-admission",
        includeCapacity: true,
      });
      assert.equal(qualified.capacity.version, 2);
      assert.equal(qualified.recordedOperation.phase, "complete");
      assert.equal((await runtime.status()).capacity, undefined);
      await assert.rejects(
        runtime.status({ includeCapacity: true, policy: {} }),
        /capacity_status_scope_rejected/,
      );
      const automatic = createAutomaticDispatch(storage, {
        now: () => at,
        randomUUID: () => "11111111-1111-4111-8111-111111111111",
      });
      assert.equal((await automatic.prepare()).execute, true);
      const p = configFixture(at).anchors.production;
      const coordinator = createBackupCoordinator(storage, {
        projectRef: p.projectRef,
        repository: p.repository,
        now: () => at,
        requireInitialPoint: true,
        requireMonthlyAdmission: true,
        requireAutomaticDispatch: true,
        financialPolicy: f.policy,
      });
      const request = {
        projectRef: p.projectRef,
        repository: p.repository,
        operationId: "gha-123-1-capture",
        dispatchId: "11111111-1111-4111-8111-111111111111",
        leaseMs: 60000,
        maxUploadBytes: 64 * 1048576,
        maxDestinationBytes: 872 * 1048576,
        maxSourceRequests: 1024,
      };
      const claims = await Promise.all(
        Array.from({ length: 8 }, () => coordinator.claim(request)),
      );
      assert.equal(claims.filter((x) => x.execute).length, 1);
      assert.equal(
        data.get("monthly-backup-budget/2026-12").reservedMicroUSD,
        410370,
      );
      assert.equal(
        (await coordinator.monitorState()).budget.reservedMicroUSD,
        410370,
      );
      assert.equal(data.get("automatic/pending").phase, "claimed");
    },
  );
}
