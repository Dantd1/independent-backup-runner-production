import { requireSafe as check } from "./http.mjs";
import { stagingArchiveTarget } from "./staging-target.mjs";
import { restoreCachedStagingBatchSnapshot } from "./recovery-cache.mjs";
const DAY = 86400000, MIB = 1024 * 1024;
const count = (n) => Number.isSafeInteger(n) && n >= 0;

// Verify the entire pinned archive before opening a native destination. Keep
// only the database/context; file bodies are handed to the consumer serially.
export async function restoreCachedCompleteStagingArchive(target, {
  cache,
  identities,
  manifestRef,
  maxCipherBytes,
  restoreDatabase,
  now = Date.now,
  maxFiles = 100000,
  maxFileBytes = 64 * MIB,
  maxTotalFileBytes = 2 * 1024 * MIB,
} = {}) {
  const p = stagingArchiveTarget(target);
  check(
    typeof restoreDatabase === "function" && count(maxCipherBytes) &&
      maxCipherBytes > 0 && maxCipherBytes <= 2 * 1024 * MIB &&
      count(maxFiles) && maxFiles <= 100000 && count(maxFileBytes) &&
      maxFileBytes > 0 && maxFileBytes <= 64 * MIB &&
      count(maxTotalFileBytes) && maxTotalFileBytes <= 2 * 1024 * MIB,
    "staging_complete_recovery_limits_rejected",
  );
  let dump,
    context,
    databaseCount = 0,
    contextCount = 0,
    fileCount = 0,
    fileBytes = 0,
    transfers = 0;
  const clock = typeof now === "function" ? now : () => now;
  const args = { cache, identities, manifestRef, maxCipherBytes, now: clock };
  try {
    const archive = await restoreCachedStagingBatchSnapshot(p, {
      ...args,
      consume: (bytes, meta) => {
        if (meta.kind === "database") {
          check(
            ++databaseCount === 1 && bytes.length <= 32 * MIB &&
              bytes.subarray(0, 5).toString() === "PGDMP",
            "staging_complete_recovery_database_rejected",
          );
          dump = Buffer.from(bytes);
        } else if (
          meta.kind === "configuration" && meta.purpose === "database-context"
        ) {
          check(
            ++contextCount === 1 && bytes.length <= 2 * MIB,
            "staging_complete_recovery_context_rejected",
          );
          try {
            context = JSON.parse(bytes.toString("utf8"));
          } catch {
            check(false, "staging_complete_recovery_context_invalid");
          }
        } else {
          check(
            ["storage", "r2", "kv"].includes(meta.kind) &&
              bytes.length <= maxFileBytes,
            "staging_complete_recovery_file_rejected",
          );
          fileCount++;
          fileBytes += bytes.length;
          check(
            fileCount <= maxFiles && fileBytes <= maxTotalFileBytes,
            "staging_complete_recovery_file_budget",
          );
        }
      },
    });
    check(
      dump && context?.format === "xfinder-postgres-context-v1" &&
        context.environment === "staging" &&
        context.projectRef === p.projectRef && Array.isArray(context.counts) &&
        context.counts.length > 0 &&
        Array.isArray(context.roles) && context.roles.length > 0 &&
        Date.parse(context.capturedAt) ===
          Date.parse(archive.databaseCapturedAt),
      "staging_complete_recovery_context_mismatch",
    );
    let written = 0, writtenBytes = 0;
    const native = await restoreDatabase(
      dump,
      context,
      async (writeVerifiedFile) => {
        check(
          ++transfers === 1 && typeof writeVerifiedFile === "function",
          "staging_complete_recovery_transfer_rejected",
        );
        await restoreCachedStagingBatchSnapshot(p, {
          ...args,
          consume: async (bytes, meta) => {
            if (!["storage", "r2", "kv"].includes(meta.kind)) return;
            check(
              await writeVerifiedFile(bytes, meta) === true,
              "staging_complete_recovery_file_not_verified",
            );
            written++;
            writtenBytes += bytes.length;
          },
        });
        check(
          written === fileCount && writtenBytes === fileBytes,
          "staging_complete_recovery_transfer_incomplete",
        );
        return {
          manifestFilesVerified: written,
          fileBytesVerified: writtenBytes,
        };
      },
    );
    check(
      transfers === 1 && written === fileCount && writtenBytes === fileBytes,
      "staging_complete_recovery_transfer_incomplete",
    );
    check(
      native?.destinationNetwork === "none" &&
        native.destinationRemoved === true &&
        count(native.tablesVerified) && native.tablesVerified > 0 &&
        count(native.rolesRestoredWithoutPasswords),
      "staging_complete_recovery_native_proof_required",
    );
    const at = clock(), captured = Date.parse(archive.databaseCapturedAt);
    check(
      Number.isFinite(at) && captured <= at && at - captured <= DAY,
      "staging_complete_recovery_point_expired",
    );
    return {
      status: "cached_complete_staging_manifest_restored",
      databaseCapturedAt: archive.databaseCapturedAt,
      completedAtUTC: new Date(at).toISOString(),
      manifestRecordsVerified: archive.recordsVerified,
      manifestFilesVerified: written,
      fileBytesVerified: writtenBytes,
      nativeTablesVerified: native.tablesVerified,
      nativeRolesVerified: native.rolesRestoredWithoutPasswords,
      destinationNetwork: "none",
      destinationRemovalReported: true,
      networkRequests: 0,
      wholeSourceCoverageIndependentlyVerified: false,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    dump?.fill(0);
    context = undefined;
  }
}
