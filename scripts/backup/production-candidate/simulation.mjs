import * as age from "age-encryption";
import { createHash, randomUUID } from "node:crypto";
import {
  assertMetadataOnly,
  authorizePreparation,
  capacityDecision,
  productionContract,
  validateBindings,
} from "./policy.mjs";
const check = (v, c) => {
  if (!v) throw Object.assign(Error(c), { safeCode: c });
};
const digest = (b) => createHash("sha256").update(b).digest("hex");

// This transport is deliberately constructed here: no URL, fetch, live adapter or credentials accepted.
export async function simulateCandidate(
  config,
  { now = Date.now(), fault } = {},
) {
  assertMetadataOnly(config);
  authorizePreparation("simulate");
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  const capacity = capacityDecision(config.quota, now);
  check(capacity.allowed, "capacity_verification_required");
  const objects = new Map();
  let published = false, reads = 0;
  try {
    const source = ["database", "storage", "r2", "kv", "configuration"].map((
      kind,
      index,
    ) => ({
      kind,
      index,
      bytes: Buffer.from("Synthetic recovery fixture " + kind),
    }));
    const generation = "fixture-generation-1";
    const identity = await age.generateX25519Identity(),
      cipher = new age.Encrypter(),
      decipher = new age.Decrypter();
    cipher.addRecipient(await age.identityToRecipient(identity));
    decipher.addIdentity(identity);
    const runId = randomUUID(), records = [];
    for (const item of source) {
      reads++;
      const object = "production/objects/" + runId + "/" + item.kind + ".age",
        encrypted = Buffer.from(await cipher.encrypt(item.bytes));
      objects.set(object, encrypted);
      records.push({ kind: item.kind, object, digest: digest(item.bytes) });
    }
    check(
      fault !== "source_changed" && generation === "fixture-generation-1",
      "source_changed_before_commit",
    );
    check(fault !== "retention_missing", "retention_verification_required");
    if (fault === "ciphertext_corrupt") {
      const first = objects.values().next().value;
      first[first.length - 1] ^= 1;
    }
    for (const record of records) {
      let clear;
      try {
        clear = Buffer.from(await decipher.decrypt(objects.get(record.object)));
        check(digest(clear) === record.digest, "restored_content_mismatch");
      } finally {
        clear?.fill(0);
      }
    }
    const manifest = Buffer.from(
      JSON.stringify({
        format: "production-candidate-simulation-v1",
        environment: "production",
        sourceGeneration: generation,
        records,
      }),
    );
    const manifestName = "production/snapshots/" + runId + "/manifest.age";
    objects.set(manifestName, Buffer.from(await cipher.encrypt(manifest)));
    manifest.fill(0);
    const readback = Buffer.from(
      await decipher.decrypt(objects.get(manifestName)),
    );
    try {
      const p = JSON.parse(readback);
      check(
        p.environment === "production" && p.records.length === 5 &&
          p.records.every((r) => r.object.startsWith("production/")),
        "manifest_scope_mismatch",
      );
    } finally {
      readback.fill(0);
    }
    objects.set(
      "production/health/success.json",
      Buffer.from(
        JSON.stringify({
          environment: "production",
          simulation: true,
          records: 5,
        }),
      ),
    );
    published = true;
    return {
      status: "synthetic_candidate_roundtrip_passed",
      transport: "memory-only",
      syntheticDataOnly: true,
      sourceReads: reads,
      recordsVerified: 5,
      kindCoverage: ["database", "storage", "r2", "kv", "configuration"],
      encryptedManifestReadback: true,
      successMarkerPublishedAfterVerification: true,
      networkRequests: 0,
      newCredentials: false,
      productionChanged: false,
      liveCaptureEnabled: false,
      productionCoverageVerified: false,
      fullServiceRpoRtoCertified: false,
    };
  } catch (e) {
    e.safeSimulation = {
      sourceReads: reads,
      successMarkerPublished: published,
      networkRequests: 0,
    };
    throw e;
  } finally {
    for (const b of objects.values()) b.fill(0);
    objects.clear();
  }
}
