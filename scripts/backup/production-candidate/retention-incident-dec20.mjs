import { requireSafe as check } from "./http.mjs";
import {
  requireRetentionFits,
  reviewRetentionProjection,
} from "./retention-review.mjs";

export const DEC20_RETENTION_INCIDENT = "capacity-auto-1997475";
const failedAt = Date.parse("2026-12-20T00:52:47.205Z");
const names = ["xfinder-backup-production", "xfinder-backup-staging-20261120"];
const canonical = (v) =>
  JSON.stringify(
    v,
    (_k, x) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
        : x,
  );
const partitions = (caps, other) => ({
  version: 1,
  otherStorageReservedBytes: other,
  buckets: names.map((name, i) => ({ name, storageCapBytes: caps[i] })),
});
const growth = Object.fromEntries(names.map((n) => [n, 1040187392]));

export function supportedDec20Retention(prior, review) {
  return prior === DEC20_RETENTION_INCIDENT && review.source === null &&
    review.httpStatus === null &&
    review.code === "capacity_environment_retention_exceeds_guard" &&
    review.renewalFailedAt === failedAt && review.blockAt === failedAt;
}
export function reviewedDec20Admission(admission, review) {
  if (
    !supportedDec20Retention(review.priorOperationId, review) ||
    canonical(Object.keys(admission ?? {}).sort()) !==
      canonical([
        "admit",
        "code",
        "completedAtUTC",
        "phase",
        "retentionSummary",
      ]) ||
    admission.phase !== "failed" || admission.admit !== true ||
    admission.code !== review.code ||
    admission.completedAtUTC !== new Date(failedAt).toISOString()
  ) return false;
  const inventory = {
    observedAt: "2026-12-20T00:52:29.167Z",
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: 5751665012,
    buckets: names.map((bucketName, i) => ({
      bucketName,
      totalStoredBytes: [1591623388, 4160041624][i],
    })),
  };
  return canonical(admission.retentionSummary) ===
    canonical(reviewRetentionProjection(inventory, {
      uploadBytesPerAttempt: 67108864,
      futureRetentionBytes: 2080374784,
      environmentGrowthBytes: growth,
      accountPartitions: partitions([2750000000, 5250000000], 1000000000),
    }, failedAt));
}
export function requireDec20Redistribution(env, admission, review) {
  check(
    reviewedDec20Admission(admission, review),
    "retention_incident_admission_mismatch",
  );
  let profile;
  try {
    profile = JSON.parse(env.CAPACITY_POLICY_JSON).profile;
  } catch { /* fail closed */ }
  // Reassign only the unused other-storage envelope after the two-bucket native
  // inventory. Keep the 9GB account ceiling and both growth/upload reservations.
  check(
    profile && profile.uploadBytesPerAttempt === 67108864 &&
      profile.futureRetentionBytes === 2080374784 &&
      canonical(profile.environmentGrowthBytes) === canonical(growth) &&
      canonical(profile.accountPartitions) ===
        canonical(partitions([2900000000, 5600000000], 500000000)),
    "retention_incident_redistribution_required",
  );
  requireRetentionFits(
    reviewRetentionProjection(admission.retentionSummary, profile, failedAt),
  );
}
