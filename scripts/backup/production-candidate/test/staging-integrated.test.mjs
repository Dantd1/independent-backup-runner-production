import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import * as age from "age-encryption";
import { networkFixture } from "./network-fixture.mjs";
import {
  createB2Destination,
  createB2StagingRehearsalDestination,
} from "../b2.mjs";
import {
  createNativeDatabase,
  createStagingNativeDatabase,
} from "../native.mjs";
import {
  captureStagingIntegrated,
  restoreCachedStagingIntegrated,
  restoreStagingIntegrated,
} from "../staging-integrated.mjs";
import { createStagingSourceAdapters } from "../staging-sources.mjs";
import { STAGING_REHEARSAL as s } from "../staging-rehearsal.mjs";
import {
  openRecoveryCache,
  openStagingRecoveryCache,
  prepareStagingBatchRecoveryCache,
  restoreCachedStagingBatchSnapshot,
} from "../recovery-cache.mjs";

async function fixture(run) {
  const f = await networkFixture({ staging: true });
  const target = {
    ...f.config.anchors.production,
    prefix: "staging/candidate-integrated-v1/" + randomUUID() + "/",
  };
  const metadata = {
    readerId: f.config.observed.credentials.destinationReader.issuerId,
    writerId: f.config.observed.credentials.destinationWriter.issuerId,
    observedAtUTC: new Date(f.now).toISOString(),
    storageCapUSD: 0,
    downloadCapUSD: 0,
    storedBytesUpper: 3000000000,
    downloadRemainingBytes: 200000000,
    remaining: { classB: 1000, classC: 1000 },
  };
  const make = (readOnly = false) =>
    createB2StagingRehearsalDestination(target, metadata, {
      keys: readOnly ? { Reader: f.keys.Reader } : f.keys,
      fetcher: f.fetcher,
      now: () => f.now,
      readOnly,
    });
  const bytes = Buffer.from("representative file");
  const catalog = {
    storage: [{
      bucket: "places",
      name: "fixture.jpg",
      size: bytes.length,
      updated: new Date(f.now - 1000).toISOString(),
      etag: '"v1"',
    }],
    r2: [{ key: "fixture.jpg", size: bytes.length, etag: '"v1"' }],
    kv: [{ name: "host:synthetic-staging.sites.example.invalid" }],
  };
  const keys = {
    storage: { keyId: "synthetic-storage", secret: Buffer.alloc(32, 1) },
    sites: { keyId: "synthetic-sites", secret: Buffer.alloc(32, 2) },
  };
  const fetcher = async (url, req) => {
    assert([s.storageEndpoint, s.sitesEndpoint].includes(url));
    const b = JSON.parse(req.body),
      kind = url === s.storageEndpoint ? "storage" : "sites";
    if (b.operation === "metadata") {
      return Response.json({
        environment: "staging",
        readOnly: true,
        keyId: keys[kind].keyId,
        expiresAt: new Date(f.now + 60000).toISOString(),
        r2Bucket: s.r2Bucket,
        kvNamespace: s.kvNamespace,
      });
    }
    if (b.operation === "catalog") {
      return Response.json({ catalog: { objects: catalog.storage } });
    }
    if (b.operation === "sites.catalog") {
      return Response.json({ objects: catalog.r2, keys: catalog.kv });
    }
    return new Response(bytes, { headers: { etag: '"v1"' } });
  };
  const sources = () =>
    createStagingSourceAdapters({ keys, fetcher, now: () => f.now });
  const captureDatabase = async () => ({
    dump: Buffer.from("PGDMP synthetic"),
    context: {
      environment: "staging",
      projectRef: s.projectRef,
      capturedAt: new Date(f.now).toISOString(),
      format: "xfinder-postgres-context-v1",
      counts: [{ rows: "1" }],
      roles: [{ rolname: "test" }],
    },
  });
  const options = {
    captureDatabase,
    recipient: await age.identityToRecipient(
      await age.generateX25519Identity(),
    ),
    retainUntil: f.now + 86400000,
    budget: {
      downloadRemainingBytes: 100000000,
      uploadRemainingBytes: 40000000,
      storedBytes: 3000000000,
      retentionGrowthBytes: 0,
      remainingClassB: 160,
      remainingClassC: 16,
    },
    now: () => f.now,
  };
  try {
    await run({
      f,
      target,
      metadata,
      make,
      sources,
      captureDatabase,
      options,
      catalog,
    });
  } finally {
    await f.close();
  }
}

test("staging opt-in incremental capture reuses unchanged packs and restores changed database and KV independently", async () =>
  fixture(async ({ f, target, make, sources, options, captureDatabase }) => {
    const identity = await age.generateX25519Identity();
    const recipient = await age.identityToRecipient(identity);
    const writer = make();
    try {
      const first = await captureStagingIntegrated(target, {
        ...options,
        recipient,
        sources: sources(),
        destination: writer,
      });
      const next = {
        ...options,
        recipient,
        destination: writer,
        reuseExistingPacks: true,
        reuseEncryption: { recipient, keyVersion: "staging-existing-v1" },
        now: () => f.now + 1000,
        captureDatabase: async () => {
          const db = await captureDatabase();
          db.dump.fill(0);
          return {
            dump: Buffer.from("PGDMP updated complete database"),
            context: {
              ...db.context,
              capturedAt: new Date(f.now + 1000).toISOString(),
            },
          };
        },
      };
      const second = await captureStagingIntegrated(target, {
        ...next,
        sources: sources(),
      });
      assert.equal(second.newPacks, 2);
      assert.equal(second.reusedPacks, first.packs - 2);
      assert(second.forecast.newCipherUpper < first.forecast.newCipherUpper);
      const source = sources();
      const changedKv = {
        ...source,
        async read(record) {
          const bytes = await source.read(record);
          if (record.kind !== "kv") return bytes;
          bytes.fill(0);
          return Buffer.from("updated KV routing value");
        },
      };
      const third = await captureStagingIntegrated(target, {
        ...next,
        sources: changedKv,
      });
      assert.equal(third.newPacks, 1);
      assert.equal(third.reusedPacks, third.packs - 1);
      writer.close();
      const reader = make(true);
      try {
        const cache = await openStagingRecoveryCache(target, {
          directory: path.join(f.dir, "incremental-stage-cache"),
          maxStoredBytes: 4 * 1024 * 1024,
        });
        for (const snapshot of [first, second, third]) {
          const prepared = await prepareStagingBatchRecoveryCache(target, {
            cache,
            source: reader,
            identities: [identity],
            manifestRef: snapshot.manifestRef,
            maxCipherBytes: 4 * 1024 * 1024,
            now: f.now + 1000,
            window: {
              observedAtUTC: new Date(f.now + 1000).toISOString(),
              zeroSpendCapsVerified: true,
              maxBytesForDay: 2 * 1024 * 1024,
              maxRequestsForDay: 100,
            },
          });
          assert.equal(
            prepared.downloads,
            snapshot === first ? first.packs + 1 : snapshot === second ? 3 : 2,
          );
          const restored = await restoreCachedStagingIntegrated(target, {
            cache,
            now: f.now + 1000,
            identities: [identity],
            manifestRef: snapshot.manifestRef,
            maxCipherBytes: 4 * 1024 * 1024,
            restoreDatabase: async (dump, _context, files) => {
              assert.equal(
                dump.toString(),
                snapshot === first
                  ? "PGDMP synthetic"
                  : "PGDMP updated complete database",
              );
              if (snapshot === third) {
                assert.equal(
                  files.find((x) => x.metadata.kind === "kv").bytes.toString(),
                  "updated KV routing value",
                );
              }
              return { syntheticRestore: true };
            },
          });
          assert.equal(restored.restored.syntheticRestore, true);
        }
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  }));

test("staging reuse refuses encryption mismatch, foreign refs, insufficient budget and retention failures without sealing", async () =>
  fixture(async ({ f, target, make, sources, options }) => {
    const writer = make(), recipient = options.recipient;
    const base = {
      ...options,
      destination: writer,
      reuseExistingPacks: true,
      reuseEncryption: { recipient, keyVersion: "staging-existing-v1" },
    };
    try {
      const first = await captureStagingIntegrated(target, {
        ...options,
        destination: writer,
        sources: sources(),
      });
      const uploads = f.state.uploads;
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...base,
          sources: sources(),
          reuseEncryption: {
            recipient: "other-recipient",
            keyVersion: "staging-existing-v1",
          },
        }),
        /staging_reuse_encryption_context_required/,
      );
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...base,
          sources: sources(),
          keyVersion: "staging-next-v2",
        }),
        /staging_reuse_encryption_context_required/,
      );
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...base,
          sources: sources(),
          destination: {
            ...writer,
            inspect: async (name) => ({
              name: name + "foreign",
              size: 1,
              fileId: "synthetic",
              sha1: "a".repeat(40),
            }),
          },
        }),
        /staging_existing_pack_rejected/,
      );
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...base,
          sources: sources(),
          budget: { ...options.budget, remainingClassB: 0 },
        }),
        /staging_integrated_budget_rejected/,
      );
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...base,
          sources: sources(),
          destination: {
            ...writer,
            retain: async () => {
              throw Error("synthetic_retention_failure");
            },
          },
        }),
        /synthetic_retention_failure/,
      );
      assert.equal(f.state.uploads, uploads);
      assert.equal(first.reusedPacks, 0);
    } finally {
      writer.close();
    }
  }));

test("staging cache pins its target, resumes without downloads and restores offline", async () =>
  fixture(async ({ f, target, make, sources, options }) => {
    const identity = await age.generateX25519Identity();
    const writer = make();
    let snapshot;
    try {
      snapshot = await captureStagingIntegrated(target, {
        ...options,
        recipient: await age.identityToRecipient(identity),
        sources: sources(),
        destination: writer,
      });
    } finally {
      writer.close();
    }
    const cacheOptions = {
      directory: path.join(f.dir, "staging-cache"),
      maxStoredBytes: 4 * 1024 * 1024,
    };
    const cache = await openStagingRecoveryCache(target, cacheOptions);
    const reader = createB2StagingRehearsalDestination(target, {
      ...options.budget,
      ...{
        readerId: f.config.observed.credentials.destinationReader.issuerId,
        observedAtUTC: new Date(f.now).toISOString(),
        storageCapUSD: 0,
        downloadCapUSD: 0,
        storedBytesUpper: 3000000000,
        downloadRemainingBytes: 200000000,
        remaining: { classB: 1000, classC: 1000 },
      },
    }, {
      keys: { Reader: f.keys.Reader },
      readOnly: true,
      fetcher: f.fetcher,
      now: () => f.now,
    });
    const inputs = {
      cache,
      source: reader,
      identities: [identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 4 * 1024 * 1024,
      now: f.now,
      window: {
        observedAtUTC: new Date(f.now).toISOString(),
        zeroSpendCapsVerified: true,
        maxBytesForDay: 2 * 1024 * 1024,
        maxRequestsForDay: 100,
      },
    };
    try {
      const ready = await prepareStagingBatchRecoveryCache(target, inputs);
      assert.equal(ready.status, "batch_recovery_cache_ready");
      const repeated = await prepareStagingBatchRecoveryCache(target, inputs);
      assert.equal(repeated.downloads, 0);
      assert.equal(repeated.chargedBytes, ready.chargedBytes);
    } finally {
      reader.close();
    }
    let consumed = 0;
    const restored = await restoreCachedStagingBatchSnapshot(target, {
      ...inputs,
      cache: await openStagingRecoveryCache(target, cacheOptions),
      consume: () => {
        consumed++;
      },
    });
    assert.equal(consumed, 5);
    assert.equal(restored.networkRequests, 0);
    assert.equal(restored.fullServiceRpoRtoCertified, false);
    let nativeCalls = 0;
    const nativeOptions = {
      cache: await openStagingRecoveryCache(target, cacheOptions),
      identities: [identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 4 * 1024 * 1024,
      now: f.now,
      restoreDatabase: async (dump, context, files) => {
        nativeCalls++;
        assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
        assert.equal(context.projectRef, target.projectRef);
        assert.equal(files.length, 3);
        return { syntheticNativeConsumerPassed: true };
      },
    };
    const integrated = await restoreCachedStagingIntegrated(
      target,
      nativeOptions,
    );
    assert.equal(integrated.restored.syntheticNativeConsumerPassed, true);
    assert.equal(integrated.archive.networkRequests, 0);
    assert.equal(nativeCalls, 1);
    await assert.rejects(
      restoreCachedStagingIntegrated(target, {
        ...nativeOptions,
        now: f.now + 86400001,
      }),
      /recovery_database_point_not_recent/,
    );
    assert.equal(nativeCalls, 1);
    let endTime = f.now;
    await assert.rejects(
      restoreCachedStagingIntegrated(target, {
        ...nativeOptions,
        now: () => endTime,
        restoreDatabase: async () => {
          endTime += 86400001;
          return {};
        },
      }),
      /staging_cached_native_point_expired/,
    );
    let retained;
    await assert.rejects(
      restoreCachedStagingIntegrated(target, {
        ...nativeOptions,
        restoreDatabase: async (dump, _context, files) => {
          retained = [dump, ...files.map((x) => x.bytes)];
          throw Error("synthetic_consumer_failure");
        },
      }),
      /synthetic_consumer_failure/,
    );
    assert(retained.every((bytes) => bytes.every((b) => b === 0)));
    await assert.rejects(
      openStagingRecoveryCache(
        { ...target, environment: "production" },
        cacheOptions,
      ),
    );
    await assert.rejects(
      openStagingRecoveryCache({
        ...target,
        prefix: target.prefix.replace(/[^/]+\/$/, randomUUID() + "/"),
      }, cacheOptions),
    );
    await assert.rejects(
      openRecoveryCache({ anchors: { production: target } }, cacheOptions),
    );
  }));

test("isolated stage entries jointly capture a complete database and explicit representative files then cold restore", async () =>
  fixture(async ({ f, target, make, sources, options }) => {
    const identity = await age.generateX25519Identity();
    let writer = make(), reader;
    try {
      const snapshot = await captureStagingIntegrated(target, {
        ...options,
        recipient: await age.identityToRecipient(identity),
        sources: sources(),
        destination: writer,
      });
      assert.equal(snapshot.records, 5);
      assert.equal(snapshot.completeFileCoverageVerified, false);
      writer.close();
      writer = null;
      await f.restart();
      reader = make(true);
      const restored = await restoreStagingIntegrated(target, {
        destination: reader,
        identities: [identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: 10000000,
        restoreDatabase(dump, context, files) {
          assert.equal(dump.subarray(0, 5).toString(), "PGDMP");
          assert.equal(context.environment, "staging");
          assert.equal(files.length, 3);
          return { databaseAndFilesVerified: true };
        },
      });
      assert.equal(
        restored.status,
        "staging_integrated_capture_restore_passed",
      );
      assert.equal(restored.completeFileCoverageVerified, false);
      await assert.rejects(
        reader.put(target.prefix + "other.age", Buffer.from("x"), f.now + 1000),
        /b2_reader_only/,
      );
    } finally {
      writer?.close();
      reader?.close();
    }
  }));

test("staging source adapters allow only fixed read operations and target entries reject production", async () =>
  fixture(async ({ f, target, metadata, sources }) => {
    const client = sources();
    client.close();
    await assert.rejects(client.catalogs(), /staging_source_closed/);
    assert.throws(
      () =>
        createB2StagingRehearsalDestination(
          { ...target, projectRef: "pppppppppppppppppppp" },
          metadata,
          {},
        ),
      /staging_archive_target_rejected/,
    );
    assert.throws(
      () => createB2Destination(f.config, {}),
      /environment_anchor_required/,
    );
    await assert.rejects(
      createNativeDatabase(f.config, {}),
      /environment_anchor_required/,
    );
    await assert.rejects(
      createStagingNativeDatabase({
        environment: "production",
        projectRef: s.projectRef,
        role: "test",
      }, {}),
      /native_staging_target_rejected/,
    );
  }));

test("insufficient budget and source sample drift prevent publishing a stage snapshot", async () =>
  fixture(async ({ f, target, make, sources, options, catalog }) => {
    const d = make();
    try {
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...options,
          sources: sources(),
          destination: d,
          budget: { ...options.budget, downloadRemainingBytes: 1 },
        }),
        /staging_integrated_budget_rejected/,
      );
      assert.equal(f.state.uploads, 0);
      const source = sources();
      let calls = 0;
      const drift = {
        ...source,
        async catalogs() {
          const result = await source.catalogs();
          if (++calls === 2) result.storage[0].etag = '"v2"';
          return result;
        },
      };
      await assert.rejects(
        captureStagingIntegrated(target, {
          ...options,
          sources: drift,
          destination: d,
        }),
        /staging_sample_catalog_drift/,
      );
      assert.equal(f.state.uploads, 0);
    } finally {
      d.close();
    }
  }));
