import test from "node:test";
import assert from "node:assert/strict";
import { reviewFailedCapacityValidation } from "../capacity-validation-scope.mjs";
import { reviewRetentionProjection } from "../retention-review.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function fixture() {
  const failed = Date.parse("2026-12-16T15:37:41.735Z"), now = failed + 3600000;
  const prior = "capacity-auto-1997150", next = "capacity-auto-" + now;
  const names = [
    "xfinder-backup-production",
    "xfinder-backup-staging-20261120",
  ];
  const partitions = (caps) => ({
    version: 1,
    otherStorageReservedBytes: 1000000000,
    buckets: names.map((name, i) => ({ name, storageCapBytes: caps[i] })),
  });
  const profile = {
    uploadBytesPerAttempt: 67108864,
    futureRetentionBytes: 2080374784,
    environmentGrowthBytes: Object.fromEntries(
      names.map((n) => [n, 1040187392]),
    ),
    accountPartitions: partitions([3000000000, 5000000000]),
  };
  const snapshot = {
    observedAt: "2026-12-16T15:37:29.255Z",
    inventoryComplete: true,
    fileBodiesRead: false,
    totalStoredBytes: 5402854319,
    buckets: names.map((bucketName, i) => ({
      bucketName,
      totalStoredBytes: [1481670456, 3921183863][i],
    })),
  };
  const summary = reviewRetentionProjection(snapshot, profile, failed);
  const review = {
    version: 1,
    priorOperationId: prior,
    nextOperationId: next,
    code: "capacity_environment_retention_exceeds_guard",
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
  profile.accountPartitions = partitions([2750000000, 5250000000]);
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
      completedAtUTC: "2026-12-16T15:37:29.255Z",
    }],
    ["capacity/operation/" + prior, {
      phase: "failed",
      admit: true,
      code: review.code,
      completedAtUTC: new Date(failed).toISOString(),
      retentionSummary: summary,
    }],
    ["success-health", { preserved: true }],
    ["monthly-backup-budget/2026-12", { reservedMicroUSD: 5949913 }],
  ]);
  return {
    data,
    env,
    now,
    next,
    prior,
    profile,
    tx: {
      get: async (k) => structuredClone(data.get(k)),
      put: async (k, v) => data.set(k, structuredClone(v)),
    },
  };
}
test("review audits the exact retention refusal without clearing copies, funds, failure or block", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(f.data.size, before.length + 1);
  const audit = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(audit.failedAdmissionPreserved, true);
  assert.equal(audit.automaticCronFailureReviewed, true);
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const [name, change] of Object.entries({
    missingSummary: (f) =>
      delete f.data.get("capacity/operation/" + f.prior).retentionSummary,
    changedStored: (f) =>
      f.data.get("capacity/operation/" + f.prior).retentionSummary.buckets[1]
        .totalStoredBytes++,
    changedExcess: (f) =>
      f.data.get("capacity/operation/" + f.prior).retentionSummary.buckets[1]
        .headroomBytes++,
    changedDate: (f) =>
      f.data.get("capacity/operation/" + f.prior).completedAtUTC =
        "2026-12-16T15:37:41.736Z",
    extraAdmission: (f) =>
      f.data.get("capacity/operation/" + f.prior).extra = true,
    wrongCode: (f) => f.data.get("capacity/blocked").code = "other",
    missingB2: (f) => f.data.delete("b2-capacity/operation/" + f.prior + "-b2"),
    pendingOperation: (f) => f.data.set("capacity/active-operation", "other"),
    priorReview: (f) => f.data.set("capacity-validation/review/" + f.prior, {}),
    oldPolicy: (f) => {
      f.profile.accountPartitions.buckets[0].storageCapBytes = 3000000000;
      f.profile.accountPartitions.buckets[1].storageCapBytes = 5000000000;
    },
    reducedGrowth: (f) => f.profile.futureRetentionBytes--,
    reducedUpload: (f) => f.profile.uploadBytesPerAttempt--,
    changedReserve: (f) =>
      f.profile.accountPartitions.otherStorageReservedBytes--,
    enlargedGlobal: (f) =>
      f.profile.accountPartitions.buckets[1].storageCapBytes++,
  })
) {
  test(
    "retention review rejects " + name + " before any audit write",
    async () => {
      const f = fixture();
      change(f);
      f.env.CAPACITY_POLICY_JSON = JSON.stringify({ profile: f.profile });
      const before = structuredClone([...f.data]);
      await assert.rejects(
        reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
      );
      assert.deepEqual([...f.data], before);
    },
  );
}
