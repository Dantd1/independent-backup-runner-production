import { createHash } from "node:crypto";
import { requireSafe as check } from "./http.mjs";
import { stagingArchiveTarget } from "./staging-target.mjs";
import {
  batchBudget,
  createStagingBatchWriter,
  planStagingBatches,
  restoreStagingBatchSnapshot,
} from "./batches.mjs";
import { restoreCachedStagingBatchSnapshot } from "./recovery-cache.mjs";
const hash = (x) => createHash("sha256").update(x).digest("hex");

// Complete database snapshot, explicitly representative file sample. No health
// marker, scheduler or claim of complete file/RPO coverage can be published here.
export async function captureStagingIntegrated(
  target,
  {
    captureDatabase,
    sources,
    destination,
    recipient,
    retainUntil,
    budget,
    now = Date.now,
    reuseExistingPacks = false,
    keyVersion = "staging-existing-v1",
    reuseEncryption,
  },
) {
  const p = stagingArchiveTarget(target), buffers = [], records = [];
  let writer, sealed = false;
  try {
    check(
      typeof reuseExistingPacks === "boolean" &&
        (!reuseExistingPacks || typeof destination?.inspect === "function" &&
            reuseEncryption?.recipient === recipient &&
            reuseEncryption?.keyVersion === keyVersion),
      "staging_reuse_encryption_context_required",
    );
    const db = await captureDatabase();
    buffers.push(db.dump);
    check(
      Buffer.isBuffer(db.dump) &&
        db.dump.subarray(0, 5).toString() === "PGDMP" &&
        db.dump.length <= 32 * 1024 * 1024 &&
        db.context?.environment === "staging" &&
        db.context.projectRef === p.projectRef &&
        Date.parse(db.context.capturedAt) <= now() &&
        now() - Date.parse(db.context.capturedAt) <= 86400000,
      "staging_database_capture_rejected",
    );
    const context = Buffer.from(JSON.stringify(db.context));
    buffers.push(context);
    check(context.length <= 2 * 1024 * 1024, "staging_context_limit");
    records.push({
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
    });
    const before = await sources.catalogs(),
      selected = sources.select(before, db.context.capturedAt);
    check(
      selected.length === 3 && new Set(selected.map((x) => x.kind)).size === 3,
      "staging_sample_scope_rejected",
    );
    for (const record of selected) {
      const bytes = await sources.read(record);
      buffers.push(bytes);
      check(bytes.length <= 2 * 1024 * 1024, "staging_sample_object_limit");
      records.push({ id: record.kind + "/sample", bytes, metadata: record });
    }
    const after = await sources.catalogs();
    for (const record of selected) {
      const latest = after[record.kind].find((x) =>
        record.kind === "storage"
          ? x.bucket === record.item.bucket && x.name === record.item.name
          : record.kind === "r2"
          ? x.key === record.item.key
          : x.name === record.item.name
      );
      check(
        latest && JSON.stringify(latest) === JSON.stringify(record.item),
        "staging_sample_catalog_drift",
      );
      if (record.kind === "kv") {
        const again = await sources.read(record);
        try {
          check(
            again.equals(records.find((x) => x.id === "kv/sample").bytes),
            "staging_kv_value_changed",
          );
        } finally {
          again.fill(0);
        }
      }
    }
    const descriptors = records.map((r) => ({
      id: r.id,
      metadata: r.metadata,
      size: r.bytes.length,
      contentDigest: hash(r.bytes),
    }));
    const plan = planStagingBatches(p, descriptors, {
      keyVersion,
      bucketCount: 8,
    });
    const existing = [];
    for (const pack of plan.packs) {
      const ref = reuseExistingPacks
        ? await destination.inspect(pack.name)
        : null;
      check(
        !ref || ref.name === pack.name && Number.isSafeInteger(ref.size) &&
            ref.size > 0 && ref.size <= pack.cipherUpperBytes &&
            typeof ref.fileId === "string" && ref.fileId.length > 0 &&
            ref.fileId.length <= 512 &&
            /^[a-f0-9]{40}$/.test(ref.sha1 || ""),
        "staging_existing_pack_rejected",
      );
      existing.push(ref);
    }
    const forecast = batchBudget(plan, existing, {
      ...budget,
      manifestPlainLimit: 65536,
      reserveRestore: true,
    });
    check(
      forecast.allowed && forecast.downloadUpper <= 128 * 1024 * 1024 &&
        forecast.newCipherUpper <= 48 * 1024 * 1024,
      "staging_integrated_budget_rejected",
    );
    writer = createStagingBatchWriter(p, {
      plan,
      destination,
      recipient,
      retainUntil,
      maxCipherBytes: forecast.newCipherUpper,
      manifestPlainLimit: 65536,
      now: now(),
    });
    const index = new Map(records.map((r) => [r.id, r]));
    for (let i = 0; i < plan.packs.length; i++) {
      const pack = plan.packs[i];
      if (existing[i]) {
        await writer.reuse(pack, existing[i]);
        continue;
      }
      for (const d of pack.descriptors) {
        await writer.append(pack, d, index.get(d.id).bytes);
      }
    }
    const result = await writer.finish();
    sealed = true;
    return {
      ...result,
      capturedAt: db.context.capturedAt,
      forecast,
      sourceUsage: sources.usage(),
      capturedDatabaseBytes: db.dump.length,
      sampleKinds: ["storage", "r2", "kv"],
      fileCoverage: "representative_sample_only",
      completeFileCoverageVerified: false,
      globalSnapshotCertified: false,
    };
  } finally {
    buffers.forEach((x) => x.fill(0));
    if (!sealed) writer?.abort();
    sources.close();
  }
}

export async function restoreStagingIntegrated(
  target,
  options,
) {
  return restoreIntegrated(target, options, restoreStagingBatchSnapshot);
}

// The cache reader has no network fallback and verifies the full point before
// the native consumer receives any plaintext.
export async function restoreCachedStagingIntegrated(target, options) {
  const result = await restoreIntegrated(
    target,
    options,
    restoreCachedStagingBatchSnapshot,
  );
  const at = typeof options.now === "function"
    ? options.now()
    : options.now ?? Date.now();
  const captured = Date.parse(result.databaseSnapshotCapturedAt);
  check(
    Number.isFinite(at) && captured <= at &&
      at - captured <= (options.maxDatabaseAgeMs ?? 86400000),
    "staging_cached_native_point_expired",
  );
  return {
    ...result,
    status: "staging_cached_integrated_restore_passed",
    nativeRestoreCompletedAtUTC: new Date(at).toISOString(),
  };
}

async function restoreIntegrated(
  target,
  { restoreDatabase, ...options },
  restore,
) {
  const p = stagingArchiveTarget(target), files = [];
  let dump, context;
  try {
    const archive = await restore(p, {
      ...options,
      consume(bytes, meta) {
        if (meta.kind === "database") {
          check(!dump, "staging_duplicate_database");
          dump = Buffer.from(bytes);
        } else if (
          meta.kind === "configuration" && meta.purpose === "database-context"
        ) {
          check(!context, "staging_duplicate_context");
          context = JSON.parse(bytes.toString());
        } else {
          check(
            ["storage", "r2", "kv"].includes(meta.kind) && files.length < 3,
            "staging_restored_kind_rejected",
          );
          files.push({ bytes: Buffer.from(bytes), metadata: meta });
        }
      },
    });
    check(
      dump && context?.environment === "staging" &&
        context.projectRef === p.projectRef && files.length === 3 &&
        new Set(files.map((x) => x.metadata.kind)).size === 3,
      "staging_integrated_restore_incomplete",
    );
    const restored = await restoreDatabase(dump, context, files);
    return {
      status: "staging_integrated_capture_restore_passed",
      archive,
      restored,
      fileCoverage: "representative_sample_only",
      databaseSnapshotCapturedAt: context.capturedAt,
      completeFileCoverageVerified: false,
      productionChanged: false,
      fullServiceRpoRtoCertified: false,
    };
  } finally {
    dump?.fill(0);
    files.forEach((x) => x.bytes.fill(0));
  }
}
