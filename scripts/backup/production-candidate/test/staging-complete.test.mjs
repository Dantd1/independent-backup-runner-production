import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import * as age from "age-encryption";
import { networkFixture } from "./network-fixture.mjs";
import { createB2StagingRehearsalDestination } from "../b2.mjs";
import { createStagingCompleteSourceTransport } from "../staging-sources.mjs";
import { captureCompleteStagingArchive } from "../staging-complete.mjs";
import {
  seedCompleteStagingSourceBatches,
  seedReservedCompleteStagingSourceBatches,
} from "../staging-seed.mjs";
import { restoreCachedCompleteStagingArchive } from "../staging-complete-recovery.mjs";
import {
  openStagingRecoveryCache,
  prepareStagingBatchRecoveryCache,
  restoreCachedStagingBatchSnapshot,
} from "../recovery-cache.mjs";
import { STAGING_REHEARSAL as s } from "../staging-rehearsal.mjs";
async function fixture(run) {
  const f = await networkFixture({ staging: true });
  const target = {
    ...f.config.anchors.production,
    prefix: "staging/candidate-integrated-v1/" + randomUUID() + "/",
  };
  let clock = f.now;
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const keys = {
    storage: { keyId: "synthetic-storage", secret: Buffer.alloc(32, 1) },
    sites: { keyId: "synthetic-sites", secret: Buffer.alloc(32, 2) },
  };
  const state = {
    calls: [],
    mode: "normal",
    db: "PGDMP first complete database",
    kv: "first",
    buffers: [],
    writes: [],
  };
  const metadata = {
    readerId: f.config.observed.credentials.destinationReader.issuerId,
    writerId: f.config.observed.credentials.destinationWriter.issuerId,
    observedAtUTC: new Date(f.now).toISOString(),
    storageCapUSD: 0,
    downloadCapUSD: 0,
    storedBytesUpper: 3e9,
    downloadRemainingBytes: 2e8,
    remaining: { classB: 1000, classC: 1000 },
  };
  const makeDestination = (readOnly) =>
    createB2StagingRehearsalDestination(target, metadata, {
      keys: readOnly ? { Reader: f.keys.Reader } : f.keys,
      readOnly,
      fetcher: f.fetcher,
      now: () => clock,
      maxBytes: 8 * 1024 * 1024,
    });
  const transports = [];
  function transport() {
    let catalogs = 0;
    const t = createStagingCompleteSourceTransport({
      keys,
      now: () => clock,
      limits: {
        maxRequests: 100,
        maxBytes: 2 * 1024 * 1024,
        maxObjectBytes: 1024,
      },
      fetcher: async (url, request) => {
        assert([s.storageEndpoint, s.sitesEndpoint].includes(url));
        const source = url === s.storageEndpoint ? "storage" : "sites",
          body = JSON.parse(request.body);
        assert(
          request.headers["x-backup-signature"] ===
            createHmac("sha256", keys[source].secret).update(
              String(clock) + "\n" + request.body,
            ).digest("hex"),
        );
        state.calls.push(body.operation);
        let result;
        if (body.operation === "metadata") {
          result = {
            environment: "staging",
            readOnly: true,
            keyId: keys[source].keyId,
            expiresAt: new Date(clock + 60000).toISOString(),
            projectRef: s.projectRef,
            r2Bucket: s.r2Bucket,
            kvNamespace: s.kvNamespace,
          };
        } else if (body.operation === "catalog") {
          catalogs++;
          result = {
            catalog: {
              buckets: [{ id: "private" }],
              objects: Array.from(
                { length: 3 },
                (_, i) => ({
                  bucket: "private",
                  name: "file-" + i,
                  size: 3,
                  etag: state.mode === "drift" && catalogs > 1
                    ? '"v2"'
                    : '"v1"',
                }),
              ),
            },
          };
        } else if (body.operation === "sites.catalog") {
          result = {
            objects: Array.from(
              { length: 2 },
              (_, i) => ({ key: "site-" + i, size: 3, etag: '"v1"' }),
            ),
            keys: state.mode === "drop-kv"
              ? [{ name: "host:one" }]
              : [{ name: "host:one" }, { name: "host:two" }],
          };
        } else {result = body.operation === "kv.get"
            ? state.kv + body.name
            : "abc";}
        return new Response(
          typeof result === "string" ? result : JSON.stringify(result),
          { headers: { etag: '"v1"' } },
        );
      },
    });
    transports.push(t);
    return t;
  }
  const destination = makeDestination(false);
  const options = () => ({
    captureDatabase: async () => {
      const dump = Buffer.from(state.db);
      state.buffers.push(dump);
      return {
        dump,
        context: {
          format: "xfinder-postgres-context-v1",
          environment: "staging",
          projectRef: s.projectRef,
          capturedAt: new Date(clock).toISOString(),
          counts: [{ rows: "1" }],
          roles: [{ rolname: "synthetic" }],
        },
      };
    },
    transport: transport(),
    readerIds: { storage: keys.storage.keyId, sites: keys.sites.keyId },
    sourceLimits: {
      maxRequests: 100,
      maxBytes: 2 * 1024 * 1024,
      maxObjectBytes: 1024,
      maxKvCacheBytes: 1024,
    },
    destination: {
      ...destination,
      async put(name, bytes, until) {
        state.writes.push(name);
        return destination.put(name, bytes, until);
      },
    },
    recipient,
    keyVersion: "staging-complete-v1",
    now: () => clock,
    retainUntil: clock + 86400000,
    budget: {
      observedAtUTC: new Date(clock).toISOString(),
      zeroSpendCapsVerified: true,
      downloadRemainingBytes: 100000000,
      storedBytes: 3e9,
      retentionGrowthBytes: 0,
      remainingClassB: 160,
      remainingClassC: 16,
    },
    batchOptions: { bucketCount: 4 },
  });
  try {
    await run({
      f,
      target,
      state,
      options,
      destination,
      identity,
      recipient,
      transports,
      makeDestination,
      advance: () => {
        clock += 1000;
      },
      clock: () => clock,
    });
  } finally {
    transports.forEach((t) => t.close());
    destination.close();
    await f.close();
  }
}
test("reserved staging seed persists its allowance before transfer and refuses replay or a second full allocation", async () =>
  fixture(async (x) => {
    const amounts = {
      downloadBytes: 2000000,
      classB: 160,
      classC: 16,
      storageBytes: 2000000,
    };
    const reservation = {
      directory: path.join(x.f.dir, "window-ledger"),
      requestId: "first-window",
      observation: {
        observedAtUTC: new Date(x.clock()).toISOString(),
        zeroSpendCapsVerified: true,
        remaining: amounts,
      },
      amounts,
    };
    const opts = () => ({
      ...x.options(),
      maxNewPacks: 1,
      reservation,
      reuseEncryption: {
        recipient: x.recipient,
        keyVersion: "staging-complete-v1",
      },
    });
    const first = await seedReservedCompleteStagingSourceBatches(
      x.target,
      opts(),
    );
    assert.equal(first.status, "staging_source_packs_preseeded");
    assert.equal(first.newPacks, 1);
    assert.equal(first.snapshotPublished, false);
    const before = x.state.calls.length, uploads = x.f.state.uploads;
    assert.equal(
      (await seedReservedCompleteStagingSourceBatches(x.target, opts()))
        .executed,
      false,
    );
    await assert.rejects(
      seedReservedCompleteStagingSourceBatches(x.target, {
        ...opts(),
        reservation: { ...reservation, requestId: "second-window" },
      }),
      /local_budget_exhausted/,
    );
    assert.equal(x.state.calls.length, before);
    assert.equal(x.f.state.uploads, uploads);
  }));

test("staging seed windows upload no manifest, resume without resending files and final capture uses current catalog", async () =>
  fixture(async (x) => {
    const seedOptions = () => ({
      ...x.options(),
      maxNewPacks: 2,
      reuseEncryption: {
        recipient: x.recipient,
        keyVersion: "staging-complete-v1",
      },
    });
    let result, windows = 0, newPacks = 0;
    do {
      result = await seedCompleteStagingSourceBatches(x.target, seedOptions());
      windows++;
      newPacks += result.newPacks;
      assert.equal(result.snapshotPublished, false);
      assert.equal(result.databaseCaptured, false);
      assert(windows <= 10);
      x.advance();
    } while (result.pendingPacks > 0);
    assert(windows > 1);
    assert.equal(newPacks, result.totalPacks);
    assert.equal(x.state.buffers.length, 0);
    assert.equal(
      x.state.writes.some((name) =>
        name.includes("/snapshots/") || name.includes("/health/")
      ),
      false,
    );
    const before = x.f.state.uploads;
    const repeated = await seedCompleteStagingSourceBatches(
      x.target,
      seedOptions(),
    );
    assert.equal(repeated.status, "staging_source_packs_already_present");
    assert.equal(x.f.state.uploads, before);
    x.advance();
    x.state.mode = "drop-kv";
    x.state.kv = "after-seed";
    const snapshot = await captureCompleteStagingArchive(x.target, {
      ...x.options(),
      reuseExistingPacks: true,
      reuseEncryption: {
        recipient: x.recipient,
        keyVersion: "staging-complete-v1",
      },
    });
    assert.equal(snapshot.records, 8);
    assert.equal(snapshot.sourceProof.skippedObjectReads, 5);
    assert.equal(
      x.state.calls.filter((op) => ["storage.get", "r2.get"].includes(op))
        .length,
      5,
    );
    const reader = x.makeDestination(true);
    try {
      const cache = await openStagingRecoveryCache(x.target, {
        directory: path.join(x.f.dir, "seed-final-cache"),
        maxStoredBytes: 4 * 1024 * 1024,
      });
      await prepareStagingBatchRecoveryCache(x.target, {
        cache,
        source: reader,
        identities: [x.identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: 4 * 1024 * 1024,
        now: x.clock(),
        window: {
          observedAtUTC: new Date(x.clock()).toISOString(),
          zeroSpendCapsVerified: true,
          maxBytesForDay: 4 * 1024 * 1024,
          maxRequestsForDay: 100,
        },
      });
      let records = 0, kv = 0;
      await restoreCachedStagingBatchSnapshot(x.target, {
        cache,
        identities: [x.identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: 4 * 1024 * 1024,
        now: x.clock(),
        consume: (bytes, meta) => {
          records++;
          if (meta.kind === "kv") {
            kv++;
            assert.equal(meta.item.name, "host:one");
            assert(bytes.toString().startsWith("after-seed"));
          }
        },
      });
      assert.equal(records, 8);
      assert.equal(kv, 1);
    } finally {
      reader.close();
    }
  }));

test("insufficient staging seed window reads no file bodies and never captures the database", async () =>
  fixture(async (x) => {
    const result = await seedCompleteStagingSourceBatches(x.target, {
      ...x.options(),
      maxNewPacks: 2,
      maxUploadBytes: 1,
      reuseEncryption: {
        recipient: x.recipient,
        keyVersion: "staging-complete-v1",
      },
    });
    assert.equal(result.status, "staging_seed_window_too_small");
    assert.equal(result.newPacks, 0);
    assert.equal(x.f.state.uploads, 0);
    assert.equal(x.state.buffers.length, 0);
    assert.equal(
      x.state.calls.some((op) => ["storage.get", "r2.get"].includes(op)),
      false,
    );
  }));

test("staging seed refuses stale budgets and encryption mismatch; drift cannot publish a snapshot", async () => {
  await fixture(async (x) => {
    for (const stale of [true, false]) {
      const opts = {
        ...x.options(),
        maxNewPacks: 2,
        reuseEncryption: {
          recipient: x.recipient,
          keyVersion: "staging-complete-v1",
        },
      };
      if (stale) {
        opts.budget.observedAtUTC = new Date(x.clock() - 1800001).toISOString();
      } else opts.reuseEncryption.recipient = "other";
      await assert.rejects(seedCompleteStagingSourceBatches(x.target, opts));
    }
    assert.equal(x.state.calls.length, 0);
    assert.equal(x.f.state.uploads, 0);
  });
  await fixture(async (x) => {
    x.state.mode = "drift";
    await assert.rejects(
      seedCompleteStagingSourceBatches(x.target, {
        ...x.options(),
        maxNewPacks: 2,
        reuseEncryption: {
          recipient: x.recipient,
          keyVersion: "staging-complete-v1",
        },
      }),
      /source_catalog_changed/,
    );
    assert.equal(
      x.state.writes.some((name) =>
        name.includes("/snapshots/") || name.includes("/health/")
      ),
      false,
    );
    assert.equal(x.state.buffers.length, 0);
  });
});

async function readyCache(x) {
  const snapshot = await captureCompleteStagingArchive(x.target, x.options());
  const cache = await openStagingRecoveryCache(x.target, {
    directory: path.join(x.f.dir, "native-complete-cache"),
    maxStoredBytes: 4 * 1024 * 1024,
  });
  const reader = x.makeDestination(true);
  try {
    await prepareStagingBatchRecoveryCache(x.target, {
      cache,
      source: reader,
      identities: [x.identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 4 * 1024 * 1024,
      now: x.clock(),
      window: {
        observedAtUTC: new Date(x.clock()).toISOString(),
        zeroSpendCapsVerified: true,
        maxBytesForDay: 4 * 1024 * 1024,
        maxRequestsForDay: 100,
      },
    });
  } finally {
    reader.close();
  }
  return {
    cache,
    identities: [x.identity],
    manifestRef: snapshot.manifestRef,
    maxCipherBytes: 4 * 1024 * 1024,
    now: x.clock,
  };
}

test("complete cached restore writes every file serially through a disposable native consumer without provider access", async () =>
  fixture(async (x) => {
    const input = await readyCache(x),
      files = [],
      directory = path.join(x.f.dir, "native-complete-files");
    let retainedDump, networkCalls = 0;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      networkCalls++;
      throw Error("offline_only");
    };
    try {
      const result = await restoreCachedCompleteStagingArchive(x.target, {
        ...input,
        restoreDatabase: async (dump, context, transferFiles) => {
          retainedDump = dump;
          assert.equal(dump.toString(), "PGDMP first complete database");
          assert.equal(context.projectRef, x.target.projectRef);
          await mkdir(directory);
          try {
            const summary = await transferFiles(async (bytes, meta) => {
              assert(["storage", "r2", "kv"].includes(meta.kind));
              const name = path.join(directory, String(files.length));
              files.push(name);
              await writeFile(name, bytes);
              assert.deepEqual(await readFile(name), bytes);
              return true;
            });
            assert.equal(summary.manifestFilesVerified, 7);
          } finally {
            for (const name of files) await unlink(name);
            await rmdir(directory);
          }
          return {
            destinationNetwork: "none",
            destinationRemoved: true,
            tablesVerified: 260,
            rolesRestoredWithoutPasswords: 19,
          };
        },
      });
      assert.equal(result.manifestFilesVerified, 7);
      assert.equal(result.manifestRecordsVerified, 9);
      assert.equal(result.wholeSourceCoverageIndependentlyVerified, false);
      assert.equal(result.fullServiceRpoRtoCertified, false);
      assert.equal(networkCalls, 0);
      assert(retainedDump.every((byte) => byte === 0));
    } finally {
      globalThis.fetch = previousFetch;
    }
  }));

test("file acknowledgement failure wipes the database and cannot report a complete native recovery", async () =>
  fixture(async (x) => {
    const input = await readyCache(x);
    let retainedDump, cleanup = false;
    await assert.rejects(
      restoreCachedCompleteStagingArchive(x.target, {
        ...input,
        restoreDatabase: async (dump, _context, transferFiles) => {
          retainedDump = dump;
          try {
            await transferFiles(async () => false);
          } finally {
            cleanup = true;
          }
        },
      }),
      /staging_complete_recovery_file_not_verified/,
    );
    assert(cleanup);
    assert(retainedDump.every((byte) => byte === 0));
  }));

test("stale points and file budgets fail before native effects; omitted transfer or cleanup proof never passes", async () =>
  fixture(async (x) => {
    const input = await readyCache(x);
    let calls = 0;
    for (
      const patch of [{ now: x.clock() + 86400001 }, { maxFiles: 6 }, {
        maxTotalFileBytes: 1,
      }]
    ) {
      await assert.rejects(
        restoreCachedCompleteStagingArchive(x.target, {
          ...input,
          ...patch,
          restoreDatabase: async () => {
            calls++;
          },
        }),
      );
    }
    assert.equal(calls, 0);
    const nativeProof = {
      destinationNetwork: "none",
      destinationRemoved: true,
      tablesVerified: 260,
      rolesRestoredWithoutPasswords: 19,
    };
    await assert.rejects(
      restoreCachedCompleteStagingArchive(x.target, {
        ...input,
        restoreDatabase: async () => nativeProof,
      }),
      /transfer_incomplete/,
    );
    await assert.rejects(
      restoreCachedCompleteStagingArchive(x.target, {
        ...input,
        restoreDatabase: async (_dump, _context, transfer) => {
          await transfer(async () => true);
          return { ...nativeProof, destinationRemoved: false };
        },
      }),
      /native_proof_required/,
    );
    let clock = x.clock();
    await assert.rejects(
      restoreCachedCompleteStagingArchive(x.target, {
        ...input,
        now: () => clock,
        restoreDatabase: async (_dump, _context, transfer) => {
          await transfer(async () => true);
          clock += 86400001;
          return nativeProof;
        },
      }),
      /point_expired/,
    );
  }));

test("complete staging pipeline signs source reads, captures all records, reuses files and restores both points through cache", async () =>
  fixture(async (x) => {
    const first = await captureCompleteStagingArchive(x.target, x.options());
    assert.equal(first.records, 9);
    assert.equal(first.sourceProof.records, 7);
    assert.equal(first.healthPublished, false);
    x.advance();
    x.state.db = "PGDMP second complete database";
    x.state.kv = "second";
    const second = await captureCompleteStagingArchive(x.target, {
      ...x.options(),
      reuseExistingPacks: true,
      reuseEncryption: {
        recipient: x.recipient,
        keyVersion: "staging-complete-v1",
      },
    });
    assert.equal(second.sourceProof.skippedObjectReads, 5);
    assert.equal(
      x.state.calls.filter((op) => ["storage.get", "r2.get"].includes(op))
        .length,
      5,
    );
    assert(second.reusedPacks > 0);
    assert(x.state.buffers.every((b) => b.every((value) => value === 0)));
    for (const transport of x.transports) {
      await assert.rejects(
        transport.request({ source: "storage", operation: "metadata" }),
      );
    }
    const reader = x.makeDestination(true);
    try {
      const cache = await openStagingRecoveryCache(x.target, {
        directory: path.join(x.f.dir, "complete-cache"),
        maxStoredBytes: 4 * 1024 * 1024,
      });
      for (const snapshot of [first, second]) {
        const prepared = await prepareStagingBatchRecoveryCache(x.target, {
          cache,
          source: reader,
          identities: [x.identity],
          manifestRef: snapshot.manifestRef,
          maxCipherBytes: 4 * 1024 * 1024,
          now: x.clock(),
          window: {
            observedAtUTC: new Date(x.clock()).toISOString(),
            zeroSpendCapsVerified: true,
            maxBytesForDay: 4 * 1024 * 1024,
            maxRequestsForDay: 100,
          },
        });
        assert.equal(prepared.status, "batch_recovery_cache_ready");
        let records = 0;
        const result = await restoreCachedStagingBatchSnapshot(x.target, {
          cache,
          identities: [x.identity],
          manifestRef: snapshot.manifestRef,
          maxCipherBytes: 4 * 1024 * 1024,
          now: x.clock(),
          consume: (bytes, meta) => {
            records++;
            if (meta.kind === "database") {
              assert.equal(
                bytes.toString(),
                snapshot === first
                  ? "PGDMP first complete database"
                  : "PGDMP second complete database",
              );
            }
            if (meta.kind === "kv") {
              assert(
                bytes.toString().startsWith(
                  snapshot === first ? "first" : "second",
                ),
              );
            }
          },
        });
        assert.equal(records, 9);
        assert.equal(result.networkRequests, 0);
      }
    } finally {
      reader.close();
    }
  }));
test("complete pipeline refuses stale caps or insufficient budget and closes transport without sealing", async () => {
  for (const stale of [true, false]) {
    await fixture(async (x) => {
      const options = x.options();
      if (stale) {
        options.budget.observedAtUTC = new Date(x.clock() - 1800001)
          .toISOString();
      } else options.budget.downloadRemainingBytes = 1;
      await assert.rejects(captureCompleteStagingArchive(x.target, options));
      assert.equal(x.f.state.uploads, 0);
      assert(x.state.buffers.every((b) => b.every((value) => value === 0)));
      await assert.rejects(
        options.transport.request({ source: "storage", operation: "metadata" }),
      );
    });
  }
});
test("source drift, foreign scope and mismatched encryption cannot publish a complete manifest", async () => {
  await fixture(async (x) => {
    x.state.mode = "drift";
    await assert.rejects(
      captureCompleteStagingArchive(x.target, x.options()),
      /source_catalog_changed/,
    );
    assert.equal(
      x.state.writes.some((name) => name.includes("/snapshots/")),
      false,
    );
    assert.equal(
      x.state.writes.some((name) => name.includes("/health/")),
      false,
    );
    assert(x.state.buffers.every((b) => b.every((value) => value === 0)));
  });
  await fixture(async (x) => {
    const opts = x.options();
    await assert.rejects(
      captureCompleteStagingArchive(
        { ...x.target, environment: "production" },
        opts,
      ),
    );
    assert.equal(x.state.calls.length, 0);
    await assert.rejects(
      opts.transport.request({ source: "storage", operation: "metadata" }),
    );
    await assert.rejects(
      captureCompleteStagingArchive(x.target, {
        ...x.options(),
        reuseExistingPacks: true,
        reuseEncryption: { recipient: "other", keyVersion: "wrong" },
      }),
    );
    assert.equal(x.f.state.uploads, 0);
  });
});
