import { test } from "node:test";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import * as age from "age-encryption";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";
import { captureIncrementalArchive } from "../incremental.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import {
  createBatchWriter,
  planBatches,
  restoreBatchSnapshot,
} from "../batches.mjs";
import {
  openRecoveryCache,
  prepareBatchRecoveryCache,
} from "../recovery-cache.mjs";
import { restoreCachedCompleteProductionArchive } from "../production-complete-recovery.mjs";

// These tests may contact only the disposable loopback fixture, never providers.
const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  assert.equal(new URL(url).hostname, "127.0.0.1", "external_network_denied");
  return localFetch(url, options);
};
const MiB = 1048576;
const digest = (b) => createHash("sha256").update(b).digest("hex");
async function setup() {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 1, r2: 1, kv: 1 });
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const c = m.config();
  const destination = createB2Destination(c, {
    keys: f.keys,
    fetcher: f.fetcher,
    maxRequests: 2000,
    maxBytes: 64 * MiB,
    maxUploadBytes: 32 * MiB,
    now: () => m.clock,
  });
  const reader = createB2Reader(c, {
    keys: { Reader: f.keys.Reader },
    fetcher: f.fetcher,
    maxRequests: 2000,
    maxBytes: 64 * MiB,
    maxUploadBytes: 1,
    now: () => m.clock,
  });
  const context = {
    format: "xfinder-postgres-context-v1",
    environment: "production",
    projectRef: c.anchors.production.projectRef,
    catalog: {
      functions: [["public", "synthetic", "", "select 1"]],
      tables: [["public", "fixture"]],
    },
    counts: [{ schema: "public", name: "fixture", rows: "1" }],
    roles: [{ rolname: "synthetic", rolsuper: false }],
    memberships: [],
  };
  const capture = async (
    value = context,
    config = m.config(),
    options = {},
  ) => {
    const active = createB2Destination(config, {
      keys: f.keys,
      fetcher: f.fetcher,
      maxRequests: 2000,
      maxBytes: 64 * MiB,
      maxUploadBytes: 32 * MiB,
      now: () => m.clock,
    });
    try {
      return await captureIncrementalArchive(config, {
        native: {
          ...m.native,
          dumpProfile: "legacy-v1",
          contextReader: () => structuredClone(value),
        },
        request: m.request,
        destination: active,
        recipient,
        keyVersion: "context-v1",
        now: m.clock,
        retainUntil: m.clock + 86400000,
        maxDumpBytes: 32 * MiB,
        sourceLimits: {
          maxRequests: 100,
          maxBytes: 64 * MiB,
          maxObjectBytes: 1024,
          maxKvCacheBytes: 4096,
        },
        maxUploadBytes: 32 * MiB,
        ...options,
      });
    } finally {
      active.close();
    }
  };
  async function cache(snapshot) {
    const store = await openRecoveryCache(c, {
      directory: path.join(f.dir, "context-cache"),
      maxStoredBytes: 32 * MiB,
    });
    await prepareBatchRecoveryCache(c, {
      cache: store,
      source: reader,
      identities: [identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 32 * MiB,
      now: m.clock,
      window: {
        observedAtUTC: new Date(m.clock).toISOString(),
        zeroSpendCapsVerified: true,
        maxBytesForDay: 32 * MiB,
        maxRequestsForDay: 500,
      },
    });
    return store;
  }
  async function restore(snapshot, native) {
    const store = await cache(snapshot), before = reader.usage().requests;
    const result = await restoreCachedCompleteProductionArchive(c, {
      cache: store,
      identities: [identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 32 * MiB,
      now: m.clock,
      restoreNative: native,
    });
    assert.equal(
      reader.usage().requests,
      before,
      "restore_must_use_verified_cache",
    );
    return result;
  }
  async function manual(
    {
      inline = false,
      contextBody,
      contextMeta,
      databaseMeta,
      omit = false,
      duplicate = false,
    } = {},
  ) {
    const dump = Buffer.from("PGDMP synthetic old snapshot"),
      at = new Date(m.clock).toISOString();
    const full = {
      ...structuredClone(context),
      kind: "database",
      capturedAt: at,
    };
    const body = contextBody ?? Buffer.from(JSON.stringify(full));
    const records = [{
      id: "database",
      metadata: databaseMeta ??
        (inline ? full : {
          kind: "database",
          capturedAt: at,
          contextStorage: "separate-v1",
        }),
      size: dump.length,
      contentDigest: digest(dump),
    }];
    const bodies = new Map([["database", dump]]);
    if (!omit && !inline) {
      const meta = contextMeta ??
        {
          kind: "configuration",
          purpose: "database-context",
          contextStorage: "separate-v1",
        };
      for (
        const id of duplicate
          ? ["database-context", "duplicate-context"]
          : ["database-context"]
      ) {
        records.push({
          id,
          metadata: meta,
          size: body.length,
          contentDigest: digest(body),
        });
        bodies.set(id, body);
      }
    }
    const plan = planBatches(c, records, { keyVersion: "manual-context" });
    const writer = createBatchWriter(c, {
      plan,
      destination,
      recipient,
      retainUntil: m.clock + 86400000,
      maxCipherBytes: 32 * MiB,
      manifestPlainLimit: MiB,
      now: m.clock,
    });
    for (const pack of plan.packs) {
      for (const d of pack.descriptors) {
        await writer.append(pack, d, bodies.get(d.id));
      }
    }
    return writer.finish();
  }
  return {
    f,
    m,
    c,
    context,
    identity,
    recipient,
    destination,
    reader,
    capture,
    restore,
    manual,
    close: async () => {
      destination.close();
      reader.close();
      await f.close();
    },
  };
}

test("large real-shaped legacy context is encrypted as payload and restored completely from cache", async () => {
  const x = await setup();
  try {
    x.context.catalog.functions[0][3] = "synthetic SQL ".repeat(120000);
    assert(Buffer.byteLength(JSON.stringify(x.context)) > 1287691);
    const snapshot = await x.capture();
    assert.equal(snapshot.records, 5);
    let contextBytes = 0, headerBytes = 0;
    await restoreBatchSnapshot(x.c, {
      destination: x.reader,
      identities: [x.identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 32 * MiB,
      consume(body, meta) {
        if (meta.kind === "database") {
          headerBytes = Buffer.byteLength(JSON.stringify(meta));
          assert.equal(meta.contextStorage, "separate-v1");
          assert.equal(meta.catalog, undefined);
        }
        if (meta.kind === "configuration") contextBytes = body.length;
      },
    });
    assert(headerBytes < 1024);
    assert(contextBytes > 1287691);
    let savedDump;
    const restored = await x.restore(
      snapshot,
      async (_config, dump, context, transfer) => {
        savedDump = dump;
        assert.equal(
          context.dumpProfile,
          undefined,
          "global reader profile must remain unchanged",
        );
        assert.deepEqual(context.catalog, x.context.catalog);
        assert.deepEqual(context.roles, x.context.roles);
        assert.deepEqual(context.counts, x.context.counts);
        assert.equal(context.capturedAt, new Date(x.m.clock).toISOString());
        const expected = x.m.expected();
        const files = await transfer((body, meta) => {
          assert(
            body.equals(
              expected.get(meta.kind === "r2" ? meta.item.key : meta.item.name),
            ),
          );
          return true;
        });
        assert.equal(files.filesVerified, 3);
        return {
          destinationNetwork: "none",
          destinationRemoved: true,
          tablesVerified: 1,
          rolesRestoredWithoutPasswords: 1,
        };
      },
    );
    assert.equal(restored.status, "cached_complete_production_data_restored");
    assert.equal(restored.filesVerified, 3);
    assert(savedDump.every((b) => b === 0));
  } finally {
    await x.close();
  }
});

test("new reader preserves old inline legacy archives", async () => {
  const x = await setup();
  try {
    const snapshot = await x.manual({ inline: true });
    let calls = 0;
    const result = await x.restore(
      snapshot,
      async (_config, _dump, context, transfer) => {
        calls++;
        assert.deepEqual(context.catalog, x.context.catalog);
        assert.equal(context.contextStorage, undefined);
        await transfer(() => true);
        return {
          destinationNetwork: "none",
          destinationRemoved: true,
          tablesVerified: 1,
          rolesRestoredWithoutPasswords: 1,
        };
      },
    );
    assert.equal(calls, 1);
    assert.equal(result.status, "cached_complete_production_data_restored");
  } finally {
    await x.close();
  }
});

test("context-only changes preserve file packs and skip unchanged file reads", async () => {
  const x = await setup();
  try {
    x.context.catalog.functions[0][3] = "x".repeat(1300000);
    const first = await x.capture(), reads = x.m.objectReads;
    x.m.advance();
    x.context.catalog.functions[0][3] += "changed";
    const second = await x.capture();
    assert.equal(x.m.objectReads, reads);
    assert.equal(second.newPacks, 2);
    assert.equal(second.reusedPacks, first.packs - 2);
  } finally {
    await x.close();
  }
});

for (
  const fault of [
    "missing",
    "duplicate",
    "snapshot",
    "project",
    "profile",
    "unknown-mode",
    "json",
    "oversize",
  ]
) {
  test(
    "separate context rejects " + fault + " before native destination",
    async () => {
      const x = await setup();
      try {
        const context = {
          ...x.context,
          kind: "database",
          capturedAt: new Date(x.m.clock).toISOString(),
        };
        const options = {};
        if (fault === "missing") options.omit = true;
        if (fault === "duplicate") options.duplicate = true;
        if (fault === "snapshot") {
          context.capturedAt = new Date(x.m.clock - 1000).toISOString();
        }
        if (fault === "project") context.projectRef = "x".repeat(20);
        if (fault === "profile") {
          context.dumpProfile = "restricted-v1";
          options.contextMeta = {
            kind: "configuration",
            purpose: "database-context",
            dumpProfile: "restricted-v1",
          };
        }
        if (fault === "unknown-mode") {
          options.databaseMeta = {
            kind: "database",
            capturedAt: context.capturedAt,
            contextStorage: "unknown",
          };
        }
        options.contextBody = fault === "json"
          ? Buffer.from("{")
          : fault === "oversize"
          ? Buffer.alloc(16 * MiB + 1, 32)
          : Buffer.from(JSON.stringify(context));
        const snapshot = await x.manual(options);
        let invoked = false;
        await assert.rejects(
          x.restore(snapshot, () => {
            invoked = true;
            throw Error("native_should_not_open");
          }),
          /production_complete_.*context/,
        );
        assert.equal(invoked, false);
      } finally {
        await x.close();
      }
    },
  );
}

for (const fault of ["context-size", "shared-byte-budget"]) {
  test(
    "writer enforces " + fault + " before source/file reads or upload",
    async () => {
      const x = await setup();
      try {
        x.context.catalog.functions[0][3] = "x".repeat(
          fault === "context-size" ? 16 * MiB : 1500000,
        );
        const config = x.m.config(), options = {};
        if (fault === "shared-byte-budget") {
          config.quota.captureReadBytes = 2 * MiB;
          options.maxDumpBytes = 1024;
          options.sourceLimits = {
            maxRequests: 100,
            maxBytes: MiB,
            maxObjectBytes: 1024,
          };
        }
        await assert.rejects(
          x.capture(x.context, config, options),
          /database_context_budget_rejected/,
        );
        assert.equal(x.f.state.uploads, 0);
        assert.equal(x.m.objectReads, 0);
      } finally {
        await x.close();
      }
    },
  );
}
