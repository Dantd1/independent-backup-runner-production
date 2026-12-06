// Async storage mocks intentionally preserve the production promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCapacityRuntime } from "../capacity-runtime.mjs";
import { createAutomaticCapacityRenewal } from "../automatic-capacity-renewal.mjs";
import {
  bindAutomaticClaim,
  createAutomaticDispatch,
  readAutomaticInput,
} from "../automatic-dispatch.mjs";
import { fixture } from "../fixture.mjs";
import { retentionFixture } from "./retention-fixture.mjs";
import {
  requireRetentionFits,
  reviewRetentionProjection,
} from "../retention-review.mjs";
function setup(options = {}) {
  const at = Date.parse("2026-11-29T12:00:00Z"), data = new Map();
  let tail = Promise.resolve(), calls = 0;
  const view = (map) => ({
    get: async (k) => structuredClone(map.get(k)),
    put: async (k, v) => map.set(k, structuredClone(v)),
    delete: async (k) => map.delete(k),
  });
  const storage = {
    ...view(data),
    transaction(fn) {
      const work = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const value = await fn(view(copy));
        data.clear();
        for (const entry of copy) data.set(...entry);
        return value;
      });
      tail = work.catch(() => {});
      return work;
    },
  };
  data.set("monthly-backup-budget/2026-11", {
    version: 2,
    month: "2026-11",
    observedSpendUpperMicroUSD: 1000000,
    reservedMicroUSD: 1000,
    reservationCount: 1,
  });
  data.set("monthly-backup-admission/2026-11", {
    version: 1,
    month: "2026-11",
    validUntilUTC: "2026-12-01T00:00:00Z",
  });
  const env = {
    CAPACITY_FEED_ENABLED: "false",
    CAPACITY_PROBE_ENABLED: "false",
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    CAPACITY_PROBE_ID: "synthetic-probe",
    CAPACITY_PROBE_EXPIRES_AT: new Date(at + 300000).toISOString(),
    CLOUDFLARE_CAPACITY_READER: "synthetic-reader".repeat(4),
    CAPACITY_READER_ISSUER_ID: "a".repeat(32),
    CAPACITY_READER_EXPIRES_AT: "2026-12-01T00:00:00Z",
    CAPACITY_POLICY_JSON: JSON.stringify({
      version: 1,
      monthlyUSD: 5,
      limits: {},
      margins: {},
      planned: {},
      profile: { marker: "installed-policy" },
    }),
  };
  const capacity = {
    version: 1,
    observedAt: new Date(at).toISOString(),
    allParticipantsIncluded: true,
    allProvidersIncluded: true,
    otherCostUpperMicroUSD: 17000,
    quota: fixture(at).quota,
  };
  const input = {
    operationId: "synthetic-admit",
    inventory: { observedAt: new Date(at).toISOString() },
    github: { observedAt: new Date(at).toISOString() },
    panels: Object.fromEntries(
      ["b2", "supabase", "cloudflare", "github"].map(
        (p) => [p, { observedAt: new Date(at).toISOString() }],
      ),
    ),
  };
  const runtime = createCapacityRuntime(storage, env, {
    now: () => at,
    collect: async () => {
      calls++;
      return {
        accountId: "synthetic-account",
        windows: { month: "2026-11-01T00:00:00Z" },
        requests: 4,
      };
    },
    consolidate: (value) => {
      assert(value.ledger.reservedMicroUSD >= 1100);
      assert.deepEqual(value.profile, { marker: "installed-policy" });
      return { capacity, monthlyForecast: {}, retention: {} };
    },
    ...options,
  });
  return {
    at,
    data,
    storage,
    env,
    capacity,
    input,
    runtime,
    calls: () => calls,
  };
}

test("actual KV collection refusal creates a failed admission, preserves its reservation and has no source-phase diagnostic", async () => {
  const f = setup({
    collect: async () => {
      throw Object.assign(Error("synthetic KV refusal"), {
        safeCode: "capacity_kv_metric_missing",
      });
    },
  });
  Object.assign(f.env, {
    CAPACITY_FEED_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
  });
  const sources = Object.fromEntries(
    ["b2", "supabase", "cloudflare", "github"].map(
      (name) => [name, {
        supported: true,
        collect: async () => ({
          verified: true,
          allParticipantsIncluded: true,
          observedAt: new Date(f.at).toISOString(),
        }),
      }],
    ),
  );
  const beforeBudget = structuredClone(
    f.data.get("monthly-backup-budget/2026-11"),
  );
  const renewal = createAutomaticCapacityRenewal(f.storage, f.env, {
    automatic: { inspectForRenewal: async () => ({ execute: true }) },
    sources,
    now: () => f.at,
    admit: ({ operationId }) => f.runtime.admit({ ...f.input, operationId }),
  });
  const r = await renewal.renew(), id = f.data.get("automatic-renewal/active");
  assert.equal(r.code, "capacity_kv_metric_missing");
  assert.equal(r.sourceDiagnostic, undefined);
  const admission = f.data.get("capacity/operation/" + id);
  assert.equal(admission.phase, "failed");
  assert.equal(admission.admit, true);
  assert.equal(admission.code, r.code);
  assert.equal(admission.completedAtUTC, new Date(f.at).toISOString());
  assert.equal(f.data.get("capacity/active-operation"), undefined);
  assert.equal(f.data.get("capacity/last-admission"), undefined);
  assert.equal(f.data.get("automatic/capacity"), undefined);
  assert.equal(
    f.data.get("automatic-renewal/operation/" + id).sourceDiagnostic,
    undefined,
  );
  assert(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD >
      beforeBudget.reservedMicroUSD,
  );
});

test("paused status reads historical native cache without provider IO, writes or redating", async () => {
  const f = setup(), r = retentionFixture(f.at - 86400000);
  f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "false";
  f.data.set("b2-capacity/latest", {
    ...r.inventory,
    secret: "must_not_appear",
  });
  const p = JSON.parse(f.env.CAPACITY_POLICY_JSON);
  p.profile = r.profile;
  f.env.CAPACITY_POLICY_JSON = JSON.stringify(p);
  const before = structuredClone([...f.data]);
  const status = await f.runtime.status({ includeRetentionInventory: true });
  assert.equal(status.retentionInventoryReview.available, true);
  assert.equal(
    status.retentionInventoryReview.snapshot.observationCurrent,
    false,
  );
  assert.equal(
    status.retentionInventoryReview.snapshot.observedAt,
    r.inventory.observedAt,
  );
  assert.equal(status.retentionInventoryReview.capacityAdmitted, false);
  assert.equal(status.capacityCurrent, false);
  assert.equal(f.calls(), 0);
  assert.deepEqual([...f.data], before);
  assert(
    !JSON.stringify(status.retentionInventoryReview).includes(
      "must_not_appear",
    ),
  );
});
for (
  const flag of [
    "CAPTURE_ENABLED",
    "AUTOMATIC_DISPATCH_ENABLED",
    "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
  ]
) {
  test(`retention cache diagnostics reject active ${flag}`, async () => {
    const f = setup();
    f.env[flag] = "true";
    await assert.rejects(
      f.runtime.status({ includeRetentionInventory: true }),
      /retention_diagnostic_requires_paused_capture/,
    );
    assert.equal(f.calls(), 0);
  });
}
test("new status does not invent cache or require a valid candidate policy to expose safe historical bytes", async () => {
  const f = setup();
  f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "false";
  assert.equal(
    (await f.runtime.status({ includeRetentionInventory: true }))
      .retentionInventoryReview.available,
    false,
  );
  f.data.set("b2-capacity/latest", retentionFixture(f.at).inventory);
  const r = (await f.runtime.status({ includeRetentionInventory: true }))
    .retentionInventoryReview;
  assert.equal(r.snapshot.totalStoredBytes, 3750000000);
  assert(r.projectionUnavailableCode);
  assert.equal(r.projection, undefined);
});
test("failed admission preserves a trusted numerical summary and does not publish a new capacity", async () => {
  const r = retentionFixture(Date.parse("2026-11-29T12:00:00Z"));
  r.profile.accountPartitions.buckets.forEach((b) =>
    b.storageCapBytes = 4000000000
  );
  const f = setup({
    consolidate: () =>
      requireRetentionFits(
        reviewRetentionProjection(
          r.inventory,
          r.profile,
          Date.parse(r.inventory.observedAt),
        ),
      ),
  });
  f.env.CAPACITY_FEED_ENABLED = "true";
  await assert.rejects(
    f.runtime.admit(f.input),
    /capacity_environment_retention_exceeds_guard/,
  );
  const op = f.data.get("capacity/operation/" + f.input.operationId);
  assert.equal(op.retentionSummary.buckets[1].headroomBytes, -7296256);
  assert.equal(f.data.get("automatic/capacity"), undefined);
  assert.equal(f.data.get("capacity/active-operation"), undefined);
});

function legacyReadFixture() {
  const f = setup(), prior = "capacity-auto-" + (f.at - 30 * 60000);
  Object.assign(f.env, {
    CAPACITY_LEGACY_READ_OPERATION_ID: prior,
    CAPACITY_LEGACY_READ_FROM_UTC: new Date(f.at).toISOString(),
    CAPACITY_LEGACY_READ_UNTIL_UTC: new Date(f.at + 10 * 60000).toISOString(),
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
  });
  f.data.set("automatic-renewal/active", prior);
  f.data.set("automatic-renewal/operation/" + prior, {
    phase: "failed",
    code: "capacity_metric_limit_required",
    privateField: "synthetic-hidden-value",
  });
  f.data.set("capacity/operation/" + prior, {
    phase: "failed",
    code: "capacity_metric_limit_required",
    admit: true,
  });
  f.data.set("capacity/blocked", {
    code: "capacity_validation_prior_failure_not_reconciled",
    at: f.at - 60000,
  });
  f.data.set("capacity-validation/count/" + prior, 1);
  return { ...f, prior };
}
test("scoped legacy read returns seven allowlisted records without provider IO or state writes", async () => {
  const f = legacyReadFixture(),
    before = structuredClone([...f.data]),
    keys = [];
  const transaction = f.storage.transaction.bind(f.storage);
  f.storage.transaction = (fn) =>
    transaction((tx) =>
      fn({
        get: (k) => {
          keys.push(k);
          return tx.get(k);
        },
        put: () => {
          throw Error("unexpected_write");
        },
        delete: () => {
          throw Error("unexpected_delete");
        },
      })
    );
  const r = await f.runtime.status({
    operationId: f.prior,
    includeLegacyValidation: true,
  });
  assert.equal(r.status, "legacy_capacity_validation_observed");
  assert.equal(r.legacyValidation.activeMatchesPrior, true);
  assert.equal(r.legacyValidation.block.exactLegacyShape, true);
  assert.deepEqual(
    r.legacyValidation.observedLegacyBlock,
    f.data.get("capacity/blocked"),
  );
  assert.equal(r.legacyValidation.reviewApproved, false);
  assert.equal(r.legacyValidation.validationCount, 1);
  assert.equal(keys.length, 7);
  assert.equal(new Set(keys).size, 7);
  assert.equal(f.calls(), 0);
  assert.deepEqual([...f.data], before);
  assert(!JSON.stringify(r).includes("synthetic-hidden-value"));
});
for (
  const mode of [
    "wrong_id",
    "expired",
    "future",
    "unbounded",
    "capture",
    "dispatch",
    "renewal",
    "mixed_request",
    "false_option",
    "extra_field",
  ]
) {
  test(`legacy read rejects ${mode} before any state or provider read`, async () => {
    const f = legacyReadFixture(),
      input = { operationId: f.prior, includeLegacyValidation: true };
    if (mode === "wrong_id") input.operationId = "capacity-auto-1234567890123";
    if (mode === "expired") {
      f.env.CAPACITY_LEGACY_READ_UNTIL_UTC = new Date(f.at).toISOString();
    }
    if (mode === "future") {
      f.env.CAPACITY_LEGACY_READ_FROM_UTC = new Date(f.at + 1).toISOString();
    }
    if (mode === "unbounded") {
      f.env.CAPACITY_LEGACY_READ_UNTIL_UTC = new Date(f.at + 21 * 60000)
        .toISOString();
    }
    if (mode === "capture") f.env.CAPTURE_ENABLED = "true";
    if (mode === "dispatch") f.env.AUTOMATIC_DISPATCH_ENABLED = "true";
    if (mode === "renewal") f.env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true";
    if (mode === "mixed_request") input.includeCapacity = true;
    if (mode === "false_option") input.includeLegacyValidation = false;
    if (mode === "extra_field") input.includeSecrets = true;
    f.storage.get = () => {
      throw Error("unexpected_read");
    };
    f.storage.transaction = () => {
      throw Error("unexpected_transaction");
    };
    await assert.rejects(
      f.runtime.status(input),
      (e) =>
        e.safeCode === "capacity_legacy_read_scope_closed" ||
        e.safeCode === "capacity_status_scope_rejected",
    );
    assert.equal(f.calls(), 0);
  });
}
test("legacy read suppresses unknown codes and fields instead of producing review evidence", async () => {
  const f = legacyReadFixture();
  f.data.set("capacity/blocked", {
    code: "synthetic-hidden-value",
    at: f.at - 60000,
    privateField: "another-hidden-value",
  });
  const r = await f.runtime.status({
    operationId: f.prior,
    includeLegacyValidation: true,
  });
  assert.equal(r.legacyValidation.block.code, "unrecognized");
  assert.equal(r.legacyValidation.block.exactLegacyShape, false);
  assert.equal(r.legacyValidation.observedLegacyBlock, undefined);
  assert(!JSON.stringify(r).includes("hidden-value"));
});

test("expired lazy finance permits capacity status but blocks admission before provider reads", async () => {
  let resolutions = 0;
  const f = setup({
    financialPolicy: () => {
      resolutions++;
      throw Error("financial_supabase_protection_invalid_or_expired");
    },
  });
  assert.equal((await f.runtime.status()).legacyReadVersion, 1);
  assert.equal(resolutions, 0);
  f.env.CAPACITY_FEED_ENABLED = "true";
  await assert.rejects(
    f.runtime.admit(f.input),
    /financial_supabase_protection_invalid_or_expired/,
  );
  assert.equal(resolutions, 1);
  assert.equal(f.calls(), 0);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1000,
  );
});
test("disabled capacity paths do not read providers or reserve funds", async () => {
  const f = setup();
  await assert.rejects(
    f.runtime.probe({ operationId: "synthetic-probe" }),
    /capacity_probe_disabled/,
  );
  await assert.rejects(f.runtime.admit(f.input), /capacity_feed_disabled/);
  assert.equal(f.calls(), 0);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1000,
  );
  assert.equal((await f.runtime.status()).capacityCurrent, false);
});
test("one-time reader probe is atomic and never installs an automatic snapshot", async () => {
  const f = setup();
  f.env.CAPACITY_PROBE_ENABLED = "true";
  const results = await Promise.allSettled(
    [1, 2].map(() => f.runtime.probe({ operationId: "synthetic-probe" })),
  );
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(f.calls(), 1);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1100,
  );
  assert.equal(f.data.get("capacity/active-operation"), undefined);
  assert.equal(f.data.has("automatic/capacity"), false);
});
test("probe cannot run with capture, dispatch, expired window or missing reader", async () => {
  for (
    const edit of [
      (f) => f.env.CAPTURE_ENABLED = "true",
      (f) => f.env.AUTOMATIC_DISPATCH_ENABLED = "true",
      (f) => f.env.CAPACITY_PROBE_EXPIRES_AT = new Date(f.at).toISOString(),
      (f) => delete f.env.CLOUDFLARE_CAPACITY_READER,
    ]
  ) {
    const f = setup();
    f.env.CAPACITY_PROBE_ENABLED = "true";
    edit(f);
    await assert.rejects(f.runtime.probe({ operationId: "synthetic-probe" }));
    assert.equal(f.calls(), 0);
  }
});
test("stale external observations and client-supplied ledger/policy are rejected before network", async () => {
  for (
    const edit of [
      (f) => f.input.inventory.observedAt = "2026-11-28T00:00:00Z",
      (f) => f.input.ledger = {},
      (f) => f.input.profile = {},
      (f) => f.input.cloudflare = {},
    ]
  ) {
    const f = setup();
    f.env.CAPACITY_FEED_ENABLED = "true";
    edit(f);
    await assert.rejects(f.runtime.admit(f.input));
    assert.equal(f.calls(), 0);
  }
});
test("admission uses the account ledger and installed policy inside the same transaction", async () => {
  const f = setup();
  f.env.CAPACITY_FEED_ENABLED = "true";
  f.data.set("capacity/blocked", { code: "previous_failure" });
  const r = await f.runtime.admit(f.input);
  assert.equal(r.status, "capacity_admitted");
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.data.get("automatic/capacity"), f.capacity);
  assert.equal(f.data.has("capacity/blocked"), false);
  assert.equal(f.data.get("capacity/count/2026-11"), 1);
  assert.equal((await f.runtime.status()).capacityCurrent, true);
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.AUTOMATIC_DISPATCH_ENABLED, "false");
});
test("provider failure keeps the reservation, blocks stale fallback and cannot retry the same operation", async () => {
  const f = setup({
    collect: async () => {
      throw Object.assign(Error("hidden-provider-text"), {
        safeCode: "capacity_provider_denied",
      });
    },
  });
  f.env.CAPACITY_FEED_ENABLED = "true";
  f.data.set("automatic/capacity", f.capacity);
  await assert.rejects(f.runtime.admit(f.input), /capacity_provider_denied/);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1100,
  );
  assert.equal(
    f.data.get("capacity/operation/synthetic-admit").phase,
    "failed",
  );
  assert(f.data.has("capacity/blocked"));
  assert.equal((await f.runtime.status()).capacityCurrent, false);
  await assert.rejects(
    f.runtime.admit(f.input),
    /capacity_operation_already_recorded/,
  );
  const observed = await f.runtime.status({ operationId: f.input.operationId });
  assert.equal(observed.recordedOperation.phase, "failed");
  assert.equal(observed.recordedOperation.code, "capacity_provider_denied");
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1100,
  );
  const auto = createAutomaticDispatch(f.storage, { now: () => f.at });
  f.data.set("success-health", {
    completedAt: new Date(f.at - 12 * 3600000).toISOString(),
  });
  await assert.rejects(auto.prepare(), /automatic_capacity_refresh_failed/);
  await assert.rejects(
    bindAutomaticClaim(f.storage, {}, f.at),
    /automatic_capacity_refresh_failed/,
  );
  await assert.rejects(
    readAutomaticInput(f.storage, {}, f.at),
    /automatic_capacity_refresh_failed/,
  );
});
test("missing admission, budget at stop and monthly attempt cap prevent provider reads", async () => {
  for (
    const edit of [
      (f) => f.data.delete("monthly-backup-admission/2026-11"),
      (f) =>
        f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD = 3500000,
      (f) => f.data.set("capacity/count/2026-11", 62),
    ]
  ) {
    const f = setup();
    f.env.CAPACITY_FEED_ENABLED = "true";
    edit(f);
    await assert.rejects(f.runtime.admit(f.input));
    assert.equal(f.calls(), 0);
  }
});

test("the collector receives the billing-cycle boundary from installed policy", async () => {
  let cycle;
  const f = setup({
    collect: (_token, options) => {
      cycle = options.billingCycleStartUTC;
      return Promise.resolve({ requests: 4 });
    },
  });
  f.env.CAPACITY_PROBE_ENABLED = "true";
  const policy = JSON.parse(f.env.CAPACITY_POLICY_JSON);
  policy.cloudflareCycleStartLowerUTC = "2026-11-21T00:00:00.000Z";
  f.env.CAPACITY_POLICY_JSON = JSON.stringify(policy);
  await f.runtime.probe({ operationId: "synthetic-probe" });
  assert.equal(cycle, "2026-11-21T00:00:00.000Z");
});
