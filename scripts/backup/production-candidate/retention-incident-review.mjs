import { requireSafe as check } from "./http.mjs";
import {
  DEC20_RETENTION_INCIDENT,
  requireDec20Redistribution,
  reviewedDec20Admission,
  supportedDec20Retention,
} from "./retention-incident-dec20.mjs";
import {
  requireRetentionFits,
  reviewRetentionProjection,
} from "./retention-review.mjs";

export const RETENTION_INCIDENT = "capacity-auto-1997150";
export const isRetentionIncident = (prior) =>
  prior === RETENTION_INCIDENT || prior === DEC20_RETENTION_INCIDENT;
const failedAt = Date.parse("2026-12-16T15:37:41.735Z");
const names = ["xfinder-backup-production", "xfinder-backup-staging-20261120"];
const policy = (caps) => ({
  version: 1,
  otherStorageReservedBytes: 1000000000,
  buckets: names.map((name, i) => ({ name, storageCapBytes: caps[i] })),
});
const canonical = (v) =>
  JSON.stringify(v, function (_k, x) {
    return x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
        Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
      )
      : x;
  });
export function supportedRetentionIncident(prior, review) {
  if (prior === DEC20_RETENTION_INCIDENT) {
    return supportedDec20Retention(prior, review);
  }
  return prior === RETENTION_INCIDENT && review.source === null &&
    review.httpStatus === null &&
    review.code === "capacity_environment_retention_exceeds_guard" &&
    review.renewalFailedAt === failedAt && review.blockAt === failedAt;
}
export function reviewedRetentionAdmission(admission, review) {
  if (review.priorOperationId === DEC20_RETENTION_INCIDENT) {
    return reviewedDec20Admission(admission, review);
  }
  if (
    !supportedRetentionIncident(review.priorOperationId, review) ||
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
  const original = {
    observedAt: "2026-12-16T15:37:29.255Z",
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: 5402854319,
    buckets: names.map((bucketName, i) => ({
      bucketName,
      totalStoredBytes: [1481670456, 3921183863][i],
    })),
  };
  const profile = {
    uploadBytesPerAttempt: 67108864,
    futureRetentionBytes: 2080374784,
    environmentGrowthBytes: Object.fromEntries(
      names.map((n) => [n, 1040187392]),
    ),
    accountPartitions: policy([3000000000, 5000000000]),
  };
  return canonical(admission.retentionSummary) ===
    canonical(reviewRetentionProjection(original, profile, failedAt));
}
export function requireRedistributedRetention(env, admission, review) {
  if (review.priorOperationId === DEC20_RETENTION_INCIDENT) {
    return requireDec20Redistribution(env, admission, review);
  }
  check(
    reviewedRetentionAdmission(admission, review),
    "retention_incident_admission_mismatch",
  );
  let profile;
  try {
    profile = JSON.parse(env.CAPACITY_POLICY_JSON).profile;
  } catch { /* fail closed */ }
  check(
    profile && profile.uploadBytesPerAttempt === 67108864 &&
      profile.futureRetentionBytes === 2080374784 &&
      canonical(profile.environmentGrowthBytes) ===
        canonical(Object.fromEntries(names.map((n) => [n, 1040187392]))) &&
      canonical(profile.accountPartitions) ===
        canonical(policy([2750000000, 5250000000])),
    "retention_incident_redistribution_required",
  );
  // Historical evidence validates the reviewed correction; fresh collection still
  // gates admission and the next automatic capture after this audit.
  requireRetentionFits(
    reviewRetentionProjection(admission.retentionSummary, profile, failedAt),
  );
}
