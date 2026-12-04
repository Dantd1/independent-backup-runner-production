// Async mocks preserve the production storage/network promise boundary.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createB2CapacityRuntime } from "../b2-capacity-runtime.mjs";
import { createCapacityRuntime } from "../capacity-runtime.mjs";
import { createRuntimeCapacitySources } from "../runtime-capacity-sources.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function setup(mode) {
  let at = Date.parse("2026-11-30T14:00:00Z"),
    calls = 0,
    tail = Promise.resolve();
  const data = new Map();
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
        const result = await fn(view(copy));
        data.clear();
        for (const x of copy) data.set(...x);
        return result;
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  data.set("monthly-backup-budget/2026-11", {
    version: 2,
    month: "2026-11",
    observedSpendUpperMicroUSD: 1000000,
    reservedMicroUSD: 0,
    reservationCount: 0,
  });
  data.set("monthly-backup-admission/2026-11", {
    version: 1,
    month: "2026-11",
    validUntilUTC: "2026-12-01T00:00:00Z",
  });
  const buckets = [{ id: "prod", name: "synthetic-production" }, {
    id: "stg",
    name: "synthetic-staging",
  }];
  const env = {
    BILLING_ACCOUNT_REFERENCE: "syntheticaccount",
    B2_CAPACITY_READER_ID: "syntheticid",
    B2_CAPACITY_READER_KEY: "synthetic-private-value-only",
    B2_CAPACITY_READER_EXPIRES_AT: "2027-02-01T00:00:00Z",
    B2_CAPACITY_BUCKETS_JSON: JSON.stringify(buckets),
    B2_CAPACITY_PROBE_ENABLED: "true",
    B2_CAPACITY_COLLECTION_ENABLED: "false",
    CAPTURE_ENABLED: "false",
    AUTOMATIC_DISPATCH_ENABLED: "false",
    B2_CAPACITY_PROBE_ID: "synthetic-probe",
    B2_CAPACITY_PROBE_EXPIRES_AT: new Date(at + 600000).toISOString(),
  };
  const input = {
    operationId: "synthetic-probe",
    participant: "recovery",
    accountReference: env.BILLING_ACCOUNT_REFERENCE,
  };
  const fetcher = async (url) => {
    calls++;
    if (mode === "expires") at += 600001;
    const op = new URL(url).pathname.split("/").at(-1);
    if (op === "b2_authorize_account") {
      return Response.json({
        accountId: env.BILLING_ACCOUNT_REFERENCE,
        authorizationToken: "synthetic-session",
        applicationKeyExpirationTimestamp: Date.parse(
          env.B2_CAPACITY_READER_EXPIRES_AT,
        ),
        apiInfo: {
          storageApi: {
            apiUrl: "https://api001.backblazeb2.com",
            allowed: {
              capabilities: ["listFiles", "listBuckets"],
              buckets: null,
              namePrefix: null,
            },
          },
        },
      });
    }
    if (op === "b2_list_buckets") {
      return Response.json({
        buckets: buckets.map((b) => ({
          bucketId: b.id,
          bucketName: b.name,
          bucketType: "allPrivate",
        })),
      });
    }
    if (op === "b2_list_unfinished_large_files") {
      return Response.json({
        files: mode === "unfinished" ? [{ fileId: "incomplete" }] : [],
      });
    }
    assert.equal(op, "b2_list_file_versions");
    return Response.json({
      files: [{
        fileId: "one",
        fileName: "private-name",
        action: "upload",
        contentLength: 3,
      }],
    });
  };
  const runtime = createB2CapacityRuntime(storage, env, {
    now: () => at,
    fetcher,
  });
  return {
    runtime,
    env,
    input,
    data,
    storage,
    now: () => at,
    advance: (n) => at += n,
    calls: () => calls,
  };
}
test("B2 runtime: complete metered scan, closed lease, immutable timestamp and no admission", async () => {
  const f = setup(), r = await f.runtime.probe(f.input);
  assert.equal(r.status, "b2_capacity_probe_complete");
  assert.equal(r.capacityAdmitted, false);
  assert.equal(f.calls(), 6);
  assert.equal(r.observation.inventoryComplete, true);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    772,
  );
  assert.equal(await f.storage.get("b2-capacity/active"), undefined);
  assert.equal(f.data.has("automatic/capacity"), false);
  assert(!JSON.stringify(r).includes("private-name"));
  assert(!JSON.stringify(r).includes(f.env.B2_CAPACITY_READER_KEY));
  await assert.rejects(
    f.runtime.probe(f.input),
    (e) => e.safeCode === "b2_capacity_operation_already_recorded",
  );
  assert.equal(f.calls(), 6);
  f.advance(1800001);
  await assert.rejects(
    f.runtime.latest(),
    (e) => e.safeCode === "b2_capacity_observation_expired",
  );
});

test("capacity-only validation refreshes B2 metadata with capture and dispatch closed", async () => {
  const f = setup(), id = validationEnv(f.env, f.now());
  f.env.B2_CAPACITY_PROBE_ENABLED = "false";
  f.env.B2_CAPACITY_COLLECTION_ENABLED = "true";
  f.env.CAPACITY_FEED_ENABLED = "true";
  const r = await f.runtime.refresh({ ...f.input, operationId: id + "-b2" });
  assert.equal(r.status, "b2_capacity_automatic_refresh_complete");
  assert.equal(r.observation.fileBodiesRead, false);
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.AUTOMATIC_DISPATCH_ENABLED, "false");
  const calls = f.calls();
  await assert.rejects(
    f.runtime.refresh({ ...f.input, operationId: "capacity-auto-1-b2" }),
  );
  assert.equal(f.calls(), calls);
});
for (
  const mode of [
    "off",
    "expired",
    "override",
    "account",
    "participant",
    "capture",
    "automatic",
    "scope",
  ]
) {
  test("B2 runtime refuses " + mode + " before provider/ledger", async () => {
    const f = setup();
    if (mode === "off") f.env.B2_CAPACITY_PROBE_ENABLED = "false";
    if (mode === "expired") f.advance(600001);
    if (mode === "override") f.input.key = "forbidden";
    if (mode === "account") f.input.accountReference = "another";
    if (mode === "participant") f.input.participant = "runner";
    if (mode === "capture") f.env.CAPTURE_ENABLED = "true";
    if (mode === "automatic") f.env.B2_CAPACITY_COLLECTION_ENABLED = "true";
    if (mode === "scope") f.env.AUTOMATIC_DISPATCH_ENABLED = "true";
    await assert.rejects(f.runtime.probe(f.input));
    assert.equal(f.calls(), 0);
    assert.equal(
      f.data.get("monthly-backup-budget/2026-11").reservationCount,
      0,
    );
  });
}
for (const mode of ["unfinished", "expires"]) {
  test("B2 runtime blocks incomplete scan " + mode, async () => {
    const f = setup(mode);
    await assert.rejects(f.runtime.probe(f.input));
    assert(f.data.has("capacity/blocked"));
    assert(f.data.has("b2-capacity/blocked"));
    assert.equal(f.data.has("b2-capacity/latest"), false);
    assert.equal(
      f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
      772,
    );
    assert.equal(f.data.has("b2-capacity/active"), false);
  });
}
test("native admission cannot accept caller B2 inventory or bypass feed gate", async () => {
  const f = setup();
  let reads = 0;
  const capacity = createCapacityRuntime(f.storage, f.env, {
    now: f.now,
    readB2Inventory: () => {
      reads++;
      return f.runtime.latest();
    },
  });
  await assert.rejects(
    capacity.admit({ ...f.input, inventory: {} }),
    (e) => e.safeCode === "capacity_feed_disabled",
  );
  assert.equal(reads, 0);
  f.env.CAPACITY_FEED_ENABLED = "true";
  await assert.rejects(
    capacity.admit({ ...f.input, inventory: {} }),
    (e) => e.safeCode === "capacity_external_b2_inventory_denied",
  );
  assert.equal(reads, 0);
  await assert.rejects(
    capacity.admit(f.input),
    (e) => e.safeCode === "b2_capacity_observation_expired",
  );
  assert.equal(f.calls(), 0);
});

function automaticMode(f) {
  Object.assign(f.env, {
    B2_CAPACITY_COLLECTION_ENABLED: "true",
    B2_CAPACITY_PROBE_ENABLED: "false",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
    CAPACITY_FEED_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
  });
  f.input.operationId = "capacity-auto-12345-b2";
}
test("automatic B2 uses the real metered reader and caches without capacity admission", async () => {
  const f = setup();
  automaticMode(f);
  const r = await f.runtime.refresh(f.input);
  assert.equal(r.status, "b2_capacity_automatic_refresh_complete");
  assert.equal(r.capacityAdmitted, false);
  assert.equal(f.calls(), 6);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    772,
  );
  assert.equal((await f.runtime.latest()).inventoryComplete, true);
  await assert.rejects(
    f.runtime.refresh(f.input),
    (e) => e.safeCode === "b2_capacity_operation_already_recorded",
  );
  assert.equal(f.calls(), 6);
});
for (
  const key of [
    "B2_CAPACITY_COLLECTION_ENABLED",
    "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
    "CAPACITY_FEED_ENABLED",
    "CAPTURE_ENABLED",
    "AUTOMATIC_DISPATCH_ENABLED",
  ]
) {
  test("automatic B2 refuses closed " + key + " before IO", async () => {
    const f = setup();
    automaticMode(f);
    f.env[key] = "false";
    await assert.rejects(f.runtime.refresh(f.input));
    assert.equal(f.calls(), 0);
    assert.equal(
      f.data.get("monthly-backup-budget/2026-11").reservationCount,
      0,
    );
  });
}
test("automatic B2 rejects operation/credential override and cannot use the manual probe", async () => {
  const f = setup();
  automaticMode(f);
  await assert.rejects(f.runtime.refresh({ ...f.input, key: "forbidden" }));
  await assert.rejects(
    f.runtime.refresh({ ...f.input, operationId: "synthetic-probe" }),
  );
  await assert.rejects(f.runtime.probe(f.input));
  assert.equal(f.calls(), 0);
});
test("native adapter requires separate fresh cap observation and preserves its original date", async () => {
  const f = setup();
  automaticMode(f);
  let limitsCalls = 0;
  const original = new Date(f.now() - 9000).toISOString();
  const sources = createRuntimeCapacitySources(f.env, {
    b2Capacity: f.runtime,
    now: f.now,
    providers: {
      b2Limits: {
        supported: true,
        collect: async () => {
          limitsCalls++;
          return {
            verified: true,
            allParticipantsIncluded: true,
            observedAt: original,
            panel: {
              observedAt: original,
              storageCapUSD: 0,
              downloadCapUSD: 0.1,
            },
          };
        },
      },
    },
  });
  const r = await sources.b2.collect({ operationId: f.input.operationId });
  assert.equal(r.observedAt, original);
  assert.equal(r.panel.observedAt, original);
  assert.equal(limitsCalls, 1);
  assert.equal(f.calls(), 6);
  assert.equal(r.inventory.inventoryComplete, true);
  assert.equal(sources.supabase.supported, false);
  assert.equal(sources.github.supported, false);
  assert.equal(sources.cloudflare.supported, false);
});
test("installed readers do not make a missing or stale B2 cap source supported/current", async () => {
  const f = setup();
  automaticMode(f);
  const absent = createRuntimeCapacitySources(f.env, {
    b2Capacity: f.runtime,
    now: f.now,
  });
  assert.equal(absent.b2.supported, false);
  await assert.rejects(absent.b2.collect({ operationId: f.input.operationId }));
  const stale = createRuntimeCapacitySources(f.env, {
    b2Capacity: f.runtime,
    now: f.now,
    providers: {
      b2Limits: {
        supported: true,
        collect: async () => ({
          verified: true,
          allParticipantsIncluded: true,
          observedAt: new Date(f.now() - 1800001).toISOString(),
          panel: { observedAt: new Date(f.now() - 1800001).toISOString() },
        }),
      },
    },
  });
  await assert.rejects(stale.b2.collect({ operationId: f.input.operationId }));
  assert.equal(f.calls(), 0);
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservationCount, 0);
});
