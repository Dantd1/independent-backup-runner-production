import * as age from "age-encryption";
import { createHash } from "node:crypto";
import {
  capacityDecision,
  productionContract,
  validateBindings,
} from "./policy.mjs";
import { withDatabaseSnapshot } from "./database.mjs";
import { createSourceReaders } from "./sources.mjs";
const check = (ok, code) => {
  if (!ok) throw Object.assign(Error(code), { safeCode: code });
};
const hash = (b) => createHash("sha256").update(b).digest("hex");

// Integration harness only: the destination and ephemeral identity are constructed
// internally. No B2 writer, local file or live transport is created by this module.
export async function simulateIntegratedRecovery(
  config,
  {
    sql,
    dump,
    request,
    now = Date.now(),
    maxCipherBytes = 1024 * 1024,
    sourceLimits,
    maxDumpBytes = 65536,
    fault,
  } = {},
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  check(
    capacityDecision(config.quota, now).allowed,
    "integrated_capacity_rejected",
  );
  check(
    Number.isSafeInteger(maxCipherBytes) && maxCipherBytes > 0,
    "cipher_budget_required",
  );
  const identity = await age.generateX25519Identity(),
    cipher = new age.Encrypter(),
    decipher = new age.Decrypter();
  cipher.addRecipient(await age.identityToRecipient(identity));
  decipher.addIdentity(identity);
  const objects = new Map(), records = [];
  let cipherBytes = 0, committed = false;
  async function encryptedPut(name, clear) {
    const encrypted = Buffer.from(await cipher.encrypt(clear));
    if (cipherBytes + encrypted.length > maxCipherBytes) {
      encrypted.fill(0);
      check(false, "cipher_budget_exceeded");
    }
    objects.set(name, encrypted);
    cipherBytes += encrypted.length;
  }
  async function append(clear, metadata) {
    const name = contract.production.prefix + "simulation/" + records.length +
      ".age";
    await encryptedPut(name, clear);
    records.push({ name, metadata, size: clear.length, digest: hash(clear) });
  }
  try {
    await withDatabaseSnapshot(config, { sql, dump, maxDumpBytes }, append);
    const sources = createSourceReaders(config, {
      request,
      ...sourceLimits,
      now: () => now,
    });
    await sources.validateReadback({ consume: append });
    check(fault !== "retention_missing", "simulation_retention_rejected");
    if (fault === "corrupt") objects.values().next().value[0] ^= 1;
    const manifestName = contract.production.prefix + "simulation/manifest.age";
    const clearManifest = Buffer.from(
      JSON.stringify({
        format: "integrated-simulation-v1",
        environment: "production",
        records,
      }),
    );
    try {
      await encryptedPut(manifestName, clearManifest);
    } finally {
      clearManifest.fill(0);
    }
    let manifest;
    const readback = Buffer.from(
      await decipher.decrypt(objects.get(manifestName)),
    );
    try {
      manifest = JSON.parse(readback.toString());
    } finally {
      readback.fill(0);
    }
    check(
      manifest.environment === "production" &&
        manifest.records.length === records.length,
      "manifest_scope_rejected",
    );
    for (const record of manifest.records) {
      check(
        record.name.startsWith(contract.production.prefix + "simulation/"),
        "manifest_path_rejected",
      );
      const clear = Buffer.from(
        await decipher.decrypt(objects.get(record.name)),
      );
      try {
        check(
          clear.length === record.size && hash(clear) === record.digest,
          "integrated_restore_mismatch",
        );
      } finally {
        clear.fill(0);
      }
    }
    // This is only a local simulated commit. No real monitor marker is emitted.
    committed = true;
    return {
      status: "integrated_synthetic_recovery_passed",
      recordsVerified: records.length,
      sourceUsage: sources.usage(),
      cipherBytes,
      encryptedManifestVerified: true,
      simulatedCommitAfterRestore: true,
      syntheticDestinationOnly: true,
      atomicGlobalSnapshotCertified: false,
      liveCaptureEnabled: false,
      productionCoverageVerified: false,
      fullServiceRpoRtoCertified: false,
    };
  } catch (error) {
    throw Object.assign(
      Error(error.safeCode || "integrated_simulation_failed"),
      {
        safeCode: error.safeCode || "integrated_simulation_failed",
        simulatedCommitPublished: committed,
      },
    );
  } finally {
    for (const bytes of objects.values()) bytes.fill(0);
    objects.clear();
  }
}
