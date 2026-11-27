import { requireSafe as check } from "./http.mjs";
import { stagingArchiveTarget } from "./staging-target.mjs";
import { reserveLocalBackupBudget } from "./local-budget-ledger.mjs";
import { createStagingCompleteSourceReaders } from "./sources.mjs";
import {
  batchBudget,
  createStagingBatchWriter,
  planStagingBatches,
} from "./batches.mjs";

// Optional local coordinator; not installed in the recurring remote runner.
export async function seedReservedCompleteStagingSourceBatches(target, {
  reservation,
  ...options
} = {}) {
  let delegated = false;
  try {
    stagingArchiveTarget(target);
    const receipt = await reserveLocalBackupBudget({
      ...reservation,
      now: options.now?.() ?? Date.now(),
    });
    if (!receipt.execute) {
      return { status: "staging_seed_already_reserved", executed: false };
    }
    const allocation = reservation.amounts;
    delegated = true;
    return await seedCompleteStagingSourceBatches(target, {
      ...options,
      maxUploadBytes: Math.min(
        options.maxUploadBytes ?? 48 * 1024 * 1024,
        allocation.storageBytes,
      ),
      budget: {
        ...options.budget,
        observedAtUTC: reservation.observation.observedAtUTC,
        zeroSpendCapsVerified: true,
        downloadRemainingBytes: Math.min(
          options.budget?.downloadRemainingBytes,
          allocation.downloadBytes,
        ),
        remainingClassB: Math.min(
          options.budget?.remainingClassB,
          allocation.classB,
        ),
        remainingClassC: Math.min(
          options.budget?.remainingClassC,
          allocation.classC,
        ),
      },
    });
  } finally {
    if (!delegated) options.transport?.close?.();
  }
}

// Complete packs only. No database or manifest is created by a seed window.
export async function seedCompleteStagingSourceBatches(target, {
  transport,
  readerIds,
  sourceLimits,
  destination,
  recipient,
  keyVersion,
  reuseEncryption,
  budget,
  retainUntil,
  maxNewPacks,
  maxUploadBytes = 48 * 1024 * 1024,
  batchOptions = {},
  now = Date.now,
} = {}) {
  let writer, selected = [], total = 0, missing = 0, forecast;
  function gate() {
    const at = now(), observed = Date.parse(budget?.observedAtUTC);
    check(
      Number.isFinite(at) && budget?.zeroSpendCapsVerified === true &&
        Number.isFinite(observed) &&
        observed <= at && at - observed <= 1800000 &&
        new Date(at).toISOString().slice(0, 10) ===
          new Date(observed).toISOString().slice(0, 10),
      "staging_seed_current_budget_required",
    );
    return at;
  }
  try {
    const p = stagingArchiveTarget(target), at = gate();
    check(
      typeof transport?.request === "function" &&
        typeof transport?.close === "function" &&
        Number.isSafeInteger(maxNewPacks) && maxNewPacks > 0 &&
        maxNewPacks <= 64 &&
        Number.isSafeInteger(maxUploadBytes) && maxUploadBytes > 0 &&
        maxUploadBytes <= 48 * 1024 * 1024 &&
        Number.isSafeInteger(retainUntil) && retainUntil > at &&
        retainUntil <= at + 31 * 86400000 &&
        reuseEncryption?.recipient === recipient &&
        reuseEncryption?.keyVersion === keyVersion,
      "staging_seed_inputs_rejected",
    );
    const source = createStagingCompleteSourceReaders(p, {
      ...sourceLimits,
      readerIds,
      request: transport.request,
      now,
    });
    const sourceProof = await source.captureSelected({
      maxKvCacheBytes: sourceLimits?.maxKvCacheBytes,
      prepare: async (descriptors) => {
        gate();
        const plan = planStagingBatches(p, descriptors, {
          ...batchOptions,
          keyVersion,
        });
        total = plan.packs.length;
        const probeBytes = total * 16384;
        check(
          Number.isSafeInteger(budget?.remainingClassB) &&
            total + 2 <= budget.remainingClassB &&
            Number.isSafeInteger(budget?.downloadRemainingBytes) &&
            probeBytes <= budget.downloadRemainingBytes,
          "staging_seed_probe_budget_rejected",
        );
        const absent = [];
        for (const pack of plan.packs) {
          gate();
          const ref = await destination.inspect(pack.name);
          check(
            !ref ||
              ref.name === pack.name && Number.isSafeInteger(ref.size) &&
                ref.size > 0 &&
                ref.size <= pack.cipherUpperBytes &&
                typeof ref.fileId === "string" && ref.fileId.length > 0 &&
                ref.fileId.length <= 512 &&
                /^[a-f0-9]{40}$/.test(ref.sha1 || ""),
            "staging_seed_existing_pack_rejected",
          );
          if (!ref) absent.push(pack);
        }
        missing = absent.length;
        const partial = (packs) => ({
          ...plan,
          packs,
          records: packs.reduce((n, pack) => n + pack.descriptors.length, 0),
        });
        for (const pack of absent) {
          if (selected.length >= maxNewPacks) break;
          const packs = [...selected, pack];
          const next = batchBudget(partial(packs), packs.map(() => null), {
            ...budget,
            downloadRemainingBytes: budget.downloadRemainingBytes - probeBytes,
            remainingClassB: budget.remainingClassB - total,
            uploadRemainingBytes: maxUploadBytes,
            manifestPlainLimit: 4096 + packs.length * 4096,
            metadataBytesPerRequest: 16384,
          });
          if (next.allowed) {
            selected = packs;
            forecast = next;
          }
        }
        if (!selected.length) return [];
        writer = createStagingBatchWriter(p, {
          plan: partial(selected),
          destination,
          recipient,
          retainUntil,
          maxCipherBytes: forecast.newCipherUpper,
          manifestPlainLimit: 4096 + selected.length * 4096,
          now: gate(),
        });
        return selected.flatMap((pack) => pack.descriptors.map((d) => d.id));
      },
      consume: (() => {
        let pack = 0, record = 0;
        return async (bytes, descriptor) => {
          gate();
          await writer.append(selected[pack], descriptor, bytes);
          if (++record === selected[pack].descriptors.length) {
            pack++;
            record = 0;
          }
        };
      })(),
    });
    gate();
    return {
      status: selected.length
        ? "staging_source_packs_preseeded"
        : missing
        ? "staging_seed_window_too_small"
        : "staging_source_packs_already_present",
      totalPacks: total,
      existingPacks: total - missing,
      newPacks: selected.length,
      pendingPacks: missing - selected.length,
      sourceProof,
      forecast: forecast ?? null,
      databaseCaptured: false,
      snapshotPublished: false,
      healthPublished: false,
      recoveryVerified: false,
      scheduleEnabled: false,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    writer?.abort();
    transport?.close?.();
  }
}
