import { createHash } from "node:crypto";
import { requireSafe as check } from "./http.mjs";
import { stagingArchiveTarget } from "./staging-target.mjs";
import { createStagingCompleteSourceReaders } from "./sources.mjs";
import {
  batchBudget,
  createStagingBatchWriter,
  planStagingBatches,
} from "./batches.mjs";
const DAY = 86400000;

// Candidate only: full source catalog, fresh whole database, no health or cron.
export async function captureCompleteStagingArchive(target, {
  captureDatabase,
  transport,
  readerIds,
  sourceLimits,
  destination,
  recipient,
  keyVersion,
  reuseExistingPacks = false,
  reuseEncryption,
  budget,
  maxUploadBytes = 48 * 1024 * 1024,
  retainUntil,
  batchOptions = {},
  now = Date.now,
} = {}) {
  const buffers = [];
  let p, writer, sealed = false, forecast, plan;
  function gate() {
    const at = now(), observed = Date.parse(budget?.observedAtUTC);
    check(
      Number.isFinite(at) && budget?.zeroSpendCapsVerified === true &&
        Number.isFinite(observed) && observed <= at &&
        at - observed <= 1800000 &&
        new Date(at).toISOString().slice(0, 10) ===
          new Date(observed).toISOString().slice(0, 10),
      "staging_complete_current_budget_required",
    );
    return at;
  }
  try {
    p = stagingArchiveTarget(target);
    const started = gate();
    check(
      typeof captureDatabase === "function" &&
        typeof transport?.request === "function" &&
        typeof transport?.close === "function" &&
        typeof transport?.usage === "function" &&
        Number.isSafeInteger(maxUploadBytes) && maxUploadBytes > 0 &&
        maxUploadBytes <= 48 * 1024 * 1024 &&
        Number.isSafeInteger(retainUntil) && retainUntil > started &&
        retainUntil <= started + 31 * DAY &&
        typeof reuseExistingPacks === "boolean" && (!reuseExistingPacks ||
          reuseEncryption?.recipient === recipient &&
            reuseEncryption?.keyVersion === keyVersion),
      "staging_complete_inputs_rejected",
    );
    const sources = createStagingCompleteSourceReaders(p, {
      ...sourceLimits,
      readerIds,
      request: transport.request,
      now,
    });
    const db = await captureDatabase();
    if (Buffer.isBuffer(db?.dump)) buffers.push(db.dump);
    const at = gate();
    check(
      Buffer.isBuffer(db?.dump) && db.dump.length <= 32 * 1024 * 1024 &&
        db.dump.subarray(0, 5).toString() === "PGDMP" &&
        db.context?.environment === "staging" &&
        db.context.projectRef === p.projectRef &&
        Number.isFinite(Date.parse(db.context.capturedAt)) &&
        Date.parse(db.context.capturedAt) >= started &&
        Date.parse(db.context.capturedAt) <= at,
      "staging_complete_database_rejected",
    );
    const context = Buffer.from(JSON.stringify(db.context));
    buffers.push(context);
    check(context.length <= 2 * 1024 * 1024, "staging_complete_context_limit");
    const fixed = [{
      id: "database",
      bytes: db.dump,
      metadata: { kind: "database", capturedAt: db.context.capturedAt },
    }, {
      id: "database-context",
      bytes: context,
      metadata: {
        kind: "configuration",
        purpose: "database-context",
        environment: "staging",
        projectRef: p.projectRef,
      },
    }];
    const descriptors = fixed.map((r) => ({
      id: r.id,
      size: r.bytes.length,
      metadata: r.metadata,
      contentDigest: createHash("sha256").update(r.bytes).digest("hex"),
    }));
    const newById = new Map();
    const sourceProof = await sources.captureSelected({
      maxKvCacheBytes: sourceLimits?.maxKvCacheBytes,
      prepare: async (entries) => {
        gate();
        plan = planStagingBatches(p, [...descriptors, ...entries], {
          ...batchOptions,
          keyVersion,
        });
        check(
          Number.isSafeInteger(budget?.remainingClassB) &&
            plan.packs.length + 2 <= budget.remainingClassB,
          "staging_complete_probe_budget_rejected",
        );
        const refs = [];
        for (const pack of plan.packs) {
          gate();
          const ref = reuseExistingPacks
            ? await destination.inspect(pack.name)
            : null;
          check(
            !ref ||
              ref.name === pack.name && Number.isSafeInteger(ref.size) &&
                ref.size > 0 &&
                ref.size <= pack.cipherUpperBytes &&
                typeof ref.fileId === "string" && ref.fileId.length > 0 &&
                ref.fileId.length <= 512 &&
                /^[a-f0-9]{40}$/.test(ref.sha1 || ""),
            "staging_complete_existing_pack_rejected",
          );
          refs.push(ref);
        }
        const manifestPlainLimit = Math.min(
          8 * 1024 * 1024,
          4096 + plan.packs.length * 4096,
        );
        forecast = batchBudget(plan, refs, {
          ...budget,
          uploadRemainingBytes: maxUploadBytes,
          manifestPlainLimit,
          reserveRestore: true,
        });
        check(
          forecast.allowed && forecast.downloadUpper <= 128 * 1024 * 1024,
          "staging_complete_forecast_rejected",
        );
        writer = createStagingBatchWriter(p, {
          plan,
          destination,
          recipient,
          retainUntil,
          manifestPlainLimit,
          maxCipherBytes: forecast.newCipherUpper,
          now: gate(),
        });
        const order = [], index = new Map(fixed.map((r) => [r.id, r.bytes]));
        for (let i = 0; i < plan.packs.length; i++) {
          gate();
          const pack = plan.packs[i];
          if (refs[i]) {
            await writer.reuse(pack, refs[i]);
            continue;
          }
          for (const d of pack.descriptors) {
            if (index.has(d.id)) await writer.append(pack, d, index.get(d.id));
            else {
              newById.set(d.id, pack);
              order.push(d.id);
            }
          }
        }
        return order;
      },
      consume: async (bytes, descriptor) => {
        gate();
        await writer.append(newById.get(descriptor.id), descriptor, bytes);
      },
    });
    gate();
    const result = await writer.finish();
    sealed = true;
    gate();
    const usage = transport.usage();
    check(
      [usage?.requests, usage?.bytes].every((n) =>
        Number.isSafeInteger(n) && n >= 0
      ),
      "staging_complete_transport_usage_rejected",
    );
    return {
      ...result,
      capturedAt: db.context.capturedAt,
      fileCoverage: "complete_source_catalog",
      completeFileRecoveryVerified: false,
      sourceProof,
      forecast,
      transportUsage: { requests: usage.requests, bytes: usage.bytes },
      globalSnapshotCertified: false,
      scheduleEnabled: false,
      healthPublished: false,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    buffers.forEach((b) => b.fill(0));
    if (!sealed) writer?.abort();
    transport?.close?.();
  }
}
