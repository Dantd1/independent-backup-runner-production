import { requireSafe as check } from "./http.mjs";
import {
  downloadCostUpperMicroUSD,
  uploadStorageReserveMicroUSD,
} from "./monthly-budget.mjs";
export function capacityVersionWindow(changedGenericFiles) {
  check(
    Number.isSafeInteger(changedGenericFiles) && changedGenericFiles > 0 &&
      changedGenericFiles <= 29,
    "capacity_version_publication_review_required",
  );
  const operatorReceivedBytes = 34 * 1048576, operatorSentBytes = 10 * 1048576;
  const byteReserve = downloadCostUpperMicroUSD(operatorReceivedBytes) +
    uploadStorageReserveMicroUSD(operatorSentBytes);
  return {
    version: 1,
    mode: "explicit-exporter-versions-v1",
    changedGenericFiles,
    maxAggregateReservedMicroUSD: 10000,
    operatorReserveMicroUSD: 5000,
    sourceReserveUpperMicroUSD: 3078,
    plannedReservedMicroUSD: 8078,
    unallocatedMicroUSD: 1922,
    operator: {
      maxRequestsIncludingAuth: 128,
      authProvisioned: 4,
      versionApiRequestsPerExporter: 32,
      exporters: 2,
      coordinatorAuthorityAndCleanupUpper: 58,
      modeledRequestsIncludingAuth: 126,
      maxReceivedBytes: operatorReceivedBytes,
      maxSentBytes: operatorSentBytes,
      byteReserveMicroUSD: byteReserve,
      otherCostUpperMicroUSD: 5000 - byteReserve,
      githubRequests: changedGenericFiles + 15,
    },
    shared: {
      cloudflareRuntimeRequests: 160,
      internalSourceRequests: 24,
      independentCloudflareRequests: 4,
      plannedCloudflareRuntimeUpper: 156,
      githubRequests: Math.max(50, changedGenericFiles + 22),
      githubSourceRequests: 4,
      independentGithubRequests: 3,
      plannedGithubUpper: changedGenericFiles + 22,
      maxReceivedBytes: 104 * 1048576,
      maxSentBytes: operatorSentBytes,
      maxB2Requests: 50,
      maxB2MetadataBytes: 64 * 1048576,
    },
    time: {
      leaseMs: 25 * 60000,
      metadataScopeMs: 20 * 60000,
      minimumLeaseBeforeOpenMs: 18 * 60000,
      metadataPropagationMs: 6 * 60000,
      collectionMaxMs: 8 * 60000,
      collectionMinimumMs: 60000,
      financialClockWaitMs: 60000,
      cleanupReserveMs: 8 * 60000,
    },
    captureEnabled: false,
    scheduleEnabled: false,
  };
}
export function capacityVersionCollectionTimeout(
  profile,
  leaseUntil,
  scopeUntil,
  at,
) {
  const ms = Math.min(
    profile.time.collectionMaxMs,
    leaseUntil - at - profile.time.cleanupReserveMs -
      profile.time.financialClockWaitMs,
    scopeUntil - at - 60000 - profile.time.financialClockWaitMs,
  );
  check(
    Number.isFinite(ms) && ms >= profile.time.collectionMinimumMs,
    "capacity_version_insufficient_collection_time",
  );
  return ms;
}

export function validateCapacityVersionWindow(profile) {
  const expected = capacityVersionWindow(profile?.changedGenericFiles);
  const stable = (v) =>
    Array.isArray(v)
      ? v.map(stable)
      : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))
      : v;
  check(
    JSON.stringify(stable(expected)) === JSON.stringify(stable(profile)),
    "capacity_version_window_drift",
  );
  return expected;
}
