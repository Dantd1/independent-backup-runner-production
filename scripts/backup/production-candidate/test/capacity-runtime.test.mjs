// Async storage mocks intentionally preserve the production promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCapacityRuntime } from "../capacity-runtime.mjs";
import {
  bindAutomaticClaim,
  createAutomaticDispatch,
  readAutomaticInput,
} from "../automatic-dispatch.mjs";
import { fixture } from "../fixture.mjs";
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

test("expired lazy finance permits capacity status but blocks admission before provider reads", async () => {
  let resolutions = 0;
  const f = setup({
    financialPolicy: () => {
      resolutions++;
      throw Error("financial_supabase_protection_invalid_or_expired");
    },
  });
  await f.runtime.status();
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
