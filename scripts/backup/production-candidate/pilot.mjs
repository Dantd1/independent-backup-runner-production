import * as age from "age-encryption";
import { createB2PilotDestination } from "./b2.mjs";
import { requireSafe as check } from "./http.mjs";

// Fixed synthetic payload only; no source clients, dump or user-supplied files.
export async function runSyntheticB2Pilot(
  { target, keys, fetcher, now = Date.now },
) {
  let writer, reader, clear, cipher, recovered;
  try {
    const identity = await age.generateX25519Identity();
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(await age.identityToRecipient(identity));
    clear = Buffer.from(
      "XFinder synthetic B2 protocol pilot. No customer or credential data.\n",
    );
    cipher = Buffer.from(await encrypter.encrypt(clear));
    check(cipher.length < 1024, "pilot_fixture_size_rejected");
    const name = target.prefix + "synthetic.age",
      retainUntil = now() + 10 * 60000;
    writer = createB2PilotDestination(target, { keys, fetcher, now });
    check(await writer.inspect(name) === null, "pilot_target_already_used");
    const ref = await writer.put(name, cipher, retainUntil);
    const readback = await writer.getVersion(ref, cipher.length);
    try {
      check(readback.equals(cipher), "pilot_readback_failed");
    } finally {
      readback.fill(0);
    }
    const retained = await writer.verifyRetentionVersion(ref, retainUntil);
    await writer.retain(retained, retainUntil + 60000);
    let scopeRejected = false;
    try {
      await writer.inspect("staging/forbidden.age");
    } catch (e) {
      if (e.safeCode === "b2_object_scope_rejected") scopeRejected = true;
      else throw e;
    }
    check(scopeRejected, "pilot_scope_not_rejected");
    const writerUsage = writer.usage();
    writer.close();
    writer = undefined;
    reader = createB2PilotDestination(target, {
      keys: { Reader: keys.Reader },
      fetcher,
      now,
      readOnly: true,
    });
    recovered = await reader.getVersion(ref, cipher.length);
    await reader.verifyRetentionVersion(retained, retainUntil + 60000);
    const decrypter = new age.Decrypter();
    decrypter.addIdentity(identity);
    const restored = Buffer.from(await decrypter.decrypt(recovered));
    try {
      check(restored.equals(clear), "pilot_restore_failed");
    } finally {
      restored.fill(0);
    }
    let writeRejected = false;
    try {
      await reader.put(name, cipher, retainUntil);
    } catch (e) {
      if (e.safeCode === "b2_reader_only") writeRejected = true;
      else throw e;
    }
    check(writeRejected, "pilot_reader_write_not_rejected");
    const readerUsage = reader.usage();
    check(
      writerUsage.classB + readerUsage.classB <= 80 &&
        writerUsage.classC + readerUsage.classC <= 10 &&
        writerUsage.bytes + readerUsage.bytes <= 32 * 1024 * 1024,
      "pilot_aggregate_budget_exceeded",
    );
    return {
      status: "synthetic_remote_protocol_passed",
      atUTC: new Date(now()).toISOString(),
      uploadedBytes: cipher.length,
      writerUsage,
      readerUsage,
      retainedUntilUTC: new Date(retainUntil + 60000).toISOString(),
      readbackVerified: true,
      separateReaderSessionVerified: true,
      retentionExtendedAndVerified: true,
      wrongPrefixRejected: true,
      readerWriteRejected: true,
      syntheticOnly: true,
      testArtifact: { name, fileId: ref.fileId, bytes: cipher.length },
      operationalSourceAccessed: false,
      productionChanged: false,
      credentialsIncludedInPayload: false,
      productionCoverageVerified: false,
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    writer?.close();
    reader?.close();
    clear?.fill(0);
    cipher?.fill(0);
    recovered?.fill(0);
  }
}
