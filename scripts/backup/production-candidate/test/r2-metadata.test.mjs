// Async storage/provider fixtures preserve production promise boundaries.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createR2MetadataLeaseAuthority,
  R2_METADATA_PURPOSE,
} from "../r2-metadata-lease.mjs";
import { createR2MetadataScan } from "../r2-metadata-scan.mjs";
import { reconcileMonthlyAdmission } from "../monthly-admission.mjs";
import { createBackupCoordinator } from "../coordinator-state.mjs";

async function setup(mode = "valid") {
  let at = Date.parse("2026-11-30T16:00:00Z"), enabled = mode !== "disabled";
  const data = new Map();
  let tail = Promise.resolve(), sourceCalls = 0, lists = 0;
  // Prototype methods model transactional storage without enumerable methods.
  class Tx {
    constructor(copy) {
      this.copy = copy;
    }
    async get(k) {
      return structuredClone(this.copy.get(k));
    }
    async put(k, v) {
      if (mode === "persist" && k.startsWith("r2-metadata/")) {
        throw Error("private-storage-failure");
      }
      this.copy.set(k, structuredClone(v));
    }
  }
  const store = {
    get: async (k) => structuredClone(data.get(k)),
    transaction(fn) {
      const p = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn(new Tx(copy));
        data.clear();
        for (const [k, v] of copy) data.set(k, v);
        return result;
      });
      tail = p.catch(() => {});
      return p;
    },
  };
  if (mode !== "admission") {
    await reconcileMonthlyAdmission(store, {
      monthUTC: "2026-11",
      providerObservedAtUTC: new Date(at).toISOString(),
      validUntilUTC: "2026-12-01T00:00:00Z",
      reportedMonthSpendUpperMicroUSD: mode === "budget" ? 4499999 : 0,
      requestId: "synthetic-admission",
      coverageRevision: "a".repeat(40),
      coveredParticipants: [
        "monitor",
        "production",
        "recovery",
        "staging",
        "vault",
      ],
    }, at);
  }
  const scope = {
    operationId: "capacity-r2-synthetic",
    resourceId: "production-sites",
    purpose: R2_METADATA_PURPOSE,
  };
  const authority = createR2MetadataLeaseAuthority(store, {
    accountReference: "synthetic-account",
    enabled: () => enabled,
    now: () => at,
    resources: {
      "production-sites": {
        environment: "production",
        bucketName: "synthetic-bucket",
        maxPages: 2,
        maxObjects: 2,
        leaseMs: 60000,
        costUpperMicroUSD: 1000,
        ...(mode === "fenced"
          ? {
            allowedOperationId: scope.operationId,
            notAfterUTC: new Date(at + 1000).toISOString(),
          }
          : {}),
      },
    },
  });
  const object = (
    key = "private-object-name",
    storageClass = "Standard",
    size = 3,
  ) => ({ key, storageClass, size });
  const r2 = {
    async list(options) {
      sourceCalls++;
      lists++;
      assert.equal(options.limit, 1000);
      assert.deepEqual(options.include, []);
      assert(!Object.hasOwn(options, "prefix"));
      if (mode === "provider") throw Error("secret-provider-body");
      if (mode === "expire-list") at += 60001;
      if (mode === "duplicate") {
        return { objects: [object(), object()], truncated: false };
      }
      if (mode === "objects") {
        return {
          objects: [object("one"), object("two"), object("three")],
          truncated: false,
        };
      }
      if (mode === "class") {
        return { objects: [object("one", "Unknown")], truncated: false };
      }
      if (mode === "cursor") {
        return { objects: [], truncated: true, cursor: "same-private-cursor" };
      }
      if (mode === "pages") {
        return {
          objects: [],
          truncated: true,
          cursor: "private-cursor-" + lists,
        };
      }
      if (mode === "partial") return { objects: [], cursor: "private-cursor" };
      if (mode === "empty-page" && lists === 1) {
        return { objects: [], truncated: true, cursor: "private-cursor" };
      }
      return {
        objects: mode === "empty" ? [] : [
          object(
            "private-object-name",
            mode === "ia" ? "InfrequentAccess" : "Standard",
            mode === "ia" ? 0 : 3,
          ),
        ],
        truncated: false,
      };
    },
    get() {
      throw Error("file-body-read-forbidden");
    },
    put() {
      throw Error("writes-forbidden");
    },
  };
  const scan = createR2MetadataScan({
    ...scope,
    bucketName: "synthetic-bucket",
    environment: "production",
    r2,
    authority,
    now: () => at,
    verifyMarker: async () => {
      sourceCalls++;
      if (mode === "expire-marker") at += 60001;
      if (mode === "disable-marker") enabled = false;
      return {
        environment: mode === "marker" ? "staging" : "production",
        r2Bucket: "synthetic-bucket",
      };
    },
  });
  return {
    data,
    store,
    authority,
    scope,
    scan,
    now: () => at,
    sourceCalls: () => sourceCalls,
    lists: () => lists,
    disable: () => {
      enabled = false;
    },
    advance: (ms) => {
      at += ms;
    },
  };
}

for (const mode of ["valid", "ia", "empty", "empty-page"]) {
  test("metadata traversal: " + mode, async () => {
    const f = await setup(mode), result = await f.scan(f.scope);
    assert(result.executed);
    assert.equal(result.policyAdmitted, false);
    assert.equal(result.fileBodiesRead, false);
    assert.equal(result.nonAtomicPagination, true);
    assert.equal(result.standardOnlyObserved, mode !== "ia");
    assert.equal(result.pages, mode === "empty-page" ? 2 : 1);
    assert(!JSON.stringify(result).includes("private-object-name"));
    assert(!JSON.stringify(result).includes("private-cursor"));
    assert(f.data.get("r2-metadata/" + f.scope.operationId).closed);
    assert(f.data.get("shared-consumer/" + f.scope.operationId).closed);
    assert.equal(
      f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
      1001,
    );
    assert.equal(f.data.has("active-operation"), false);
    assert.equal((await f.scan(f.scope)).executed, false);
  });
}
for (const mode of ["disabled", "admission", "budget"]) {
  test("no source IO without " + mode, async () => {
    const f = await setup(mode);
    if (mode === "disabled") {
      await assert.rejects(() => f.scan(f.scope));
    } else assert.equal((await f.scan(f.scope)).executed, false);
    assert.equal(f.sourceCalls(), 0);
    assert.equal(f.data.has("r2-metadata/" + f.scope.operationId), false);
  });
}
for (
  const mode of [
    "marker",
    "expire-marker",
    "disable-marker",
    "expire-list",
    "provider",
    "duplicate",
    "objects",
    "class",
    "cursor",
    "pages",
    "partial",
  ]
) {
  test("failure closes and retains budget: " + mode, async () => {
    const f = await setup(mode);
    await assert.rejects(
      () => f.scan(f.scope),
      (e) => !e.message.includes("secret-provider-body"),
    );
    assert.equal(f.data.get("r2-metadata/" + f.scope.operationId).closed, true);
    assert.equal(
      f.data.get("shared-consumer/" + f.scope.operationId).closed,
      true,
    );
    assert.equal(
      f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
      1001,
    );
    if (["marker", "expire-marker", "disable-marker"].includes(mode)) {
      assert.equal(f.lists(), 0);
    }
  });
}
test("scope, purpose and sequence cannot reuse a capture grant", async () => {
  const f = await setup();
  await assert.rejects(() =>
    f.authority.reserve({ ...f.scope, purpose: "capture" })
  );
  await assert.rejects(() =>
    f.authority.reserve({ ...f.scope, resourceId: "staging-sites" })
  );
  assert((await f.authority.reserve(f.scope)).execute);
  const coordinator = createBackupCoordinator(f.store, {
    projectRef: "a".repeat(20),
    repository: "synthetic/repo",
    now: f.now,
  });
  await assert.rejects(() => coordinator.assertLive(f.scope.operationId));
  await assert.rejects(() =>
    coordinator.authorizeSource({
      operationId: f.scope.operationId,
      kind: "sites",
    })
  );
  await f.authority.consume({ ...f.scope, action: "marker", sequence: 0 });
  await assert.rejects(() =>
    f.authority.consume({ ...f.scope, action: "marker", sequence: 0 })
  );
  await assert.rejects(() =>
    f.authority.consume({ ...f.scope, action: "get", sequence: 1 })
  );
  await assert.rejects(() =>
    f.authority.consume({
      ...f.scope,
      resourceId: "staging-sites",
      action: "list",
      sequence: 1,
    })
  );
  f.disable();
  await assert.rejects(() =>
    f.authority.consume({ ...f.scope, action: "list", sequence: 1 })
  );
  assert((await f.authority.close(f.scope)).closed);
  assert.equal(f.sourceCalls(), 0);
});
test("concurrent duplicate reservations fund at most one metadata traversal", async () => {
  const f = await setup();
  const results = await Promise.all([
    f.authority.reserve(f.scope),
    f.authority.reserve(f.scope),
  ]);
  assert.equal(results.filter((r) => r.execute).length, 1);
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservationCount, 1);
  await f.authority.close(f.scope);
});
test("metadata persistence failure rolls back the shared reservation atomically", async () => {
  const f = await setup("persist");
  await assert.rejects(
    () => f.scan(f.scope),
    (e) => e.safeCode === "r2_metadata_lease_unavailable",
  );
  assert.equal(f.sourceCalls(), 0);
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD, 0);
  assert.equal(f.data.has("shared-consumer/" + f.scope.operationId), false);
});
test("an unconfirmed close cannot return a successful scan", async () => {
  const f = await setup(), close = f.authority.close;
  f.authority.close = async () => {
    throw Error("private-close-response");
  };
  await assert.rejects(
    () => f.scan(f.scope),
    (e) => e.safeCode === "r2_metadata_closure_pending",
  );
  assert.equal(
    f.data.get("monthly-backup-budget/2026-11").reservedMicroUSD,
    1001,
  );
  assert.equal((await f.scan(f.scope)).executed, false);
  await close(f.scope);
});
test("probe resource pins one operation and deadline without preventing cleanup", async () => {
  const f = await setup("fenced");
  await assert.rejects(() =>
    f.authority.reserve({ ...f.scope, operationId: "capacity-r2-other" })
  );
  const r = await f.authority.reserve(f.scope);
  assert(r.execute);
  assert.equal(r.grant.expiresAt, f.now() + 1000);
  f.advance(1001);
  await assert.rejects(() =>
    f.authority.consume({ ...f.scope, action: "marker", sequence: 0 })
  );
  f.disable();
  assert((await f.authority.close(f.scope)).closed);
  assert.equal(f.sourceCalls(), 0);
  assert.equal(f.data.get("monthly-backup-budget/2026-11").reservationCount, 1);
});
