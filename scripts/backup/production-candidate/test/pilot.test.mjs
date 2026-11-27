import { test } from "node:test";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { createB2Destination, createB2PilotDestination } from "../b2.mjs";
import { networkFixture } from "./network-fixture.mjs";
import { runSyntheticB2Pilot } from "../pilot.mjs";

const targetFor = (f) => ({
  environment: "staging",
  purpose: "synthetic-b2-protocol-pilot",
  b2Name: f.config.anchors.production.b2Name,
  b2BucketId: f.config.anchors.production.b2BucketId,
  prefix: f.config.anchors.production.prefix,
  readerId: f.config.observed.credentials.destinationReader.issuerId,
  writerId: f.config.observed.credentials.destinationWriter.issuerId,
  observedAt: new Date(f.now).toISOString(),
  expiresAt: f.now + 48 * 3600000,
  storageCapUSD: 0,
  downloadCapUSD: 0,
  storedBytesUpper: 3000000000,
  downloadRemainingBytes: 100000000,
  remaining: { classB: 100, classC: 10 },
});
const optionsFor = (f) => ({
  keys: f.keys,
  fetcher: f.fetcher,
  now: () => f.now,
});

test("fixed synthetic canary completes within its aggregate budget without operational sources", async () => {
  const f = await networkFixture({ pilot: true });
  try {
    const proof = await runSyntheticB2Pilot({
      target: targetFor(f),
      ...optionsFor(f),
    });
    assert.equal(proof.status, "synthetic_remote_protocol_passed");
    assert.equal(proof.operationalSourceAccessed, false);
    assert.equal(f.state.uploads, 1);
    assert(proof.uploadedBytes < 1024);
    assert.equal(proof.productionCoverageVerified, false);
  } finally {
    await f.close();
  }
});

test("staging-only pilot uses least-privilege keys and restores ciphertext by pinned file ID", async () => {
  const f = await networkFixture({ pilot: true });
  let writer, reader;
  try {
    const target = targetFor(f), identity = await age.generateX25519Identity();
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(await age.identityToRecipient(identity));
    const clear = Buffer.from("synthetic protocol pilot only");
    const bytes = Buffer.from(await encrypter.encrypt(clear));
    writer = createB2PilotDestination(target, optionsFor(f));
    const name = target.prefix + "synthetic.age", until = f.now + 120000;
    const ref = await writer.put(name, bytes, until);
    assert((await writer.getVersion(ref, bytes.length)).equals(bytes));
    const retained = await writer.verifyRetentionVersion(ref, until);
    await writer.retain(retained, until + 60000);
    await assert.rejects(
      writer.inspect("staging/backup.age"),
      /b2_object_scope_rejected/,
    );
    writer.close();
    writer = null;
    await f.restart();
    reader = createB2PilotDestination(target, {
      ...optionsFor(f),
      readOnly: true,
      keys: { Reader: f.keys.Reader },
    });
    const cold = await reader.getVersion(ref, bytes.length);
    const decrypter = new age.Decrypter();
    decrypter.addIdentity(identity);
    assert(Buffer.from(await decrypter.decrypt(cold)).equals(clear));
    await assert.rejects(reader.put(name, bytes, until), /b2_reader_only/);
    assert(reader.usage().classB < 80);
    assert.throws(
      () => createB2Destination(f.config, optionsFor(f)),
      /invalid_destination_prefix/,
    );
  } finally {
    writer?.close();
    reader?.close();
    await f.close();
  }
});

test("pilot rejects stale balances, production targets, oversized validity and changed scope before networking", async () => {
  const f = await networkFixture({ pilot: true });
  try {
    for (
      const change of [
        (t) => t.environment = "production",
        (t) => t.prefix = "staging/",
        (t) => t.b2Name = "synthetic-backup-production",
        (t) => t.readerId = t.writerId,
        (t) => t.observedAt = new Date(f.now - 1800001).toISOString(),
        (t) => t.expiresAt++,
        (t) => t.storageCapUSD = 1,
        (t) => t.remaining.classB = 79,
        (t) => t.downloadRemainingBytes = 1000,
      ]
    ) {
      const target = targetFor(f);
      change(target);
      assert.throws(
        () => createB2PilotDestination(target, optionsFor(f)),
        /b2_pilot_/,
      );
    }
    assert.equal(f.state.requests, 0);
  } finally {
    await f.close();
  }
});

test("pilot refuses additional provider capabilities and expires its execution window", async () => {
  const f = await networkFixture({ pilot: true });
  let d;
  try {
    f.state.mode = "excessive";
    d = createB2PilotDestination(targetFor(f), optionsFor(f));
    await assert.rejects(
      d.inspect(f.config.anchors.production.prefix + "missing.age"),
      /b2_key_scope_rejected/,
    );
    d.close();
    f.state.mode = null;
    let clock = f.now;
    d = createB2PilotDestination(targetFor(f), {
      ...optionsFor(f),
      now: () => clock,
    });
    clock += 30 * 60000 + 1;
    await assert.rejects(
      d.inspect(f.config.anchors.production.prefix + "missing.age"),
      /b2_pilot_deadline_exceeded/,
    );
  } finally {
    d?.close();
    await f.close();
  }
});

test("changing caller metadata cannot retarget an already validated pilot client", async () => {
  const f = await networkFixture({ pilot: true });
  let d;
  try {
    const target = targetFor(f), prefix = target.prefix;
    d = createB2PilotDestination(target, optionsFor(f));
    target.prefix = "staging/";
    target.readerId = "unrelated-reader";
    assert.equal(await d.inspect(prefix + "missing.age"), null);
    await assert.rejects(
      d.inspect("staging/forbidden.age"),
      /b2_object_scope_rejected/,
    );
  } finally {
    d?.close();
    await f.close();
  }
});
