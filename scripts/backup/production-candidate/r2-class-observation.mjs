import { requireSafe as check } from "./http.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const standard = (label) => ["Standard", "STANDARD"].includes(label);

// Analytics is evidence about a time window, not a live object inventory.
export function summarizeR2ClassObservation(value, at = Date.now()) {
  const observed = Date.parse(value?.observedAt),
    since = Date.parse(value?.sinceUTC),
    until = Date.parse(value?.untilUTC);
  check(
    value?.status === "r2_class_analytics_observed" &&
      Number.isFinite(observed) && Number.isFinite(since) &&
      Number.isFinite(until) && until - since === 3600000 &&
      until <= observed && observed <= at && at - observed <= 1800000 &&
      Array.isArray(value.storage) && value.storage.length <= 128 &&
      Array.isArray(value.operations) && value.operations.length <= 128,
    "r2_class_observation_required",
  );
  const dimension = (r) => {
    check(
      /^[a-z0-9][a-z0-9.-]{0,62}$/.test(r?.bucketName ?? "") &&
        typeof r.storageClass === "string" &&
        /^[a-zA-Z0-9 _-]{0,64}$/.test(r.storageClass),
      "r2_class_dimension_rejected",
    );
  };
  const buckets = new Map(),
    nonStandardStorageWithData = [],
    zeroOnlyNonStandardRows = [],
    nonStandardOperationsWithRequests = [];
  for (const row of value.storage) {
    dimension(row);
    const time = Date.parse(row.windowStartUTC);
    check(
      [row.maxPayloadBytes, row.maxMetadataBytes, row.maxObjectCount].every(
        count,
      ) && Number.isFinite(time) && time >= since - 300000 && time <= until,
      "r2_class_storage_rejected",
    );
    const hasData = row.maxPayloadBytes > 0 || row.maxMetadataBytes > 0 ||
      row.maxObjectCount > 0;
    if (!standard(row.storageClass)) {
      // Zero-byte objects still matter: count and metadata must also be zero.
      (hasData ? nonStandardStorageWithData : zeroOnlyNonStandardRows).push({
        ...row,
      });
    }
    const current = buckets.get(row.bucketName);
    // A newer zero-only class must not make older nonempty storage look fresh.
    if (
      !current || (hasData && !current.hasDataObserved) ||
      (hasData === current.hasDataObserved &&
        time > Date.parse(current.latestSampleWindowUTC))
    ) {
      buckets.set(row.bucketName, {
        bucketName: row.bucketName,
        latestSampleWindowUTC: row.windowStartUTC,
        sampleAgeUpperMs: at - time,
        hasDataObserved: hasData,
      });
    }
  }
  for (const row of value.operations) {
    dimension(row);
    check(count(row.requests), "r2_class_operation_rejected");
    if (!standard(row.storageClass) && row.requests > 0) {
      nonStandardOperationsWithRequests.push({ ...row });
    }
  }
  const samples = [...buckets.values()].sort((a, b) =>
    a.bucketName.localeCompare(b.bucketName)
  );
  return {
    status: "r2_class_observation_summarized",
    observedAt: value.observedAt,
    evaluatedAt: new Date(at).toISOString(),
    buckets: samples,
    bucketsWithOldSamples: samples.filter((r) => r.sampleAgeUpperMs > 1800000)
      .map((r) => r.bucketName),
    zeroOnlyNonStandardRows,
    nonStandardStorageWithData,
    nonStandardOperationsWithRequests,
    nonStandardUsageObserved: nonStandardStorageWithData.length > 0 ||
      nonStandardOperationsWithRequests.length > 0,
    emptyStorage: value.storage.length === 0,
    operationsEvidenceAbsent: value.operations.length === 0,
    saturated: value.storage.length === 128 || value.operations.length === 128,
    // Absence of a nonzero IA row is not a completeness or freshness proof.
    objectInventoryComplete: false,
    allParticipantsVerified: false,
    policyAdmitted: false,
  };
}
