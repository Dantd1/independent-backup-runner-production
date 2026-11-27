import { test } from "node:test";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { seedSourceBatches } from "../seed.mjs";
import { captureIncrementalArchive } from "../incremental.mjs";
import { restoreBatchSnapshot } from "../batches.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";

async function setup(run) {
  const f = await networkFixture(), m = incrementalFixture(f);
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const sourceLimits = {
    maxRequests: 1000,
    maxBytes: 1000000,
    maxObjectBytes: 1024,
  };
  const options = () => ({
    request: m.request,
    recipient,
    keyVersion: "v1",
    now: m.clock,
    retainUntil: m.clock + 30 * 86400000,
    sourceLimits,
    maxUploadBytes: 1000000,
    batchOptions: { bucketCount: 8, targetPlainBytes: 256000 },
  });
  async function execute(seed = true, extra = {}, changeConfig = () => {}) {
    const c = m.config();
    changeConfig(c);
    const destination = createB2Destination(c, {
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => m.clock,
      maxRequests: 1000,
      maxBytes: 10000000,
      maxUploadBytes: 10000000,
    });
    try {
      return await (seed ? seedSourceBatches : captureIncrementalArchive)(c, {
        ...options(),
        destination,
        maxNewPacks: 2,
        native: m.native,
        maxDumpBytes: 1024,
        ...extra,
      });
    } finally {
      destination.close();
    }
  }
  try {
    await run({ f, m, identity, recipient, execute, options });
  } finally {
    await f.close();
  }
}

test("bounded seed windows resume without an index and final capture uses a fresh database", async () =>
  setup(async ({ f, m, execute, identity }) => {
    let windows = 0, total = 0, result;
    do {
      result = await execute();
      total += result.newPacks;
      windows++;
      assert(result.newPacks <= 2);
      assert.equal(result.snapshotPublished, false);
      assert.equal(result.databaseCaptured, false);
      assert(windows < 20);
      if (result.pendingPacks) {
        m.advance();
        await f.restart();
      }
    } while (result.pendingPacks);
    assert(windows > 1);
    assert(total > 2);
    assert.equal(f.state.uploads, total);
    const before = m.objectReads;
    const repeated = await execute();
    assert.equal(repeated.status, "source_batches_already_present");
    assert.equal(m.objectReads, before);
    m.advance();
    const snapshot = await execute(false);
    assert.equal(snapshot.newPacks, 1);
    assert.equal(snapshot.capturedAt, new Date(m.clock).toISOString());
    assert.equal(m.objectReads, before);
    const reader = createB2Reader(m.config(), {
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
      maxRequests: 1000,
      maxBytes: 10000000,
      maxUploadBytes: 10000000,
    });
    let records = 0;
    const expected = m.expected();
    try {
      await restoreBatchSnapshot(m.config(), {
        destination: reader,
        identities: [identity],
        manifestRef: snapshot.manifestRef,
        maxCipherBytes: 10000000,
        consume(bytes, metadata) {
          records++;
          if (metadata.kind !== "database") {
            assert(
              bytes.equals(
                expected.get(
                  metadata.kind === "r2"
                    ? metadata.item.key
                    : metadata.item.name,
                ),
              ),
            );
          }
        },
      });
      assert.equal(records, m.records);
    } finally {
      reader.close();
    }
  }));

test("insufficient seed window uploads and reads no Storage/R2 bodies", async () =>
  setup(async ({ f, m, execute }) => {
    const result = await execute(true, {}, (c) => {
      c.quota.downloadRemainingBytes = 150000;
    });
    assert.equal(result.status, "seed_window_too_small");
    assert.equal(f.state.uploads, 0);
    assert.equal(m.objectReads, 0);
  }));

test("stale quotas and invalid window limits fail before source access", async () =>
  setup(async ({ f, m, execute }) => {
    let requests = 0;
    const request = (...args) => {
      requests++;
      return m.request(...args);
    };
    await assert.rejects(
      execute(true, { request }, (c) => {
        c.quota.b2.observedAt = "2000-01-01T00:00:00Z";
      }),
      /seed_preflight_rejected/,
    );
    await assert.rejects(
      execute(true, { request, maxNewPacks: 0 }),
      /seed_limits_required/,
    );
    assert.equal(requests, 0);
    assert.equal(f.state.uploads, 0);
  }));

test("catalog drift cannot report a successful seed or seal a snapshot", async () =>
  setup(async ({ m, execute }) => {
    let catalog = 0;
    await assert.rejects(
      execute(true, {
        request(args) {
          if (args.operation === "catalog" && ++catalog === 2) {
            m.change("storage/0");
          }
          return m.request(args);
        },
      }),
      /source_catalog_changed/,
    );
  }));

test("changed and deleted sources after seeding cannot be reused as a stale final catalog", async () =>
  setup(async ({ m, execute }) => {
    await execute(true, { maxNewPacks: 100 });
    m.advance();
    m.change("storage/0");
    m.remove("r2/0");
    const before = m.objectReads, snapshot = await execute(false);
    assert(snapshot.newPacks > 1);
    assert.equal(snapshot.records, m.records);
    assert(m.objectReads > before);
  }));

test("retention verification failure cannot report successful seeding", async () =>
  setup(async ({ f, execute }) => {
    f.state.mode = "retention-missing";
    await assert.rejects(execute());
  }));

test("new key version never reuses old seeded ciphertext", async () =>
  setup(async ({ m, execute }) => {
    await execute(true, { maxNewPacks: 100 });
    m.advance();
    const result = await execute(true, { keyVersion: "v2", maxNewPacks: 1 });
    assert.equal(result.existingPacks, 0);
    assert.equal(result.newPacks, 1);
  }));
