import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Portable kit module: no network, DPAPI, CLI output or installation.
// Callers can supply ciphertext downloaded by the independently verified reader.
export async function recoverCapacityReader(password, {
  directory = fileURLToPath(new URL("./", import.meta.url)),
  read = readFile,
  ageModule,
  cipherBytes,
  now = Date.now(),
} = {}) {
  const check = (v) => {
    if (!v) {
      throw Object.assign(Error("capacity_recovery_metadata_rejected"), {
        safeCode: "capacity_recovery_metadata_rejected",
      });
    }
  };
  const age = ageModule ??
    await import(
      new URL("../node_modules/age-encryption/dist/index.js", import.meta.url)
    );
  let identity, material;
  try {
    const meta = JSON.parse(
      await read(path.join(directory, "reader-metadata.json"), "utf8"),
    );
    check(
      meta.status === "reader_remote_escrow_and_recovery_passed" &&
        meta.remoteRecoveryVerified === true,
    );
    const d = new age.Decrypter();
    d.addPassphrase(password);
    identity = await d.decrypt(
      await read(path.join(path.dirname(directory), "identity.age")),
      "text",
    );
    check(
      await age.identityToRecipient(identity) ===
        (await read(
          path.join(path.dirname(directory), "production-recipient.txt"),
          "utf8",
        )).trim(),
    );
    const decoder = new age.Decrypter();
    decoder.addIdentity(identity);
    material = JSON.parse(
      await decoder.decrypt(
        cipherBytes ??
          await read(path.join(directory, "cloudflare-capacity-reader.age")),
        "text",
      ),
    );
    check(
      material.format === "xfinder-production-capacity-reader-v1" &&
        material.environment === "production" &&
        material.provider === "cloudflare" &&
        material.accountId === "251e823769fb08170ddc30eacefa2b6c" &&
        material.issuerId === meta.reader?.issuerId &&
        Date.parse(material.expiresAt) === Date.parse(meta.reader?.expiresAt) &&
        Date.parse(material.expiresAt) > now &&
        Array.isArray(material.scopes) &&
        [...material.scopes].sort().join(",") ===
          "Account Analytics Read,Billing Read" &&
        typeof material.token === "string" && material.token.length >= 32,
    );
    return {
      key: Buffer.from(material.token),
      issuerId: material.issuerId,
      accountId: material.accountId,
      expiresAt: material.expiresAt,
      scopeReviewRequired: meta.reader.scopeReviewRequired === true,
      installationAllowed: false,
    };
  } finally {
    password = null;
    identity = null;
    if (material) material.token = null;
  }
}
