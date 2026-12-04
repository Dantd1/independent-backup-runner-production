// Synthetic storage, export ports and credentials; no provider IO.
// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTOMATIC_R2_EXPORT_BINDINGS,
  createAutomaticR2MetadataAuthority,
  createAutomaticR2MetadataPort,
} from "../automatic-r2-metadata.mjs";
import { createR2MetadataScan } from "../r2-metadata-scan.mjs";
import { R2_METADATA_PURPOSE } from "../r2-metadata-protocol.mjs";
import { r2ResourcePolicyFromTraversal } from "../r2-resource-policy-source.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";
function fixture(mode) {
  let at = Date.parse("2026-12-01T12:00:00Z"),
    tail = Promise.resolve(),
    lists = 0,
    clients = 0,
    disposed = 0;
  const slot = String(Math.floor(at / 900000)),
    parent = "capacity-auto-" + slot,
    id = parent + "-cloudflare-resources",
    month = "2026-12",
    data = new Map();
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
    delete: async (k) => m.delete(k),
  });
  const store = {
    ...view(data),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const r = await fn(view(copy));
        data.clear();
        for (const item of copy) data.set(...item);
        return r;
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  data.set("automatic-renewal/active", parent);
  data.set("automatic-renewal/operation/" + parent, {
    phase: "running",
    source: "cloudflare",
    at,
  });
  data.set("monthly-backup-budget/" + month, {
    version: 2,
    month,
    observedSpendUpperMicroUSD: 1000000,
    reservedMicroUSD: 0,
    reservationCount: 0,
  });
  data.set("monthly-backup-admission/" + month, {
    version: 1,
    month,
    validUntilUTC: "2027-01-01T00:00:00Z",
  });
  const env = {
    BILLING_ACCOUNT_REFERENCE: "synthetic-account",
    R2_RESOURCE_POLICY_COLLECTION_ENABLED: "true",
    R2_METADATA_COORDINATION_ENABLED: "true",
    AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "true",
    CAPTURE_ENABLED: "true",
    AUTOMATIC_DISPATCH_ENABLED: "true",
    COORDINATOR_SITES_KEY: "11".repeat(32),
    COORDINATOR_STAGING_KEY: "synthetic-key-not-hex-".padEnd(43, "x"),
    COORDINATOR_SITES_EXPIRES_AT: "2027-01-01T00:00:00Z",
    COORDINATOR_STAGING_EXPIRES_AT: "2027-01-01T00:00:00Z",
  };
  for (const name of Object.values(AUTOMATIC_R2_EXPORT_BINDINGS)) {
    env[name] = {
      fetch() {
        throw Error("not_called_by_unit_port");
      },
    };
  }
  const now = () => at,
    authority = createAutomaticR2MetadataAuthority(store, env, { now }),
    keys = [];
  const port = createAutomaticR2MetadataPort(store, env, {
    authority,
    now,
    exportClient: ({ key, resourceId, issuerId }) => {
      clients++;
      keys.push(key);
      const role = resourceId.split("-")[0];
      assert.equal(key.length, role === "production" ? 32 : 43);
      assert.equal(issuerId, role === "production" ? "sites" : "staging");
      const scan = createR2MetadataScan({
        resourceId,
        bucketName: "xfinder-sites-" + role,
        environment: role,
        authority,
        now,
        verifyMarker: () => ({
          environment: role,
          r2Bucket: "xfinder-sites-" + role,
        }),
        r2: {
          list: async () => {
            lists++;
            if (mode === "source-failure") throw Error("private_body");
            if (mode === "cancel") env.CAPTURE_ENABLED = "false";
            if (mode === "phase-change") {
              data.set("automatic-renewal/operation/" + parent, {
                phase: "complete",
                at,
              });
            }
            return {
              objects: [{
                key: "private-object",
                size: 7,
                storageClass: "Standard",
              }],
              truncated: false,
            };
          },
        },
      });
      return {
        scan: async (input) => {
          const value = await scan(input);
          if (mode === "stale") {
            value.observedAt = new Date(at - 1800001).toISOString();
          }
          return value;
        },
        dispose: () => {
          disposed++;
        },
      };
    },
  });
  return {
    env,
    store,
    data,
    authority,
    port,
    id,
    parent,
    slot,
    keys,
    now,
    setTime: (n) => at = n,
    stats: () => ({
      lists,
      clients,
      disposed,
      reserved: data.get("monthly-backup-budget/" + month).reservedMicroUSD,
    }),
    scope: (role = "production") => ({
      operationId: "capacity-r2-auto-" + slot + "-" + role,
      resourceId: role + "-sites",
      purpose: R2_METADATA_PURPOSE,
    }),
  };
}
test("automatic pair is scoped to the running slot, budgeted once and fully closed", async () => {
  const f = fixture(),
    r = await f.port.collect({ operationId: f.id }),
    p = r2ResourcePolicyFromTraversal(r, f.id, f.now());
  assert(p.verified);
  assert.equal(f.stats().reserved, 2002);
  assert.equal(f.stats().lists, 2);
  assert.equal(f.stats().disposed, 2);
  assert(f.keys.every((k) => k.every((n) => n === 0)));
  for (const role of ["production", "staging"]) {
    assert(f.data.get("r2-metadata/" + f.scope(role).operationId).closed);
  }
  await assert.rejects(() => f.port.collect({ operationId: f.id }));
  assert.equal(f.stats().reserved, 2002);
  assert.equal(f.stats().lists, 2);
});

test("capacity-only validation traverses both resource summaries with capture and dispatch closed", async () => {
  const f = fixture();
  validationEnv(f.env, f.now(), f.parent);
  f.data.get("automatic-renewal/operation/" + f.parent).capacityOnlyValidation =
    true;
  const result = await f.port.collect({ operationId: f.id });
  assert.equal(result.fileBodiesRead, false);
  assert.equal(result.objectNamesReturned, false);
  assert.equal(result.closures.length, 2);
  assert(result.closures.every((x) => x.closed));
  assert.equal(f.env.CAPTURE_ENABLED, "false");
  assert.equal(f.env.AUTOMATIC_DISPATCH_ENABLED, "false");
  f.setTime(f.now() + 10 * 60000);
  await assert.rejects(f.port.collect({ operationId: f.id }));
  assert.equal(f.stats().lists, 2);
});
for (
  const mode of [
    "missing-active",
    "wrong-active",
    "wrong-source",
    "completed",
    "old",
    "future",
    "wrong-slot",
    "no-admission",
    "budget",
    "missing-binding",
    "expired-key",
    "manual-id",
  ]
) {
  test("automatic scope refuses " + mode + " before R2 reads", async () => {
    const f = fixture();
    switch (mode) {
      case "missing-active":
        f.data.delete("automatic-renewal/active");
        break;
      case "wrong-active":
        f.data.set("automatic-renewal/active", "capacity-auto-1");
        break;
      case "wrong-source":
        f.data.set("automatic-renewal/operation/" + f.parent, {
          phase: "running",
          source: "b2",
          at: f.now(),
        });
        break;
      case "completed":
        f.data.set("automatic-renewal/operation/" + f.parent, {
          phase: "complete",
          at: f.now(),
        });
        break;
      case "old":
        f.setTime(f.now() + 1800001);
        break;
      case "future":
        f.data.set("automatic-renewal/operation/" + f.parent, {
          phase: "running",
          source: "cloudflare",
          at: f.now() + 1,
        });
        break;
      case "wrong-slot":
        f.data.set("automatic-renewal/operation/" + f.parent, {
          phase: "running",
          source: "cloudflare",
          at: f.now() - 900000,
        });
        break;
      case "no-admission":
        f.data.delete("monthly-backup-admission/2026-12");
        break;
      case "budget":
        f.data.get("monthly-backup-budget/2026-12").observedSpendUpperMicroUSD =
          5400000;
        break;
      case "missing-binding":
        delete f.env[AUTOMATIC_R2_EXPORT_BINDINGS.production];
        break;
      case "expired-key":
        f.env.COORDINATOR_STAGING_EXPIRES_AT = new Date(f.now() - 1)
          .toISOString();
        break;
    }
    await assert.rejects(() =>
      f.port.collect({
        operationId: mode === "manual-id"
          ? "capacity-r2-package-20261201-r7-production"
          : f.id,
      })
    );
    assert.equal(f.stats().lists, 0);
    assert.equal(f.stats().reserved, 0);
  });
}
for (
  const name of [
    "R2_RESOURCE_POLICY_COLLECTION_ENABLED",
    "R2_METADATA_COORDINATION_ENABLED",
    "AUTOMATIC_CAPACITY_RENEWAL_ENABLED",
    "CAPTURE_ENABLED",
    "AUTOMATIC_DISPATCH_ENABLED",
  ]
) {
  test(
    "closed " + name + " prevents all source clients and reservations",
    async () => {
      const f = fixture();
      f.env[name] = "false";
      assert.equal(f.port.supported, false);
      await assert.rejects(() => f.port.collect({ operationId: f.id }));
      assert.deepEqual(f.stats(), {
        lists: 0,
        clients: 0,
        disposed: 0,
        reserved: 0,
      });
    },
  );
}
for (const mode of ["source-failure", "cancel", "phase-change"]) {
  test(
    "failure or cancellation closes funded leases and preserves budget: " +
      mode,
    async () => {
      const f = fixture(mode);
      await assert.rejects(
        () => f.port.collect({ operationId: f.id }),
        (e) => !e.message.includes("private_body"),
      );
      assert.equal(f.stats().reserved, 1001);
      assert.equal(f.stats().clients, 1);
      assert(f.data.get("r2-metadata/" + f.scope().operationId).closed);
      assert(f.keys.every((k) => k.every((n) => n === 0)));
    },
  );
}
test("stale source time survives collection and cannot be redated into policy", async () => {
  const f = fixture("stale"), r = await f.port.collect({ operationId: f.id });
  assert.equal(
    r.summaries[0].observedAt,
    new Date(f.now() - 1800001).toISOString(),
  );
  assert.throws(() => r2ResourcePolicyFromTraversal(r, f.id, f.now()));
  assert.equal(f.stats().reserved, 2002);
});
test("transaction rejects context drift before reserve and cross-resource scope", async () => {
  const f = fixture(), original = f.store.transaction;
  f.store.transaction = (fn) => {
    f.data.set("automatic-renewal/active", "other");
    return original(fn);
  };
  await assert.rejects(() => f.authority.reserve(f.scope()));
  assert.equal(f.stats().reserved, 0);
  await assert.rejects(() =>
    f.authority.reserve({ ...f.scope(), resourceId: "staging-sites" })
  );
});
