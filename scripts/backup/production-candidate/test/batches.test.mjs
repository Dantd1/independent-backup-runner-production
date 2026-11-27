import { test } from "node:test";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { captureIncrementalArchive } from "../incremental.mjs";
import { batchBudget, planBatches, restoreBatchSnapshot } from "../batches.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";
const limits = {
  maxRequests: 4000,
  maxBytes: 256 * 1024 * 1024,
  maxUploadBytes: 256 * 1024 * 1024,
};
async function capture(f, m, recipient, extra = {}) {
  const config = m.config(),
    d = createB2Destination(config, {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => m.clock,
    });
  try {
    const result = await captureIncrementalArchive(config, {
      native: m.native,
      request: m.request,
      destination: d,
      recipient,
      keyVersion: "v1",
      now: m.clock,
      retainUntil: m.clock + 30 * 86400000,
      maxDumpBytes: 1024,
      sourceLimits: {
        maxRequests: 40000,
        maxBytes: 64 * 1024 * 1024,
        maxObjectBytes: 1024,
      },
      maxUploadBytes: 128 * 1024 * 1024,
      batchOptions: { bucketCount: 64, targetPlainBytes: 256 * 1024 },
      ...extra,
    });
    return { ...result, actualUsage: d.usage() };
  } finally {
    d.close();
  }
}
async function restore(f, m, snapshot, identities, expected) {
  const reader = createB2Reader(m.config(), {
    ...limits,
    keys: { Reader: f.keys.Reader },
    fetcher: f.fetcher,
    now: () => m.clock,
  });
  let database = 0, count = 0;
  try {
    return await restoreBatchSnapshot(m.config(), {
      destination: reader,
      identities,
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: 128 * 1024 * 1024,
      consume: (bytes, metadata) => {
        if (metadata.kind === "database") {
          assert(bytes.subarray(0, 5).equals(Buffer.from("PGDMP")));
          database++;
        } else {
          const key = metadata.kind === "r2"
            ? metadata.item.key
            : metadata.item.name;
          assert(bytes.equals(expected.get(key)));
          count++;
        }
      },
    });
  } finally {
    reader.close();
    assert.equal(database, 1);
    assert.equal(count, expected.size);
  }
}
test("batches reuse unchanged files, rebuild changed groups and remove deleted records without snapshot chains", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f),
    identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  try {
    const expected1 = m.expected(), first = await capture(f, m, recipient);
    assert(first.newPacks > 0);
    assert(first.packs < m.records);
    const reads = m.objectReads;
    m.advance();
    const second = await capture(f, m, recipient);
    assert.equal(m.objectReads, reads);
    assert.equal(second.newPacks, 1);
    assert.equal(second.reusedPacks, first.packs - 1);
    assert(second.actualUsage.uploaded < first.actualUsage.uploaded);
    assert(second.actualUsage.classB < 2500);
    await restore(f, m, second, [identity], expected1);
    m.advance();
    m.change("storage/0");
    m.remove("r2/0");
    const before = m.objectReads,
      expected3 = m.expected(),
      third = await capture(f, m, recipient);
    assert(third.newPacks > 1);
    assert(m.objectReads - before < 28);
    await f.restart();
    await restore(f, m, third, [identity], expected3);
    await restore(f, m, first, [identity], expected1);
  } finally {
    await f.close();
  }
});
test("large local catalog uses bounded batch requests and skips all unchanged Storage/R2 reads", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 14712, r2: 216, kv: 66 }),
    identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  try {
    const first = await capture(f, m, recipient);
    const reads = m.objectReads;
    assert.equal(first.records, 14995);
    assert(first.actualUsage.classB < 500);
    assert(first.newPacks < 150);
    m.advance();
    const second = await capture(f, m, recipient);
    assert.equal(m.objectReads, reads);
    assert.equal(second.sourceUsage.skippedObjectReads, 14928);
    assert.equal(second.newPacks, 1);
    await restore(f, m, second, [identity], m.expected());
    await f.restart();
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./restore-batch-child.mjs", import.meta.url)),
    ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (b) => output += b);
    child.stderr.resume();
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    child.stdin.end(JSON.stringify({
      config: m.config(),
      reader: f.keys.Reader.toString("base64"),
      base: f.base,
      now: m.clock,
      identities: [identity],
      manifestRef: second.manifestRef,
      expectedRecords: second.records,
    }));
    assert.equal(await done, 0);
    assert.equal(JSON.parse(output).recordsVerified, 14995);
    const proof = {
      status: "large_synthetic_incremental_catalog_passed",
      sourceRecords: 14994,
      snapshotRecords: second.records,
      initial: {
        packs: first.packs,
        newPacks: first.newPacks,
        uploadedBytes: first.actualUsage.uploaded,
        classB: first.actualUsage.classB,
        classC: first.actualUsage.classC,
      },
      unchangedNext12h: {
        packs: second.packs,
        newPacks: second.newPacks,
        reusedPacks: second.reusedPacks,
        uploadedBytes: second.actualUsage.uploaded,
        classB: second.actualUsage.classB,
        classC: second.actualUsage.classC,
        skippedSourceObjectReads: second.sourceUsage.skippedObjectReads,
      },
      bodiesSyntheticBytesEach: 64,
      realProviderUsed: false,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
      restoredInNewProcessAfterRestart: true,
    };
    if (process.env.XFINDER_INCREMENTAL_EVIDENCE_FILE) {
      await writeFile(
        process.env.XFINDER_INCREMENTAL_EVIDENCE_FILE,
        JSON.stringify(proof, null, 2) + "\n",
      );
    }
  } finally {
    await f.close();
  }
});
test("insufficient download, class and storage forecasts block before payload upload", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f),
    identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  try {
    const original = m.config;
    m.config = () => {
      const c = original();
      c.quota.downloadRemainingBytes = 1;
      return c;
    };
    await assert.rejects(capture(f, m, recipient), /budget/);
    assert.equal(f.state.uploads, 0);
    assert.equal(m.objectReads, 0);
    m.config = original;
    const plan = planBatches(m.config(), [{
      id: "x",
      metadata: {
        kind: "storage",
        item: { bucket: "private", name: "x", size: 100, etag: "v1" },
      },
      size: 100,
    }], { keyVersion: "v1" });
    const base = {
      downloadRemainingBytes: 1000000000,
      uploadRemainingBytes: 1000000000,
      storedBytes: 0,
      remainingClassB: 2500,
      remainingClassC: 2500,
    };
    assert(batchBudget(plan, [null], base).allowed);
    assert.equal(
      batchBudget(plan, [null], { ...base, remainingClassB: 0 }).allowed,
      false,
    );
    assert.equal(
      batchBudget(plan, [null], { ...base, storedBytes: 9000000000 }).allowed,
      false,
    );
    const c = original();
    c.quota.b2.planned.classB = 0;
    const reader = createB2Reader(c, {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    const before = f.state.requests;
    try {
      await assert.rejects(
        reader.inspect("production/packs/v1/" + "a".repeat(64) + ".age"),
        /budget/,
      );
      assert.equal(f.state.requests, before);
    } finally {
      reader.close();
    }
  } finally {
    await f.close();
  }
});
test("KV value changes rebuild groups even with unchanged listing, and key versions do not reuse old encryption", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 2, r2: 1, kv: 2 }),
    one = await age.generateX25519Identity(),
    two = await age.generateX25519Identity();
  try {
    const first = await capture(f, m, await age.identityToRecipient(one));
    m.advance();
    m.change("kv/0");
    const second = await capture(f, m, await age.identityToRecipient(one));
    assert(second.newPacks >= 2);
    m.advance();
    const third = await capture(f, m, await age.identityToRecipient(two), {
      keyVersion: "v2",
    });
    assert.equal(third.reusedPacks, 0);
    await restore(f, m, third, [one, two], m.expected());
    const r = createB2Reader(m.config(), {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    let consumed = 0;
    try {
      await assert.rejects(
        restoreBatchSnapshot(m.config(), {
          destination: r,
          identities: [one],
          manifestRef: third.manifestRef,
          maxCipherBytes: 128 * 1024 * 1024,
          consume: () => consumed++,
        }),
      );
      assert.equal(consumed, 0);
    } finally {
      r.close();
    }
    assert.notEqual(first.manifestName, second.manifestName);
  } finally {
    await f.close();
  }
});
test("pinned versions restore old snapshots after a later object version masks the pack name", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 2, r2: 1, kv: 0 }),
    identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  try {
    const snapshot = await capture(f, m, recipient), expected = m.expected();
    const d = createB2Destination(m.config(), {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    try {
      const planPackPrefix = "production/packs/v1/";
      const index = JSON.parse(
        await readFile(path.join(f.dir, "index.json"), "utf8"),
      );
      const name = Object.keys(index.latest).find((n) =>
        n.startsWith(planPackPrefix)
      );
      const cipher = new age.Encrypter();
      cipher.addRecipient(recipient);
      const bytes = Buffer.from(
        await cipher.encrypt(Buffer.from("synthetic replacement")),
      );
      try {
        await d.put(name, bytes, m.clock + 30 * 86400000);
      } finally {
        bytes.fill(0);
      }
    } finally {
      d.close();
    }
    await restore(f, m, snapshot, [identity], expected);
  } finally {
    await f.close();
  }
});
test("production-volume model fits staged free windows and remains deterministic under catalog reordering", async () => {
  const f = await networkFixture(), m = incrementalFixture(f), descriptors = [];
  try {
    for (
      const [kind, n, total] of [["storage", 14712, 818024836], [
        "r2",
        216,
        976039,
      ], ["kv", 66, 66 * 8192]]
    ) {
      for (let i = 0; i < n; i++) {
        const size = Math.floor(total / n) + (i < total % n ? 1 : 0),
          item = kind === "r2"
            ? { key: "synthetic/" + i, size, etag: '"v1"' }
            : kind === "storage"
            ? { bucket: "private", name: "synthetic/" + i, size, etag: '"v1"' }
            : { name: "synthetic/" + i };
        descriptors.push({
          id: kind + "/" + i,
          metadata: { kind, item },
          size,
          ...(kind === "kv" ? { contentDigest: "e".repeat(64) } : {}),
        });
      }
    }
    descriptors.push({
      id: "database",
      metadata: {
        kind: "database",
        capturedAt: new Date(m.clock).toISOString(),
      },
      size: 64 * 1024 * 1024,
      contentDigest: "b".repeat(64),
    });
    const plan = planBatches(m.config(), descriptors, { keyVersion: "v1" }),
      reordered = planBatches(m.config(), [...descriptors].reverse(), {
        keyVersion: "v1",
      });
    assert.deepEqual(
      plan.packs.map((p) => p.name),
      reordered.packs.map((p) => p.name),
    );
    const budget = {
      downloadRemainingBytes: 1000000000,
      uploadRemainingBytes: 1000000000,
      storedBytes: 2000000000,
      retentionGrowthBytes: 59 * 64 * 1024 * 1024,
      remainingClassB: 2500,
      remainingClassC: 2500,
      manifestPlainLimit: 4096 + plan.packs.length * 4096,
    };
    const first = batchBudget(plan, plan.packs.map(() => null), budget),
      sameWindow = batchBudget(plan, plan.packs.map(() => null), {
        ...budget,
        reserveRestore: true,
      });
    assert(first.allowed);
    assert.equal(sameWindow.allowed, false);
    descriptors.at(-1).metadata.capturedAt = new Date(m.clock + 12 * 3600000)
      .toISOString();
    const next = planBatches(m.config(), descriptors, { keyVersion: "v1" }),
      oldByName = new Map(plan.packs.map((p) => [p.name, p]));
    const refs = next.packs.map((p) =>
        oldByName.has(p.name)
          ? { name: p.name, size: p.cipherUpperBytes }
          : null
      ),
      later = batchBudget(next, refs, {
        ...budget,
        storedBytes: budget.storedBytes + first.newCipherUpper,
        reserveRestore: true,
      });
    assert(later.allowed);
    assert.equal(later.newPacks, 1);
    assert(first.classB < 500);
    assert(later.classB < 500);
    const proof = {
      status: "illustrative_production_volume_budget_passed",
      sourceInventoryBytesAreHistorical: true,
      allocatedObjectBodies: false,
      storageObjects: 14712,
      r2Objects: 216,
      kvKeys: 66,
      assumedDatabaseDumpBytes: 64 * 1024 * 1024,
      assumedKvBytesEach: 8192,
      assumedAccountStoredBytes: 2000000000,
      assumedDailyDownloadBytes: 1000000000,
      initialCapture: first,
      capturePlusRestoreSameWindow: sameWindow,
      laterIncrementalPlusRestore: later,
      realProviderVerified: false,
      productionChanged: false,
    };
    if (process.env.XFINDER_INCREMENTAL_MODEL_EVIDENCE_FILE) {
      await writeFile(
        process.env.XFINDER_INCREMENTAL_MODEL_EVIDENCE_FILE,
        JSON.stringify(proof, null, 2) + "\n",
      );
    }
  } finally {
    await f.close();
  }
});
test("retention failure and source drift cannot seal a new snapshot; corrupt pinned content fails restore", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 3, r2: 1, kv: 1 }),
    identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  try {
    const first = await capture(f, m, recipient);
    m.advance();
    f.state.mode = "retention-write-denied";
    await assert.rejects(capture(f, m, recipient));
    let index = JSON.parse(
      await readFile(path.join(f.dir, "index.json"), "utf8"),
    );
    assert.equal(
      Object.keys(index.latest).filter((n) => n.includes("/snapshots/")).length,
      1,
    );
    f.state.mode = null;
    const d = createB2Reader(m.config(), {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    try {
      const cipher = await d.getVersion(
          first.manifestRef,
          first.manifestRef.size,
        ),
        decipher = new age.Decrypter();
      decipher.addIdentity(identity);
      const clear = Buffer.from(await decipher.decrypt(cipher));
      try {
        f.state.corruptId = JSON.parse(clear).packs[0].fileId;
      } finally {
        clear.fill(0);
        cipher.fill(0);
      }
      let consumed = 0;
      await assert.rejects(
        restoreBatchSnapshot(m.config(), {
          destination: d,
          identities: [identity],
          manifestRef: first.manifestRef,
          maxCipherBytes: 128 * 1024 * 1024,
          consume: () => consumed++,
        }),
      );
      assert.equal(consumed, 0);
    } finally {
      d.close();
    }
    f.state.corruptId = null;
    const original = m.request;
    let changed = false;
    m.request = async (input) => {
      const response = await original(input);
      if (!changed && input.operation === "storage.get") {
        m.change("storage/0");
        changed = true;
      }
      return response;
    };
    // Force a new group so the controlled mutation occurs during byte collection.
    m.change("storage/1");
    await assert.rejects(capture(f, m, recipient), /source_catalog_changed/);
    index = JSON.parse(await readFile(path.join(f.dir, "index.json"), "utf8"));
    assert.equal(
      Object.keys(index.latest).filter((n) => n.includes("/snapshots/")).length,
      1,
    );
  } finally {
    await f.close();
  }
});
