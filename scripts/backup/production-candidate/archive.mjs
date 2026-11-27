import * as age from "age-encryption";
import { createHash, randomUUID } from "node:crypto";
import {
  assertMetadataOnly,
  productionContract,
  validateBindings,
} from "./policy.mjs";
import { requireSafe } from "./http.mjs";
const digest = (b) => createHash("sha256").update(b).digest("hex");
export function createEncryptedArchive(
  config,
  { destination, recipient, maxCipherBytes, retainUntil, now = Date.now() } =
    {},
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  requireSafe(
    destination && Number.isSafeInteger(maxCipherBytes) && maxCipherBytes > 0 &&
      Number.isSafeInteger(retainUntil) && retainUntil > now,
    "archive_limits_required",
  );
  const cipher = new age.Encrypter();
  cipher.addRecipient(recipient);
  const prefix = contract.production.prefix + "snapshots/" + randomUUID() + "/",
    records = [];
  let cipherBytes = 0, state = "open", busy = false;
  async function persist(name, clear) {
    const bytes = Buffer.from(await cipher.encrypt(clear));
    let readback;
    try {
      requireSafe(
        cipherBytes + bytes.length <= maxCipherBytes,
        "archive_cipher_budget_exceeded",
      );
      cipherBytes += bytes.length;
      await destination.put(name, bytes, retainUntil);
      readback = await destination.get(name, bytes.length);
      requireSafe(readback.equals(bytes), "archive_readback_rejected");
      await destination.verifyRetention(name, retainUntil);
    } finally {
      bytes.fill(0);
      readback?.fill(0);
    }
  }
  return {
    async append(clear, metadata) {
      requireSafe(
        state === "open" && !busy && Buffer.isBuffer(clear),
        "archive_state_rejected",
      );
      assertMetadataOnly(metadata);
      busy = true;
      try {
        const name = prefix + records.length + ".age";
        await persist(name, clear);
        records.push({
          name,
          metadata: structuredClone(metadata),
          size: clear.length,
          digest: digest(clear),
        });
      } catch (e) {
        state = "failed";
        throw e;
      } finally {
        busy = false;
      }
    },
    async finish() {
      requireSafe(
        state === "open" && !busy && records.length > 0,
        "archive_state_rejected",
      );
      busy = true;
      state = "sealing";
      const manifest = Buffer.from(
        JSON.stringify({
          format: "production-independent-archive-v1",
          environment: "production",
          projectRef: contract.production.projectRef,
          retainUntil,
          records,
        }),
      );
      try {
        const manifestName = prefix + "manifest.age";
        await persist(manifestName, manifest);
        state = "sealed";
        return {
          manifestName,
          records: records.length,
          cipherBytes,
          retainUntil,
          ciphertextReadbackVerified: true,
          retentionVerified: true,
          recoveryVerified: false,
        };
      } catch (e) {
        state = "failed";
        throw e;
      } finally {
        manifest.fill(0);
        busy = false;
      }
    },
  };
}
export async function restoreEncryptedArchive(
  config,
  { destination, identity, manifestName, maxCipherBytes, maxObjects, consume } =
    {},
) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  requireSafe(
    typeof manifestName === "string" &&
      manifestName.startsWith(contract.production.prefix + "snapshots/") &&
      /^production\/snapshots\/[a-f0-9-]{36}\/manifest\.age$/.test(
        manifestName,
      ) && Number.isSafeInteger(maxCipherBytes) && maxCipherBytes > 0 &&
      Number.isSafeInteger(maxObjects) && maxObjects > 0 &&
      typeof consume === "function",
    "restore_scope_or_limits_rejected",
  );
  const decipher = new age.Decrypter();
  decipher.addIdentity(identity);
  let cipherBytes = 0;
  async function decrypt(name) {
    const bytes = await destination.get(name, maxCipherBytes - cipherBytes);
    try {
      cipherBytes += bytes.length;
      requireSafe(
        cipherBytes <= maxCipherBytes,
        "restore_cipher_budget_exceeded",
      );
      return Buffer.from(await decipher.decrypt(bytes));
    } finally {
      bytes.fill(0);
    }
  }
  let manifest;
  const clear = await decrypt(manifestName);
  try {
    manifest = JSON.parse(clear.toString());
  } finally {
    clear.fill(0);
  }
  const prefix = manifestName.slice(0, -"manifest.age".length);
  requireSafe(
    manifest.format === "production-independent-archive-v1" &&
      manifest.environment === "production" &&
      manifest.projectRef === contract.production.projectRef &&
      Array.isArray(manifest.records) && manifest.records.length > 0 &&
      manifest.records.length <= maxObjects,
    "restore_manifest_rejected",
  );
  const seen = new Set();
  for (const r of manifest.records) {
    requireSafe(
      typeof r.name === "string" && r.name.startsWith(prefix) &&
        /^\d+\.age$/.test(r.name.slice(prefix.length)) &&
        !seen.has(r.name) && Number.isSafeInteger(r.size) && r.size >= 0 &&
        typeof r.digest === "string" && /^[a-f0-9]{64}$/.test(r.digest),
      "restore_record_rejected",
    );
    assertMetadataOnly(r.metadata);
    seen.add(r.name);
  }
  for (const r of manifest.records) {
    const bytes = await decrypt(r.name);
    try {
      requireSafe(
        bytes.length === r.size && digest(bytes) === r.digest,
        "restore_content_rejected",
      );
      await consume(bytes, structuredClone(r.metadata));
    } finally {
      bytes.fill(0);
    }
  }
  return {
    status: "encrypted_archive_restored",
    recordsVerified: manifest.records.length,
    cipherBytes,
    productionCoverageVerified: false,
    fullServiceRpoRtoCertified: false,
  };
}
