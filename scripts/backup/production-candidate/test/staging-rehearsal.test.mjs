import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  inspectStagingReaders,
  prepareStagingRehearsal,
  STAGING_REHEARSAL as s,
} from "../staging-rehearsal.mjs";
const now = Date.parse("2026-11-26T10:49:30Z");
const keys = {
  storage: { keyId: "synthetic-storage", secret: Buffer.alloc(32, 1) },
  sites: { keyId: "synthetic-sites", secret: Buffer.alloc(32, 2) },
};
const inv = () => ({
  database: {
    observedAtUTC: new Date(now).toISOString(),
    environment: "staging",
    projectRef: s.projectRef,
    serverVersion: 170006,
    reader: {
      role: "xfinder_db_bak_stg_20261121_4b7c9a12",
      canLogin: true,
      bypassRls: true,
      superuser: false,
      expiresAt: "2027-02-17T12:00:00Z",
    },
    unsafeTables: 0,
    unsafeSequences: 0,
    unsafeDefiners: 0,
    managedTables: 3,
    managedSequences: 1,
    nativePublicPreviouslyApproved: true,
  },
  worker: {
    observedAtUTC: new Date(now).toISOString(),
    environment: "staging",
    script: s.worker,
    accountId: s.accountId,
    r2Bucket: s.r2Bucket,
    kvNamespace: s.kvNamespace,
    secretBindingCount: 1,
  },
});

test("existing staging ISO expiry is accepted without changing the keyring", async () => {
  const proof = await inspectStagingReaders({
    keys,
    fetcher: transport((m) => ({
      ...m,
      expiresAt: new Date(m.expiresAt).toISOString(),
    })),
    now: () => now,
  });
  assert.equal(proof.readers[0].expiresAt, new Date(now + 60000).toISOString());
});

test("fresh effective native login proof clears only its own gate and cannot enable capture", async () => {
  const proof = await inspectStagingReaders({
    keys,
    fetcher: transport(),
    now: () => now,
  });
  const native = {
    observedAtUTC: new Date(now).toISOString(),
    status: "staging_existing_login_and_native_client_ready",
    environment: "staging",
    projectRef: s.projectRef,
    role: inv().database.reader.role,
    readOnly: "on",
    tlsVerified: true,
    nativeClientSelectOneVerified: true,
    pinnedLocalImageOnly: true,
    writeScope: {
      unsafe_tables: 0,
      unsafe_sequences: 0,
      managed_tables: 3,
      managed_sequences: 1,
    },
  };
  const plan = prepareStagingRehearsal(inv(), proof, now, native);
  assert.equal(plan.nativeLoginVerified, true);
  assert.equal(plan.dataCaptureEnabled, false);
  assert.equal(
    plan.blockers.includes("recover_existing_database_login_and_verify_tls"),
    false,
  );
  assert.throws(
    () =>
      prepareStagingRehearsal(inv(), proof, now, {
        ...native,
        tlsVerified: false,
      }),
    /rehearsal_native_login_proof_rejected/,
  );
});
function transport(change = (x) => x) {
  return async (url, request) => {
    const kind = url === s.storageEndpoint
      ? "storage"
      : url === s.sitesEndpoint
      ? "sites"
      : assert.fail("unexpected endpoint");
    assert.equal(request.method, "POST");
    assert.deepEqual(JSON.parse(request.body), { operation: "metadata" });
    assert.equal(
      request.headers["x-backup-signature"],
      createHmac("sha256", keys[kind].secret).update(
        String(now) + "\n" + request.body,
      ).digest("hex"),
    );
    return Response.json(
      change({
        environment: "staging",
        readOnly: true,
        keyId: keys[kind].keyId,
        expiresAt: now + 60000,
      }),
    );
  };
}
test("stage-only metadata probes sign exactly two fixed read operations and produce a non-executing plan", async () => {
  const proof = await inspectStagingReaders({
    keys,
    fetcher: transport(),
    now: () => now,
  });
  assert.equal(proof.usage.requests, 2);
  assert.equal(proof.dataBodiesDownloaded, 0);
  const plan = prepareStagingRehearsal(inv(), proof, now);
  assert.equal(plan.dataCaptureEnabled, false);
  assert.equal(plan.productionContractRelaxed, false);
  assert.equal(plan.newCredentialsRequiredByQualification, false);
  assert(Object.isFrozen(plan.target));
  assert.equal(
    JSON.stringify(proof).includes(keys.storage.secret.toString("hex")),
    false,
  );
});
test("production metadata, wrong reader, expired reader and mismatched resource are refused", async () => {
  for (
    const mutate of [
      (m) => ({ ...m, environment: "production" }),
      (m) => ({ ...m, keyId: "other" }),
      (m) => ({ ...m, expiresAt: now }),
      (m) => ({ ...m, projectRef: "pppppppppppppppppppp" }),
    ]
  ) {
    await assert.rejects(
      inspectStagingReaders({
        keys,
        fetcher: transport(mutate),
        now: () => now,
      }),
      /rehearsal_reader_/,
    );
  }
});
test("stale evidence, application writes, native drift and changed worker bindings fail closed", async () => {
  const proof = await inspectStagingReaders({
    keys,
    fetcher: transport(),
    now: () => now,
  });
  for (
    const mutate of [
      (i) => i.database.environment = "production",
      (i) => i.database.projectRef = "pppppppppppppppppppp",
      (i) => i.database.unsafeTables = 1,
      (i) => i.database.unsafeSequences = 1,
      (i) => i.database.unsafeDefiners = 1,
      (i) => i.database.managedTables = 4,
      (i) => i.database.nativePublicPreviouslyApproved = false,
      (i) => i.worker.r2Bucket = "synthetic-sites-production",
      (i) => i.worker.kvNamespace = "0".repeat(32),
      (i) => i.database.observedAtUTC = new Date(now - 1800001).toISOString(),
    ]
  ) {
    const i = inv();
    mutate(i);
    assert.throws(() => prepareStagingRehearsal(i, proof, now), /rehearsal_/);
  }
});
