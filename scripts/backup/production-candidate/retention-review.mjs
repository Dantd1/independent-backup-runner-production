import { requireSafe as check } from "./http.mjs";
import { storagePartitionCap } from "../account-partitions.mjs";

export const RETENTION_BUCKETS = Object.freeze([
  "xfinder-backup-production",
  "xfinder-backup-staging-20261120",
]);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const errors = new WeakMap();
const reviews = new WeakSet();

// Diagnostic summary only: no file catalog, issuer, token or provider body.
// Historical cache reads retain their original date and never admit a capture.
export function summarizeRetentionInventory(inventory, at = Date.now()) {
  const observed = Date.parse(inventory?.observedAt);
  check(
    inventory?.inventoryComplete === true &&
      inventory.fileBodiesRead === false &&
      typeof inventory.observedAt === "string" && Number.isFinite(observed) &&
      observed <= at &&
      inventory.buckets?.length === 2 && count(inventory.totalStoredBytes),
    "retention_inventory_invalid",
  );
  const buckets = RETENTION_BUCKETS.map((name) => {
    const found = inventory.buckets.filter((b) => b.bucketName === name);
    check(
      found.length === 1 && count(found[0].totalStoredBytes),
      "retention_bucket_invalid",
    );
    return { bucketName: name, totalStoredBytes: found[0].totalStoredBytes };
  });
  check(
    buckets.reduce((n, b) => n + b.totalStoredBytes, 0) ===
      inventory.totalStoredBytes,
    "retention_inventory_total_mismatch",
  );
  return {
    observedAt: new Date(observed).toISOString(),
    observationCurrent: at - observed <= 1800000,
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: inventory.totalStoredBytes,
    buckets,
  };
}

export function reviewRetentionProjection(inventory, profile, at = Date.now()) {
  const snapshot = summarizeRetentionInventory(inventory, at);
  const partitions = profile?.accountPartitions;
  const caps = RETENTION_BUCKETS.map((name) =>
    storagePartitionCap(partitions, name, RETENTION_BUCKETS)
  );
  check(
    count(profile.uploadBytesPerAttempt) && profile.uploadBytesPerAttempt > 0 &&
      profile.uploadBytesPerAttempt <= 64 * 1048576 &&
      count(profile.futureRetentionBytes) && profile.environmentGrowthBytes &&
      Object.keys(profile.environmentGrowthBytes).length === 2 &&
      RETENTION_BUCKETS.every((n) =>
        count(profile.environmentGrowthBytes[n])
      ) &&
      RETENTION_BUCKETS.reduce(
          (n, name) => n + profile.environmentGrowthBytes[name],
          0,
        ) === profile.futureRetentionBytes,
    "capacity_environment_growth_required",
  );
  const buckets = snapshot.buckets.map((b, i) => {
    const growth = profile.environmentGrowthBytes[b.bucketName];
    const projected = b.totalStoredBytes + growth +
      profile.uploadBytesPerAttempt;
    check(Number.isSafeInteger(projected), "capacity_forecast_overflow");
    return {
      ...b,
      growthReservedBytes: growth,
      nextUploadReservedBytes: profile.uploadBytesPerAttempt,
      storageCapBytes: caps[i],
      projectedBytes: projected,
      headroomBytes: caps[i] - projected,
      fits: projected <= caps[i],
    };
  });
  const projectedBytes = buckets.reduce(
    (n, b) => n + b.projectedBytes,
    partitions.otherStorageReservedBytes,
  );
  check(Number.isSafeInteger(projectedBytes), "capacity_forecast_overflow");
  const review = {
    version: 1,
    ...snapshot,
    diagnosticOnly: true,
    accountPartitions: structuredClone(partitions),
    buckets,
    otherStorageReservedBytes: partitions.otherStorageReservedBytes,
    projectedIncludingOtherReserveBytes: projectedBytes,
    accountGuardBytes: 9000000000,
    fits: projectedBytes <= 9000000000 && buckets.every((b) => b.fits),
    capacityAdmitted: false,
  };
  reviews.add(review);
  return review;
}

export function requireRetentionFits(review) {
  check(reviews.has(review), "retention_review_required");
  if (!review.fits) {
    const code = review.buckets.some((b) => !b.fits)
      ? "capacity_environment_retention_exceeds_guard"
      : "capacity_retention_growth_exceeds_guard";
    const error = Object.assign(Error(code), { safeCode: code });
    errors.set(error, structuredClone(review));
    throw error;
  }
}

export function retentionSummaryFromError(error) {
  const value = errors.get(error);
  return value ? structuredClone(value) : undefined;
}
