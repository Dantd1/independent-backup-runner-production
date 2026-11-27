import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../fixture.mjs";
import { withDatabaseSnapshot } from "../database.mjs";
import { simulateIntegratedRecovery } from "../integrated.mjs";
const now = Date.parse("2026-11-25T23:00:00Z");
function setup() {
  const config = fixture(now),
    p = config.anchors.production,
    state = { open: false, dumps: 0, calls: [] };
  const audit = {
    marker: { environment: "production", project_ref: p.projectRef },
    role: config.observed.credentials.database.issuerId,
    read_only: "on",
    isolation: "repeatable read",
    version: 170006,
    write_grants: 0,
    unexpected_memberships: 0,
    unsafe_definers: 0,
    privileges: {
      super: false,
      bypass: true,
      createRole: false,
      createDb: false,
      replication: false,
      expires: true,
    },
  };
  const snapshot = {
    snapshot: "00000003-0000001A-1",
    captured_at: new Date(now).toISOString(),
  };
  const sql = {
    async begin(mode, fn) {
      assert.equal(mode, "isolation level repeatable read read only");
      state.open = true;
      try {
        return await fn({
          async unsafe(query) {
            state.calls.push(query);
            if (query.startsWith("set local")) return [];
            if (query.includes("pg_export_snapshot")) return [snapshot];
            return [audit];
          },
        });
      } finally {
        state.open = false;
      }
    },
  };
  const dump = async (id, options) => {
    assert(state.open);
    assert.equal(id, snapshot.snapshot);
    assert(options.transactionReadOnly);
    assert(options.excludeSchemas.includes("vault"));
    assert(!options.signal.aborted);
    state.signal = options.signal;
    state.dumps++;
    state.dumpBytes = Buffer.from("synthetic database");
    return state.dumpBytes;
  };
  const request = async ({ source, operation }) => {
    if (operation === "metadata") {
      return Response.json({
        environment: "production",
        readOnly: true,
        projectRef: p.projectRef,
        keyId: config.observed.credentials[source].issuerId,
        expiresAt: new Date(now + 60000).toISOString(),
        r2Bucket: p.r2Bucket,
        kvNamespace: p.kvNamespace,
      });
    }
    if (operation === "catalog") {
      return Response.json({
        catalog: {
          buckets: [{ id: "private" }],
          objects: [{
            bucket: "private",
            name: "a",
            size: 3,
            etag: "version-1",
          }],
        },
      });
    }
    if (operation === "sites.catalog") {
      return Response.json({
        objects: [{ key: "a", size: 3, etag: "version-1" }],
        keys: [{ name: "a" }],
      });
    }
    return new Response("abc", { headers: { etag: "version-1" } });
  };
  return {
    config,
    audit,
    snapshot,
    state,
    sql,
    dump,
    request,
    now,
    maxDumpBytes: 1024,
    sourceLimits: { maxRequests: 20, maxBytes: 65536, maxObjectBytes: 1024 },
  };
}
test("long dumps keep the exported transaction alive and heartbeat failure stops consumption", async () => {
  for (const fail of [false, true]) {
    const f = setup();
    let beats = 0, consumed = false;
    const sql = {
      begin: (mode, callback) =>
        f.sql.begin(mode, (tx) =>
          callback({
            unsafe: (query) => {
              if (query === "select 1") {
                beats++;
                return fail
                  ? Promise.reject(Error("synthetic"))
                  : Promise.resolve([]);
              }
              return tx.unsafe(query);
            },
          })),
    };
    const task = withDatabaseSnapshot(f.config, {
      ...f,
      sql,
      heartbeatMs: 5,
      dump: async (...args) => {
        await new Promise((r) => setTimeout(r, 40));
        return f.dump(...args).catch(() => Buffer.from("synthetic"));
      },
    }, () => {
      consumed = true;
    });
    if (fail) await assert.rejects(task);
    else await task;
    assert(beats > 0);
    assert.equal(consumed, !fail);
    assert.equal(f.state.open, false);
  }
});

test("snapshot remains open through dump and consumer, then closes and wipes plaintext", async () => {
  const f = setup();
  let held;
  const result = await withDatabaseSnapshot(
    f.config,
    f,
    async (bytes, context) => {
      assert(f.state.open);
      held = bytes;
      assert.equal(context.snapshotConsistentDatabaseOnly, true);
      assert.equal(context.globalSnapshotCertified, false);
      return "consumed";
    },
  );
  assert.equal(result, "consumed");
  assert(!f.state.open);
  assert(f.state.signal.aborted);
  assert(held.every((byte) => byte === 0));
  assert.equal(f.state.calls.length, 3);
});
test("database marker, role and unsafe privilege failures stop before exporting a snapshot", async () => {
  for (
    const mutate of [
      (a) => a.marker.environment = "staging",
      (a) => a.marker.project_ref = "wrong",
      (a) => a.role = "wrong",
      (a) => a.read_only = "off",
      (a) => a.isolation = "read committed",
      (a) => a.write_grants = 1,
      (a) => a.unexpected_memberships = 1,
      (a) => a.unsafe_definers = 1,
      (a) => a.privileges.super = true,
      (a) => a.privileges.bypass = false,
      (a) => a.privileges.createRole = true,
      (a) => a.privileges.createDb = true,
      (a) => a.privileges.replication = true,
      (a) => a.privileges.expires = false,
    ]
  ) {
    const f = setup();
    mutate(f.audit);
    await assert.rejects(
      withDatabaseSnapshot(f.config, f, () => {}),
      /database_(source_identity|read_only_audit)_rejected|production_native_capability_review_required/,
    );
    assert.equal(f.state.dumps, 0);
    assert(!f.state.open);
    assert(!f.state.calls.some((q) => q.includes("pg_export_snapshot")));
  }
});
test("invalid snapshot, oversize dump and consumer failure leave no transaction or plaintext", async () => {
  const invalid = setup();
  invalid.snapshot.snapshot = "untrusted;command";
  await assert.rejects(
    withDatabaseSnapshot(invalid.config, invalid, () => {}),
    /snapshot_rejected/,
  );
  assert.equal(invalid.state.dumps, 0);
  const oversized = setup();
  oversized.maxDumpBytes = 1;
  await assert.rejects(
    withDatabaseSnapshot(oversized.config, oversized, () => {}),
    /dump_limit/,
  );
  assert(oversized.state.dumpBytes.every((b) => b === 0));
  const failed = setup();
  await assert.rejects(
    withDatabaseSnapshot(failed.config, failed, () => {
      throw Error("private diagnostic");
    }),
    (e) => e.message === "database_snapshot_failed",
  );
  assert(!failed.state.open);
  assert(failed.state.dumpBytes.every((b) => b === 0));
});
test("crossed config fails before any SQL call", async () => {
  const f = setup();
  f.config.observed.projectRef = f.config.anchors.staging.projectRef;
  await assert.rejects(
    withDatabaseSnapshot(f.config, f, () => {}),
    /binding_mismatch/,
  );
  assert.equal(f.state.calls.length, 0);
});
test("database and all object adapters integrate into a verified encrypted memory archive", async () => {
  const f = setup();
  const result = await simulateIntegratedRecovery(f.config, f);
  assert.equal(result.recordsVerified, 4);
  assert.equal(result.sourceUsage.requests, 12);
  assert(result.encryptedManifestVerified);
  assert(result.simulatedCommitAfterRestore);
  assert.equal(result.liveCaptureEnabled, false);
  assert.equal(result.fullServiceRpoRtoCertified, false);
  assert(f.state.dumpBytes.every((b) => b === 0));
});
test("corruption, missing retention or cipher budget cannot publish a simulated commit", async () => {
  for (const fault of ["corrupt", "retention_missing", "budget"]) {
    const f = setup();
    f.fault = fault;
    if (fault === "budget") f.maxCipherBytes = 1;
    await assert.rejects(simulateIntegratedRecovery(f.config, f), (e) => {
      assert.equal(e.simulatedCommitPublished, false);
      return true;
    });
    assert(!f.state.open);
    assert(f.state.dumpBytes.every((b) => b === 0));
  }
});
