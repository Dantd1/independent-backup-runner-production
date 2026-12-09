import { Buffer } from "node:buffer";
import { productionContract, validateBindings } from "./policy.mjs";
import { requireSafe as check } from "./http.mjs";
import { restoreCachedBatchSnapshot } from "./recovery-cache.mjs";
import { restoreCompleteProductionNative } from "./staging-complete-native.mjs";

// Production is the source identity, never the restoration destination.
// Verify every pinned ciphertext before any disposable native destination.
export async function restoreCachedCompleteProductionArchive(config, {
  cache,
  identities,
  manifestRef,
  maxCipherBytes,
  now = Date.now,
  restoreNative = restoreCompleteProductionNative,
  maxFiles = 100000,
  maxFileBytes = 64 * 1024 * 1024,
  maxTotalFileBytes = 2 * 1024 * 1024 * 1024,
} = {}) {
  const contract = productionContract(config.anchors);
  validateBindings(contract, config.observed);
  check(
    typeof restoreNative === "function" &&
      [maxFiles, maxFileBytes, maxTotalFileBytes].every((n) =>
        Number.isSafeInteger(n) && n > 0
      ) && maxFiles <= 100000 && maxFileBytes <= 64 * 1024 * 1024 &&
      maxTotalFileBytes <= 2 * 1024 * 1024 * 1024,
    "production_complete_limits_rejected",
  );
  const args = { cache, identities, manifestRef, maxCipherBytes, now };
  let dump,
    context,
    separateContext,
    contextStorage,
    dbMetadata,
    databases = 0,
    contexts = 0,
    files = 0,
    bytes = 0,
    transfers = 0;
  try {
    const archive = await restoreCachedBatchSnapshot(config, {
      ...args,
      consume(body, meta) {
        if (meta.kind === "database") {
          check(
            ++databases === 1 && body.length <= 128 * 1024 * 1024 &&
              body.subarray(0, 5).toString() === "PGDMP",
            "production_complete_database_rejected",
          );
          dump = Buffer.from(body);
          dbMetadata = structuredClone(meta);
          check(
            meta.contextStorage === undefined ||
              (meta.contextStorage === "separate-v1" &&
                meta.dumpProfile === undefined),
            "production_complete_context_storage_rejected",
          );
          if (
            meta.dumpProfile !== "restricted-v1" &&
            meta.contextStorage === undefined
          ) context = dbMetadata;
        } else if (
          meta.kind === "configuration" && meta.purpose === "database-context"
        ) {
          check(
            ++contexts === 1 &&
              ((meta.dumpProfile === "restricted-v1" &&
                meta.contextStorage === undefined) ||
                (meta.contextStorage === "separate-v1" &&
                  meta.dumpProfile === undefined)) &&
              body.length <= 16 * 1024 * 1024,
            "production_complete_separate_context_rejected",
          );
          try {
            separateContext = JSON.parse(body.toString("utf8"));
            contextStorage = meta.contextStorage ?? meta.dumpProfile;
          } catch {
            check(false, "production_complete_context_json_rejected");
          }
        } else {
          check(
            ["storage", "r2", "kv"].includes(meta.kind) &&
              body.length <= maxFileBytes,
            "production_complete_file_rejected",
          );
          check(
            ++files <= maxFiles && (bytes += body.length) <= maxTotalFileBytes,
            "production_complete_file_budget",
          );
        }
      },
    });
    const separateLegacyContext = dbMetadata?.contextStorage === "separate-v1";
    if (separateLegacyContext || dbMetadata?.dumpProfile === "restricted-v1") {
      context = separateContext;
    }
    check(
      dump && context?.format === "xfinder-postgres-context-v1" &&
        (dbMetadata.dumpProfile === "restricted-v1"
          ? contexts === 1 && context.dumpProfile === "restricted-v1" &&
            context.kind === "database" && contextStorage === "restricted-v1"
          : separateLegacyContext
          ? contexts === 1 && context.dumpProfile === undefined &&
            context.kind === "database" && contextStorage === "separate-v1"
          : contexts === 0) &&
        context.environment === "production" &&
        context.projectRef === contract.production.projectRef &&
        context.counts?.length > 0 && context.roles?.length > 0 &&
        Date.parse(context.capturedAt) ===
          Date.parse(archive.databaseCapturedAt),
      "production_complete_context_rejected",
    );
    let written = 0, writtenBytes = 0;
    const native = await restoreNative(config, dump, context, async (write) => {
      check(
        ++transfers === 1 && typeof write === "function",
        "production_complete_transfer_rejected",
      );
      await restoreCachedBatchSnapshot(config, {
        ...args,
        consume: async (body, meta) => {
          if (
            meta.kind === "database" ||
            (meta.kind === "configuration" &&
              meta.purpose === "database-context")
          ) return;
          check(
            await write(body, meta) === true,
            "production_complete_file_ack_required",
          );
          written++;
          writtenBytes += body.length;
        },
      });
      return { filesVerified: written, fileBytesVerified: writtenBytes };
    });
    check(
      transfers === 1 && files === written && bytes === writtenBytes &&
        native?.destinationNetwork === "none" &&
        native.destinationRemoved === true &&
        native.tablesVerified === context.counts.length &&
        native.rolesRestoredWithoutPasswords === context.roles.length,
      "production_complete_native_proof_required",
    );
    const at = typeof now === "function" ? now() : now;
    check(
      at >= Date.parse(context.capturedAt) &&
        at - Date.parse(context.capturedAt) <= 86400000,
      "production_complete_point_expired",
    );
    return {
      status: "cached_complete_production_data_restored",
      databaseCapturedAt: context.capturedAt,
      filesVerified: written,
      fileBytesVerified: writtenBytes,
      nativeTablesVerified: native.tablesVerified,
      nativeRolesVerified: native.rolesRestoredWithoutPasswords,
      destinationNetwork: "none",
      destinationRemoved: true,
      networkRequests: 0,
      essentialApplicationFlowsVerified:
        native.essentialApplicationFlowsVerified === true,
      ...(native.essentialFlowProof
        ? { essentialFlowProof: native.essentialFlowProof }
        : {}),
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    dump?.fill(0);
    context = undefined;
    separateContext = undefined;
  }
}
