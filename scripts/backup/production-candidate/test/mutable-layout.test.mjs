import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import * as age from "age-encryption";
import {
  BATCH_LAYOUT,
  createBatchWriter,
  planBatches,
  restoreBatchSnapshot,
} from "../batches.mjs";
import { createB2Destination, createB2Reader } from "../b2.mjs";
import { captureIncrementalArchive } from "../incremental.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { incrementalFixture } from "./incremental-fixture.mjs";

const hash = (b) => createHash("sha256").update(b).digest("hex");
const limits = {
  maxRequests: 1000,
  maxBytes: 16 * 1024 * 1024,
  maxUploadBytes: 16 * 1024 * 1024,
};
const initialValues = () =>
  new Map([
    ["storage/0", Buffer.from("synthetic image")],
    ["r2/0", Buffer.from("synthetic site")],
    ["kv/0", Buffer.from("synthetic route")],
    ["configuration/0", Buffer.from("synthetic config")],
  ]);
function descriptors(values) {
  return [...values].map(([id, bytes]) => {
    const kind = id.split("/")[0];
    return {
      id,
      size: bytes.length,
      metadata: {
        kind,
        item: { name: id, ...(kind === "r2" ? { key: id } : {}) },
      },
      ...(["kv", "configuration"].includes(kind)
        ? { contentDigest: hash(bytes) }
        : {}),
    };
  });
}
const family = (d) =>
  ["storage", "r2"].includes(d.metadata.kind) ? "files" : d.metadata.kind;
function destination(f, readOnly = false) {
  const factory = readOnly ? createB2Reader : createB2Destination;
  return factory(f.config, {
    ...limits,
    keys: readOnly ? { Reader: f.keys.Reader } : f.keys,
    fetcher: f.fetcher,
    now: () => f.now,
  });
}
async function writeSnapshot(f, plan, values, recipient) {
  const d = destination(f), fileReads = [];
  try {
    const writer = createBatchWriter(f.config, {
      plan,
      destination: d,
      recipient,
      retainUntil: f.now + 30 * 86400000,
      maxCipherBytes: limits.maxBytes,
      now: f.now,
    });
    for (const pack of plan.packs) {
      const ref = await d.inspect(pack.name);
      if (ref) {
        await writer.reuse(pack, ref);
        continue;
      }
      for (const descriptor of pack.descriptors) {
        if (family(descriptor) === "files") fileReads.push(descriptor.id);
        await writer.append(pack, descriptor, values.get(descriptor.id));
      }
    }
    return { ...await writer.finish(), fileReads, usage: d.usage() };
  } finally {
    d.close();
  }
}
async function restore(f, snapshot, identity, expected) {
  const r = destination(f, true), seen = new Set();
  try {
    const proof = await restoreBatchSnapshot(f.config, {
      destination: r,
      identities: [identity],
      manifestRef: snapshot.manifestRef,
      maxCipherBytes: limits.maxBytes,
      consume: (bytes, meta) => {
        assert(!seen.has(meta.item.name));
        seen.add(meta.item.name);
        assert(bytes.equals(expected.get(meta.item.name)));
      },
    });
    assert.equal(seen.size, expected.size);
    return proof;
  } finally {
    r.close();
  }
}

test("mutable families remain separate under forced hash collisions, reordering and pack splitting", async () => {
  const f = await networkFixture();
  try {
    const ds = descriptors(initialValues());
    for (let i = 1; i < 24; i++) {
      for (const kind of ["kv", "configuration"]) {
        ds.push({
          id: kind + "/" + i,
          size: 128,
          contentDigest: "a".repeat(64),
          metadata: { kind, item: { name: kind + "/" + i } },
        });
      }
    }
    const options = {
      keyVersion: "v1",
      bucketCount: 1,
      targetPlainBytes: 2048,
      maxSinglePlainBytes: 8192,
    };
    const plan = planBatches(f.config, ds, options);
    assert.equal(plan.packingLayout, BATCH_LAYOUT);
    assert(
      plan.packs.filter((p) => family(p.descriptors[0]) === "kv").length > 1,
    );
    assert(
      plan.packs.filter((p) => family(p.descriptors[0]) === "configuration")
        .length > 1,
    );
    assert(
      plan.packs.every((p) => new Set(p.descriptors.map(family)).size === 1),
    );
    assert.deepEqual(plan, planBatches(f.config, [...ds].reverse(), options));
    assert.equal(
      plan.packs.reduce((n, p) => n + p.descriptors.length, 0),
      ds.length,
    );
  } finally {
    await f.close();
  }
});

test("KV and configuration edits reuse file packs, restore cold and preserve historical snapshots", async () => {
  const f = await networkFixture(),
    identity = await age.generateX25519Identity();
  try {
    const recipient = await age.identityToRecipient(identity),
      original = initialValues();
    const plan = (v) =>
      planBatches(f.config, descriptors(v), {
        keyVersion: "v1",
        bucketCount: 1,
      });
    const firstPlan = plan(original),
      first = await writeSnapshot(f, firstPlan, original, recipient);
    assert.equal(first.packs, 3);
    assert.equal(first.packingLayout, BATCH_LAYOUT);
    const changed = new Map([...original].map(([k, v]) => [k, Buffer.from(v)]));
    changed.set("kv/0", Buffer.from("changed route"));
    changed.set("configuration/0", Buffer.from("changed settings"));
    const secondPlan = plan(changed),
      second = await writeSnapshot(f, secondPlan, changed, recipient);
    assert.equal(second.newPacks, 2);
    assert.equal(second.reusedPacks, 1);
    assert.deepEqual(second.fileReads, []);
    assert.equal(
      firstPlan.packs.find((p) => family(p.descriptors[0]) === "files").name,
      secondPlan.packs.find((p) => family(p.descriptors[0]) === "files").name,
    );
    changed.set("configuration/0", Buffer.from("settings only changed again"));
    const third = await writeSnapshot(f, plan(changed), changed, recipient);
    assert.equal(third.newPacks, 1);
    assert.equal(third.reusedPacks, 2);
    assert.deepEqual(third.fileReads, []);
    await f.restart();
    const cold = await restore(f, third, identity, changed);
    await restore(f, first, identity, original);
    if (process.env.XFINDER_MUTABLE_EVIDENCE_FILE) {
      await writeFile(
        process.env.XFINDER_MUTABLE_EVIDENCE_FILE,
        JSON.stringify(
          {
            status: "mutable_families_cold_roundtrip_passed",
            packingLayout: BATCH_LAYOUT,
            firstPacks: first.packs,
            simultaneousKvConfigurationEditNewPacks: second.newPacks,
            configurationOnlyEditNewPacks: third.newPacks,
            unchangedFileReadsAfterEdits: 0,
            restoredRecords: cold.recordsVerified,
            oldSeparatedSnapshotRestored: true,
            independentReaderAfterRestart: true,
            realProviderUsed: false,
            productionChanged: false,
            fullServiceRpoRtoCertified: false,
          },
          null,
          2,
        ) + "\n",
      );
    }
  } finally {
    await f.close();
  }
});

test("incremental source capture rereads no unchanged files when a KV value changes", async () => {
  const f = await networkFixture(),
    m = incrementalFixture(f, { storage: 24, r2: 4, kv: 4 });
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  async function capture() {
    const d = createB2Destination(m.config(), {
      ...limits,
      keys: f.keys,
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    try {
      return await captureIncrementalArchive(m.config(), {
        native: m.native,
        request: m.request,
        destination: d,
        recipient,
        keyVersion: "v1",
        now: m.clock,
        retainUntil: m.clock + 30 * 86400000,
        maxDumpBytes: 1024,
        maxUploadBytes: limits.maxUploadBytes,
        sourceLimits: {
          maxRequests: 1000,
          maxBytes: 1000000,
          maxObjectBytes: 1024,
        },
        batchOptions: { bucketCount: 1 },
      });
    } finally {
      d.close();
    }
  }
  try {
    const first = await capture(), before = m.objectReads;
    m.advance();
    m.change("kv/0");
    const second = await capture();
    assert.equal(second.packingLayout, BATCH_LAYOUT);
    assert.equal(m.objectReads, before);
    assert.equal(second.newPacks, 2); // Fresh database and the small KV pack.
    assert.equal(second.reusedPacks, first.packs - 2);
    const r = createB2Reader(m.config(), {
      ...limits,
      keys: { Reader: f.keys.Reader },
      fetcher: f.fetcher,
      now: () => m.clock,
    });
    let count = 0;
    try {
      await f.restart();
      const expected = m.expected();
      await restoreBatchSnapshot(m.config(), {
        destination: r,
        identities: [identity],
        manifestRef: second.manifestRef,
        maxCipherBytes: limits.maxBytes,
        consume: (bytes, meta) => {
          if (meta.kind === "database") {
            assert(bytes.subarray(0, 5).equals(Buffer.from("PGDMP")));
          } else {assert(
              bytes.equals(expected.get(meta.item.key || meta.item.name)),
            );}
          count++;
        },
      });
      assert.equal(count, second.records);
    } finally {
      r.close();
    }
  } finally {
    await f.close();
  }
});

test("legacy mixed v1 archives restore, but cannot falsely claim the separated layout", async () => {
  const f = await networkFixture(),
    identity = await age.generateX25519Identity();
  try {
    const saved = JSON.parse(
      await readFile(
        new URL("./fixtures/legacy-mixed-batch-plan.json", import.meta.url),
        "utf8",
      ),
    );
    const recipient = await age.identityToRecipient(identity),
      values = initialValues();
    assert.equal(saved.plan.packs.length, 1);
    assert.equal(new Set(saved.plan.packs[0].descriptors.map(family)).size, 3);
    const old = await writeSnapshot(f, saved.plan, values, recipient);
    await f.restart();
    await restore(f, old, identity, values);
    const d = destination(f), before = f.state.uploads;
    try {
      assert.throws(
        () =>
          createBatchWriter(f.config, {
            plan: { ...saved.plan, packingLayout: BATCH_LAYOUT },
            destination: d,
            recipient,
            retainUntil: f.now + 86400000,
            maxCipherBytes: limits.maxBytes,
            now: f.now,
          }),
        /batch_mutable_family_mixed/,
      );
      assert.equal(f.state.uploads, before);
      const r = destination(f, true), decrypt = new age.Decrypter();
      decrypt.addIdentity(identity);
      let manifest;
      try {
        manifest = JSON.parse(
          await decrypt.decrypt(
            await r.getVersion(old.manifestRef, old.manifestRef.size),
            "text",
          ),
        );
      } finally {
        r.close();
      }
      manifest.packingLayout = BATCH_LAYOUT;
      const encrypt = new age.Encrypter();
      encrypt.addRecipient(recipient);
      const cipher = Buffer.from(
        await encrypt.encrypt(JSON.stringify(manifest)),
      );
      const ref = await d.put(
        "production/snapshots/" + randomUUID() + "/manifest.age",
        cipher,
        f.now + 86400000,
      );
      cipher.fill(0);
      const reader = destination(f, true);
      let consumed = 0;
      try {
        await assert.rejects(
          restoreBatchSnapshot(f.config, {
            destination: reader,
            identities: [identity],
            manifestRef: ref,
            maxCipherBytes: limits.maxBytes,
            consume: () => {
              consumed++;
            },
          }),
          /batch_mutable_family_mixed/,
        );
        assert.equal(consumed, 0);
      } finally {
        reader.close();
      }
    } finally {
      d.close();
    }
  } finally {
    await f.close();
  }
});
