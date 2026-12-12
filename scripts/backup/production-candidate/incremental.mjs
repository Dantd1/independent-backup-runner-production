import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { capacityDecision, preflightCandidate } from "./policy.mjs";
import { requireSafe as check } from "./http.mjs";
import { withDatabaseSnapshot } from "./database.mjs";
import { createSourceReaders } from "./sources.mjs";
import { batchBudget, createBatchWriter, planBatches } from "./batches.mjs";
import { incrementalBudgetError } from "./incremental-budget-diagnostic.mjs";

// No private recovery identity, previous plaintext index or previous manifest is
// required by the unattended writer. Names derive from data catalog versions.
export async function captureIncrementalArchive(
  config,
  {
    native,
    request,
    destination,
    recipient,
    keyVersion,
    now = Date.now(),
    retainUntil,
    maxDumpBytes,
    sourceLimits,
    maxUploadBytes,
    manifestPlainLimit,
    batchOptions = {},
    reserveRestore = false,
    preDumpBudgetProbe = false,
  } = {},
) {
  const q = config.quota;
  const probeQuota = {
    ...q,
    newCiphertextBytes: 0,
    plannedReadbackBytes: 0,
    plannedRestoreBytes: 0,
  };
  check(
    preflightCandidate({ ...config, quota: probeQuota }, now).status ===
      "preparation_contract_verified",
    "incremental_probe_preflight_rejected",
  );
  check(
    Number.isSafeInteger(maxUploadBytes) && maxUploadBytes > 0 &&
      Number.isSafeInteger(maxDumpBytes) && maxDumpBytes > 0 &&
      Number.isSafeInteger(sourceLimits?.maxBytes) &&
      maxDumpBytes + sourceLimits.maxBytes +
            (native?.dumpProfile === "restricted-v1" ? 16 * 1024 * 1024 : 0) <=
        q.captureReadBytes &&
      typeof native?.contextReader === "function",
    "incremental_limits_required",
  );
  let database,
    databaseContext,
    dbDescriptor,
    contextDescriptor,
    writer,
    sealed = false,
    forecast,
    plan,
    databaseTables;
  const source = createSourceReaders(config, {
    ...sourceLimits,
    request,
    now: () => now,
  });
  const inspected = new Map();
  const inspect = async (pack) => {
    if (!inspected.has(pack.name)) {
      inspected.set(pack.name, await destination.inspect(pack.name));
    }
    return inspected.get(pack.name);
  };
  const budgetLimits = (manifestPlainLimit) => ({
    downloadRemainingBytes: q.downloadRemainingBytes,
    uploadRemainingBytes: maxUploadBytes,
    storedBytes: q.storedBytes,
    retentionGrowthBytes: q.retentionGrowthBytes,
    remainingClassB: Math.min(q.b2.remaining.classB, q.b2.planned.classB),
    remainingClassC: Math.min(q.b2.remaining.classC, q.b2.planned.classC),
    reserveRestore,
    manifestPlainLimit,
  });
  try {
    if (preDumpBudgetProbe) {
      // Fail cheaply on source/catalog/ref bounds before the ten-minute dump.
      // This is a provisional planning bound, never a replacement for the final
      // forecast on the actual dump/context. No source file body is selected.
      const complete = Error("LOCAL_PROVISIONAL_PLAN_COMPLETE");
      try {
        await source.captureSelected({
          maxKvCacheBytes: sourceLimits.maxKvCacheBytes,
          prepare: async (descriptors) => {
            const mutable = [{
              id: "database",
              metadata: {
                kind: "database",
                capturedAt: new Date(now).toISOString(),
              },
              size: 16 * 1048576,
              contentDigest: "0".repeat(64),
            }, {
              id: "database-context",
              metadata: {
                kind: "configuration",
                purpose: "database-context",
                contextStorage: "separate-v1",
              },
              size: 16 * 1048576,
              contentDigest: "0".repeat(64),
            }];
            const provisional = planBatches(config, [
              ...mutable,
              ...descriptors,
            ], { ...batchOptions, keyVersion });
            const refs = [];
            for (const pack of provisional.packs) {
              const files = pack.descriptors.every((d) =>
                ["storage", "r2"].includes(d.metadata.kind)
              );
              const ref = files ? await inspect(pack) : null;
              check(
                !ref ||
                  ref.name === pack.name && ref.size <= pack.cipherUpperBytes,
                "incremental_existing_pack_rejected",
              );
              refs.push(ref);
            }
            const bounds = budgetLimits(
              manifestPlainLimit ??
                Math.min(8 * 1048576, 4096 + provisional.packs.length * 4096),
            );
            const estimate = batchBudget(provisional, refs, bounds);
            if (!estimate.allowed) {
              throw incrementalBudgetError(estimate, bounds, {
                provisional: true,
              });
            }
            throw complete;
          },
          consume: () => {
            throw Error("provisional_file_read_forbidden");
          },
        });
      } catch (e) {
        if (e !== complete) throw e;
      }
    }
    await withDatabaseSnapshot(config, {
      sql: native.sql,
      dump: native.dump,
      maxDumpBytes,
      contextReader: native.contextReader,
    }, (bytes, metadata) => {
      databaseTables = metadata.counts?.length;
      database = Buffer.from(bytes);
      const separateLegacyContext =
        metadata.format === "xfinder-postgres-context-v1" &&
        metadata.dumpProfile === undefined;
      if (metadata.dumpProfile === "restricted-v1" || separateLegacyContext) {
        databaseContext = Buffer.from(JSON.stringify(metadata));
        check(
          databaseContext.length <= 16 * 1024 * 1024 &&
            bytes.length + databaseContext.length + sourceLimits.maxBytes <=
              q.captureReadBytes,
          separateLegacyContext
            ? "database_context_budget_rejected"
            : "restricted_database_context_budget_rejected",
        );
        const contextStorage = separateLegacyContext
          ? { contextStorage: "separate-v1" }
          : { dumpProfile: "restricted-v1" };
        contextDescriptor = {
          id: "database-context",
          metadata: {
            kind: "configuration",
            purpose: "database-context",
            ...contextStorage,
          },
          size: databaseContext.length,
          contentDigest: createHash("sha256").update(databaseContext).digest(
            "hex",
          ),
        };
        metadata = {
          kind: "database",
          capturedAt: metadata.capturedAt,
          ...contextStorage,
        };
      }
      dbDescriptor = {
        id: "database",
        metadata,
        size: bytes.length,
        contentDigest: createHash("sha256").update(bytes).digest("hex"),
      };
    });
    let newById;
    const sourceProof = await source.captureSelected({
      maxKvCacheBytes: sourceLimits.maxKvCacheBytes,
      prepare: async (descriptors) => {
        plan = planBatches(config, [
          dbDescriptor,
          ...(contextDescriptor ? [contextDescriptor] : []),
          ...descriptors,
        ], {
          ...batchOptions,
          keyVersion,
        });
        check(
          plan.packs.length <= q.b2.planned.classB &&
            plan.packs.length <= q.b2.remaining.classB,
          "incremental_probe_class_budget",
        );
        const refs = [];
        for (const pack of plan.packs) {
          const ref = await inspect(pack);
          check(
            !ref || ref.name === pack.name && ref.size <= pack.cipherUpperBytes,
            "incremental_existing_pack_rejected",
          );
          refs.push(ref);
        }
        const limit = manifestPlainLimit ??
          Math.min(8 * 1024 * 1024, 4096 + plan.packs.length * 4096);
        const bounds = budgetLimits(limit);
        forecast = batchBudget(plan, refs, bounds);
        if (!forecast.allowed) throw incrementalBudgetError(forecast, bounds);
        const executionQuota = {
          ...q,
          newCiphertextBytes: forecast.newCipherUpper,
          plannedReadbackBytes: forecast.downloadUpper - forecast.restoreBytes,
          plannedRestoreBytes: forecast.restoreBytes,
        };
        check(
          capacityDecision(executionQuota, now).allowed,
          "incremental_execution_preflight_rejected",
        );
        writer = createBatchWriter(config, {
          plan,
          destination,
          recipient,
          retainUntil,
          maxCipherBytes: forecast.newCipherUpper,
          manifestPlainLimit: limit,
          now,
        });
        newById = new Map();
        const order = [];
        for (let i = 0; i < plan.packs.length; i++) {
          const pack = plan.packs[i];
          if (refs[i]) {
            await writer.reuse(pack, refs[i]);
            continue;
          }
          for (const d of pack.descriptors) {
            if (d.id === "database") await writer.append(pack, d, database);
            else if (d.id === "database-context") {
              await writer.append(pack, d, databaseContext);
            } else {
              newById.set(d.id, pack);
              order.push(d.id);
            }
          }
        }
        return order;
      },
      consume: (bytes, d) => writer.append(newById.get(d.id), d, bytes),
    });
    const result = await writer.finish();
    sealed = true;
    return {
      ...result,
      capturedAt: dbDescriptor.metadata.capturedAt,
      sourceUsage: sourceProof,
      essentialData: {
        databaseCapturedAt: dbDescriptor.metadata.capturedAt,
        filesCapturedAt: new Date(now).toISOString(),
        tables: databaseTables ?? null,
        files: sourceProof.records,
      },
      forecast,
      globalSnapshotCertified: false,
      scheduleEnabled: false,
    };
  } finally {
    database?.fill(0);
    databaseContext?.fill(0);
    if (!sealed) writer?.abort();
  }
}
