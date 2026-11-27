import { preflightCandidate } from "./policy.mjs";
import { requireSafe } from "./http.mjs";
import { withDatabaseSnapshot } from "./database.mjs";
import { createSourceReaders } from "./sources.mjs";
import { createEncryptedArchive } from "./archive.mjs";

// Library-only preparation entry. No CLI, scheduler, provider credentials or
// deployment configuration are loaded here. All resources must be supplied.
export async function capturePreparedArchive(
  config,
  {
    native,
    request,
    destination,
    recipient,
    now = Date.now(),
    maxCipherBytes,
    maxDumpBytes,
    retainUntil,
    sourceLimits,
  } = {},
) {
  requireSafe(
    native?.dumpProfile !== "restricted-v1",
    "restricted_capture_requires_incremental_pipeline",
  );
  requireSafe(
    preflightCandidate(config, now).status === "preparation_contract_verified",
    "capture_preflight_rejected",
  );
  requireSafe(
    Number.isSafeInteger(maxCipherBytes) && maxCipherBytes > 0 &&
      maxCipherBytes <= config.quota.newCiphertextBytes &&
      maxCipherBytes <= config.quota.plannedReadbackBytes &&
      Number.isSafeInteger(maxDumpBytes) && maxDumpBytes > 0 &&
      Number.isSafeInteger(sourceLimits?.maxBytes) &&
      sourceLimits.maxBytes > 0 &&
      maxDumpBytes + sourceLimits.maxBytes <= config.quota.captureReadBytes,
    "capture_budget_binding_rejected",
  );
  requireSafe(
    typeof native?.contextReader === "function",
    "capture_role_context_required",
  );
  const archive = createEncryptedArchive(config, {
    destination,
    recipient,
    now,
    maxCipherBytes,
    retainUntil,
  });
  await withDatabaseSnapshot(config, {
    sql: native.sql,
    dump: native.dump,
    contextReader: native.contextReader,
    maxDumpBytes,
  }, (bytes, metadata) => archive.append(bytes, metadata));
  const sources = createSourceReaders(config, {
    ...sourceLimits,
    request,
    now: () => now,
  });
  const sourceProof = await sources.validateReadback({
    consume: (bytes, metadata) => archive.append(bytes, metadata),
  });
  const sealed = await archive.finish();
  return {
    ...sealed,
    sourceUsage: sourceProof,
    globalSnapshotCertified: false,
    productionCoverageVerified: false,
    fullServiceRpoRtoCertified: false,
    scheduleEnabled: false,
  };
}
