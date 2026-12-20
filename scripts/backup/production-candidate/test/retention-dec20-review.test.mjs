import test from "node:test";
import assert from "node:assert/strict";
import { reviewFailedCapacityValidation } from "../capacity-validation-scope.mjs";
import {
  requireRetentionFits,
  reviewRetentionProjection,
} from "../retention-review.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function fixture() {
  const failed = Date.parse("2026-12-20T00:52:47.205Z"), now = failed + 3600000;
  const prior = "capacity-auto-1997475", next = "capacity-auto-" + now;
  const names = [
    "xfinder-backup-production",
    "xfinder-backup-staging-20261120",
  ];
  const partitions = (caps, other) => ({
    version: 1,
    otherStorageReservedBytes: other,
    buckets: names.map((name, i) => ({ name, storageCapBytes: caps[i] })),
  });
  const profile = {
    uploadBytesPerAttempt: 67108864,
    futureRetentionBytes: 2080374784,
    environmentGrowthBytes: Object.fromEntries(
      names.map((n) => [n, 1040187392]),
    ),
    accountPartitions: partitions([2750000000, 5250000000], 1000000000),
  };
  const snapshot = {
    observedAt: "2026-12-20T00:52:29.167Z",
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: 5751665012,
    buckets: names.map((bucketName, i) => ({
      bucketName,
      totalStoredBytes: [1591623388, 4160041624][i],
    })),
  };
  const admission = {
    phase: "failed",
    admit: true,
    code: "capacity_environment_retention_exceeds_guard",
    completedAtUTC: new Date(failed).toISOString(),
    retentionSummary: reviewRetentionProjection(snapshot, profile, failed),
  };
  const review = {
    version: 1,
    priorOperationId: prior,
    nextOperationId: next,
    code: admission.code,
    source: null,
    httpStatus: null,
    renewalFailedAt: failed,
    blockAt: failed,
    evidenceCommit: "a".repeat(40),
  };
  const env = { GITHUB_CAPACITY_AUTH_MODE: "existing-dispatch-token-v1" };
  validationEnv(env, now, next);
  env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
  env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(
    review,
  );
  profile.accountPartitions = partitions([2900000000, 5600000000], 500000000);
  env.CAPACITY_POLICY_JSON = JSON.stringify({ profile });
  const data = new Map([
    ["automatic-renewal/active", prior],
    ["automatic-renewal/operation/" + prior, {
      phase: "failed",
      code: review.code,
      at: failed,
    }],
    ["capacity/blocked", { operationId: prior, code: review.code, at: failed }],
    ["b2-capacity/operation/" + prior + "-b2", {
      phase: "complete",
      completedAtUTC: snapshot.observedAt,
    }],
    ["capacity/operation/" + prior, admission],
    ["success-health", { preserved: true }],
    ["monthly-backup-budget/2026-12", { reservedMicroUSD: 6355389 }],
    ["backup-catalog", { allExistingCopiesPreserved: true }],
  ]);
  return {
    data,
    env,
    profile,
    review,
    prior,
    next,
    now,
    snapshot,
    tx: {
      get: (k) => Promise.resolve(structuredClone(data.get(k))),
      put: (k, v) => Promise.resolve(data.set(k, structuredClone(v))),
    },
  };
}
test("Dec20 exact audit preserves failure, copies, counters, budget and health; no capture", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(f.data.size, before.length + 1);
  assert.equal(
    f.data.get("capacity-validation/review/" + f.prior)
      .failedAdmissionPreserved,
    true,
  );
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const [name, change] of Object.entries({
    changedStored: (f) =>
      f.data.get("capacity/operation/" + f.prior).retentionSummary.buckets[1]
        .totalStoredBytes++,
    changedTotal: (f) =>
      f.data.get("capacity/operation/" + f.prior).retentionSummary
        .totalStoredBytes++,
    changedFailureDate: (f) =>
      f.data.get("capacity/operation/" + f.prior).completedAtUTC =
        "2026-12-20T00:52:47.206Z",
    missingSummary: (f) =>
      delete f.data.get("capacity/operation/" + f.prior).retentionSummary,
    extraAdmission: (f) =>
      f.data.get("capacity/operation/" + f.prior).extra = true,
    priorSlot: (f) => {
      f.review.priorOperationId = "capacity-auto-1997474";
    },
    wrongReviewTime: (f) => f.review.renewalFailedAt++,
    missingB2: (f) => f.data.delete("b2-capacity/operation/" + f.prior + "-b2"),
    activeCapacity: (f) => f.data.set("capacity/active-operation", "other"),
    priorAudit: (f) => f.data.set("capacity-validation/review/" + f.prior, {}),
    reducedGrowth: (f) => f.profile.futureRetentionBytes--,
    changedGrowthDistribution: (f) => {
      f.profile.environmentGrowthBytes["xfinder-backup-production"]--;
      f.profile.environmentGrowthBytes["xfinder-backup-staging-20261120"]++;
    },
    reducedUpload: (f) => f.profile.uploadBytesPerAttempt--,
    changedReserve: (f) =>
      f.profile.accountPartitions.otherStorageReservedBytes--,
    enlargedCeiling: (f) =>
      f.profile.accountPartitions.buckets[1].storageCapBytes++,
    oldPartitions: (f) => {
      f.profile.accountPartitions.otherStorageReservedBytes = 1000000000;
    },
    captureEnabled: (f) => {
      f.env.CAPTURE_ENABLED = "true";
    },
  })
) {
  test("Dec20 review rejects " + name + " without audit writes", async () => {
    const f = fixture();
    change(f);
    f.env.CAPACITY_POLICY_JSON = JSON.stringify({ profile: f.profile });
    f.env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(
      f.review,
    );
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
test("current metadata fits the unchanged 9GB ceiling with both growth reservations intact", () => {
  const f = fixture(), at = Date.parse("2026-12-20T13:43:57.292Z");
  const inventory = {
    ...f.snapshot,
    observedAt: new Date(at).toISOString(),
    totalStoredBytes: 5786170385,
    buckets: f.snapshot.buckets.map((b, i) => ({
      ...b,
      totalStoredBytes: [1591623388, 4194546997][i],
    })),
  };
  const r = reviewRetentionProjection(inventory, f.profile, at);
  requireRetentionFits(r);
  assert.equal(r.accountGuardBytes, 9000000000);
  assert.equal(r.projectedIncludingOtherReserveBytes, 8500762897);
  assert.equal(f.profile.futureRetentionBytes, 2080374784);
  inventory.buckets[1].totalStoredBytes += 900000000;
  inventory.totalStoredBytes += 900000000;
  assert.throws(() =>
    requireRetentionFits(reviewRetentionProjection(inventory, f.profile, at))
  );
});
