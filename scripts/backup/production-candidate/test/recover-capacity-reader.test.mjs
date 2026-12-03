import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import path from "node:path";
import * as age from "age-encryption";
import { recoverCapacityReader } from "../recover-capacity-reader.mjs";

test("portable reader recovery preserves pending scope gate and rejects foreign/expired material", async () => {
  const identity = await age.generateX25519Identity(),
    recipient = await age.identityToRecipient(identity);
  const password = "synthetic offline recovery password";
  const idEncoder = new age.Encrypter();
  idEncoder.setPassphrase(password);
  const idCipher = await idEncoder.encrypt(identity);
  const encoder = new age.Encrypter();
  encoder.addRecipient(recipient);
  const record = {
    format: "xfinder-production-capacity-reader-v1",
    environment: "production",
    provider: "cloudflare",
    accountId: "251e823769fb08170ddc30eacefa2b6c",
    issuerId: "a".repeat(32),
    expiresAt: "2027-02-27T02:59:00Z",
    scopes: ["Billing Read", "Account Analytics Read"],
    token: "synthetic-reader-token".repeat(3),
  };
  const cipher = await encoder.encrypt(JSON.stringify(record));
  const meta = {
    status: "reader_remote_escrow_and_recovery_passed",
    remoteRecoveryVerified: true,
    reader: {
      issuerId: record.issuerId,
      expiresAt: record.expiresAt,
      scopeReviewRequired: true,
    },
  };
  const read = (file) => {
    switch (path.basename(file)) {
      case "reader-metadata.json":
        return JSON.stringify(meta);
      case "identity.age":
        return idCipher;
      case "production-recipient.txt":
        return recipient;
      default:
        throw Error("local_cipher_must_not_be_read_when_remote_bytes_supplied");
    }
  };
  const options = {
    directory: path.resolve("scratch/synthetic-kit/CapacityReader-20261129"),
    read,
    ageModule: age,
    cipherBytes: cipher,
    now: Date.parse("2026-11-29T00:00:00Z"),
  };
  const result = await recoverCapacityReader(password, options);
  assert(Buffer.isBuffer(result.key));
  assert.equal(result.key.toString(), record.token);
  result.key.fill(0);
  assert.equal(result.scopeReviewRequired, true);
  assert.equal(result.installationAllowed, false);
  await assert.rejects(
    recoverCapacityReader(password, {
      ...options,
      now: Date.parse("2027-03-01T00:00:00Z"),
    }),
  );
  meta.reader.issuerId = "b".repeat(32);
  await assert.rejects(recoverCapacityReader(password, options));
});
