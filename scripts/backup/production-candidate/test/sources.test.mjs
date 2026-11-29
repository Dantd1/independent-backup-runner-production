import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import {
  createSourceReaders,
  createStagingCompleteSourceReaders,
} from "../sources.mjs";
import { STAGING_REHEARSAL as stage } from "../staging-rehearsal.mjs";
const now = Date.parse("2026-11-25T23:00:00Z");
function setup(change = () => {}, limits = {}, staging = false) {
  const config = fixture(now);
  const target = {
    environment: "staging",
    projectRef: stage.projectRef,
    cfAccount: stage.accountId,
    r2Bucket: stage.r2Bucket,
    kvNamespace: stage.kvNamespace,
    b2Name: "xfinder-backup-staging-20261120",
    b2BucketId: "06ceb12620a1fa94a11f0e15",
    prefix:
      "staging/candidate-integrated-v1/11111111-1111-4111-8111-111111111111/",
  };
  const p = staging ? target : config.anchors.production;
  const readerIds = staging
    ? { storage: "synthetic-stage-storage", sites: "synthetic-stage-sites" }
    : Object.fromEntries(
      ["storage", "sites"].map(
        (kind) => [kind, config.observed.credentials[kind].issuerId],
      ),
    );
  let n = 0, kvReads = 0;
  const calls = [];
  const transport = async (call) => {
    calls.push(call);
    n++;
    let body, headers = {};
    if (call.operation === "metadata") {
      body = {
        environment: p.environment,
        readOnly: true,
        keyId: readerIds[call.source],
        expiresAt: new Date(now + 60000).toISOString(),
        projectRef: p.projectRef,
        r2Bucket: p.r2Bucket,
        kvNamespace: p.kvNamespace,
      };
    } else if (call.operation === "catalog") {
      body = {
        catalog: {
          buckets: [{ id: "private" }],
          objects: [{
            bucket: "private",
            name: "a/b",
            size: 3,
            etag: "object-v1",
          }],
        },
      };
    } else if (call.operation === "sites.catalog") {
      body = {
        objects: [{ key: "site/a", size: 3, etag: "object-v1" }],
        keys: [{ name: "host:demo" }],
      };
    } else if (["storage.get", "r2.get", "kv.get"].includes(call.operation)) {
      body = "abc";
      headers.etag = "object-v1";
      if (call.operation === "kv.get") kvReads++;
    } else throw Error("unexpected operation");
    const result = { body, headers, call, n, kvReads };
    change(result);
    return new Response(
      typeof result.body === "string"
        ? result.body
        : JSON.stringify(result.body),
      { headers: result.headers },
    );
  };
  return {
    calls,
    config,
    target,
    readerIds,
    create: () =>
      (staging ? createStagingCompleteSourceReaders : createSourceReaders)(
        staging ? target : config,
        {
          ...(staging ? { readerIds } : {}),
          request: transport,
          maxRequests: 30,
          maxBytes: 100000,
          maxObjectBytes: 10000,
          now: () => now,
          ...limits,
        },
      ),
  };
}
test("complete staging reader streams every selected kind and preserves incremental descriptors", async () => {
  const s = setup(() => {}, {}, true);
  const consumed = [];
  const result = await s.create().captureSelected({
    prepare: (descriptors) => {
      assert.equal(descriptors.length, 3);
      return descriptors.map((d) => d.id);
    },
    consume: (bytes, descriptor) => {
      consumed.push(descriptor.metadata.kind);
      assert.equal(bytes.toString(), "abc");
    },
  });
  assert.equal(result.records, 3);
  assert.equal(result.selectedRecords, 3);
  assert.deepEqual(consumed.sort(), ["kv", "r2", "storage"]);
  assert.equal(s.calls.filter((c) => c.operation === "kv.get").length, 2);
  assert.equal(result.atomicSnapshotCertified, false);
});

test("complete staging catalog keeps 15246 synthetic records while skipping unchanged file bodies", async () => {
  const s = setup(
    (r) => {
      if (r.call.operation === "catalog") {
        r.body.catalog.objects = Array.from(
          { length: 14891 },
          (_, i) => ({
            bucket: "private",
            name: "synthetic/" + i,
            size: 3,
            etag: "v1",
          }),
        );
      }
      if (r.call.operation === "sites.catalog") {
        r.body.objects = Array.from(
          { length: 318 },
          (_, i) => ({ key: "synthetic/" + i, size: 3, etag: "v1" }),
        );
        r.body.keys = Array.from(
          { length: 37 },
          (_, i) => ({ name: "host:synthetic-" + i }),
        );
      }
    },
    { maxRequests: 100, maxBytes: 8 * 1024 * 1024 },
    true,
  );
  let kvConsumed = 0;
  const result = await s.create().captureSelected({
    prepare: (descriptors) => {
      assert.equal(descriptors.length, 15246);
      assert.equal(new Set(descriptors.map((d) => d.id)).size, 15246);
      return descriptors.filter((d) => d.metadata.kind === "kv").map((d) =>
        d.id
      );
    },
    consume: (_bytes, descriptor) => {
      assert.equal(descriptor.metadata.kind, "kv");
      kvConsumed++;
    },
  });
  assert.equal(result.records, 15246);
  assert.equal(result.skippedObjectReads, 15209);
  assert.equal(kvConsumed, 37);
  assert.equal(s.calls.filter((c) => c.operation === "kv.get").length, 74);
  assert.equal(
    s.calls.some((c) => ["storage.get", "r2.get"].includes(c.operation)),
    false,
  );
});

test("complete staging entry rejects production, missing bindings and crossed reader metadata before object bodies", async () => {
  for (
    const mutate of [
      (m) => m.environment = "production",
      (m) => delete m.projectRef,
      (m) => m.keyId = "other-reader",
      (m) => m.readOnly = false,
      (m) => m.expiresAt = new Date(now).toISOString(),
      (m) => m.kvNamespace = "wrong",
    ]
  ) {
    const s = setup(
      (r) => {
        if (r.call.operation === "metadata") mutate(r.body);
      },
      {},
      true,
    );
    await assert.rejects(s.create().validateReadback());
    assert.equal(s.calls.some((c) => c.operation.endsWith(".get")), false);
  }
  const s = setup(() => {}, {}, true);
  assert.throws(() =>
    createStagingCompleteSourceReaders({
      ...s.target,
      environment: "production",
    }, { readerIds: s.readerIds })
  );
  assert.throws(() =>
    createStagingCompleteSourceReaders(s.target, { readerIds: {} })
  );
  assert.equal(s.calls.length, 0);
});

test("complete staging cannot silently omit oversized objects or exceed its request budget", async () => {
  const oversized = setup(
    (r) => {
      if (r.call.operation === "catalog") {
        r.body.catalog.objects[0].size = 10001;
      }
    },
    {},
    true,
  );
  await assert.rejects(
    oversized.create().validateReadback(),
    /invalid_object_metadata/,
  );
  assert.equal(
    oversized.calls.some((c) => c.operation.endsWith(".get")),
    false,
  );
  const bounded = setup(() => {}, { maxRequests: 1 }, true);
  await assert.rejects(
    bounded.create().validateReadback(),
    /source_request_budget_exceeded/,
  );
  assert.equal(bounded.calls.length, 1);
});

test("source adapters verify all three stores, recatalog and reread KV without writes", async () => {
  const s = setup();
  const result = await s.create().validateReadback();
  assert.equal(result.recordsVerified, 3);
  assert.equal(result.requests, 12);
  assert.equal(result.backupPersisted, false);
  assert.equal(result.atomicSnapshotCertified, false);
  assert(
    s.calls.every((c) =>
      [
        "metadata",
        "catalog",
        "sites.catalog",
        "storage.get",
        "r2.get",
        "kv.get",
      ].includes(c.operation)
    ),
  );
});
test("crossed identity, resource and expiry reject before object bodies", async () => {
  for (
    const mutate of [
      (b) => b.environment = "staging",
      (b) => b.projectRef = "wrong",
      (b) => b.keyId = "another-reader",
      (b) => b.readOnly = false,
      (b) => b.expiresAt = new Date(now).toISOString(),
      (b) => b.kvNamespace = "wrong",
    ]
  ) {
    const s = setup((r) => {
      if (r.call.operation === "metadata") mutate(r.body);
    });
    await assert.rejects(
      s.create().validateReadback(),
      /source_(identity|resource)_rejected/,
    );
    assert.equal(s.calls.filter((c) => c.operation.endsWith(".get")).length, 0);
  }
});
test("catalog duplicates, paths, missing buckets and oversize fail before downloads", async () => {
  for (
    const mutate of [
      (c) => c.objects.push({ ...c.objects[0] }),
      (c) => c.objects[0].name = "../x",
      (c) => c.objects[0].bucket = "missing",
      (c) => c.objects[0].size = 10001,
    ]
  ) {
    const s = setup((r) => {
      if (r.call.operation === "catalog") mutate(r.body.catalog);
    });
    await assert.rejects(s.create().validateReadback());
    assert.equal(s.calls.filter((c) => c.operation.endsWith(".get")).length, 0);
  }
});
test("object length, etag, catalog and KV value drift abort verification", async () => {
  for (
    const mutate of [
      (r) => {
        if (r.call.operation === "storage.get") r.body = "bad-size";
      },
      (r) => {
        if (r.call.operation === "r2.get") r.headers.etag = "changed";
      },
      (r) => {
        if (r.call.operation === "catalog" && r.n > 5) {
          r.body.catalog
            .buckets[0].public = true;
        }
      },
      (r) => {
        if (r.call.operation === "kv.get" && r.kvReads > 1) r.body = "xyz";
      },
    ]
  ) {
    await assert.rejects(
      setup(mutate).create().validateReadback(),
      /source_(object|catalog|kv)_changed/,
    );
  }
});
test("request and byte budgets abort without automatic retry", async () => {
  const limited = setup(() => {}, { maxRequests: 2 });
  await assert.rejects(limited.create().validateReadback(), /request_budget/);
  assert.equal(limited.calls.length, 2);
  const oversized = setup((r) => {
    if (r.call.operation === "storage.get") r.body = "x".repeat(10001);
  });
  await assert.rejects(oversized.create().validateReadback(), /byte_budget/);
  const total = setup(() => {}, { maxBytes: 10000, maxObjectBytes: 10000 });
  // Streamed metadata also counts toward the total, including rejected bytes.
  const large = setup((r) => {
    if (r.call.operation === "metadata") r.body.padding = "x".repeat(10000);
  }, { maxBytes: 10000, maxObjectBytes: 10000 });
  const reader = large.create();
  await assert.rejects(reader.validateReadback(), /byte_budget/);
  assert(reader.usage().bytes > 10000);
  assert.equal(large.calls.length, 1);
  assert(total.create());
});
test("transport diagnostics are suppressed and production mismatch never calls transport", async () => {
  const s = setup();
  s.config.observed.projectRef = s.config.anchors.staging.projectRef;
  assert.throws(s.create, /binding_mismatch/);
  assert.equal(s.calls.length, 0);
  const config = fixture(now);
  const reader = createSourceReaders(config, {
    request: () => {
      throw Error("private diagnostic");
    },
    maxRequests: 5,
    maxBytes: 10000,
    maxObjectBytes: 1000,
  });
  await assert.rejects(
    reader.validateReadback(),
    (e) => e.message === "source_transport_failed",
  );
});
