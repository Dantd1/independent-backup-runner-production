// deno-lint-ignore-file require-await
import test from "node:test";
import assert from "node:assert/strict";
import { reviewFailedCapacityValidation } from "../capacity-validation-scope.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function fixture() {
  const now = Date.parse("2026-12-06T11:00:00Z");
  const failed = Date.parse("2026-12-06T03:52:10.678Z");
  const prior = "capacity-auto-1996143", next = "capacity-auto-" + now;
  const review = {
    version: 1,
    priorOperationId: prior,
    nextOperationId: next,
    code: "http_response_rejected",
    source: "github",
    httpStatus: 403,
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
  const diagnostic = { source: "github", httpStatus: 403 };
  const data = new Map([
    ["automatic-renewal/active", prior],
    ["automatic-renewal/operation/" + prior, {
      phase: "failed",
      code: review.code,
      at: failed,
      sourceDiagnostic: diagnostic,
    }],
    ["capacity/blocked", {
      operationId: prior,
      code: review.code,
      at: failed,
      sourceDiagnostic: diagnostic,
    }],
    ["b2-capacity/operation/" + prior + "-b2", {
      phase: "complete",
      completedAtUTC: "2026-12-06T03:51:00.000Z",
    }],
    ["monthly-backup-budget/2026-12", { reservedMicroUSD: 738517 }],
    ["automatic-renewal/count/2026-12", 5],
    ["success-health", { preserved: true }],
    ["automatic-renewal/last-refusal", { preserved: true }],
  ]);
  const tx = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => data.set(k, structuredClone(v)),
  };
  return { now, failed, prior, next, review, env, data, tx };
}

test("normal cron-slot review writes only an audit, retaining failure, block and all funds", async () => {
  const f = fixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(f.data.size, before.length + 1);
  const audit = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(audit.status, "failed_automatic_capacity_reviewed");
  assert.deepEqual(audit.reviewedFailure, f.review);
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});

for (
  const [name, edit] of Object.entries({
    expired: (f) =>
      f.env.CAPACITY_VALIDATION_UNTIL_UTC = new Date(f.now).toISOString(),
    captureOpen: (f) => f.env.CAPTURE_ENABLED = "true",
    wrongNext: (f) => f.next += "1",
    anonymousReader: (f) => delete f.env.GITHUB_CAPACITY_AUTH_MODE,
    wrongPrior: (f) => f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID += "1",
    changedActive: (f) =>
      f.data.set("automatic-renewal/active", "capacity-auto-1"),
    successfulRenewal: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior).phase = "complete",
    changedTime: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior).at++,
    wrongSlot: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior).at -= 900000,
    validationNotCron: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior)
        .capacityOnlyValidation = true,
    wrongSource: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior).sourceDiagnostic
        .source = "cloudflare",
    wrongHttp: (f) =>
      f.data.get("capacity/blocked").sourceDiagnostic.httpStatus = 401,
    differentBlock: (f) => f.data.get("capacity/blocked").operationId += "1",
    missingB2: (f) => f.data.delete("b2-capacity/operation/" + f.prior + "-b2"),
    b2AfterFailure: (f) =>
      f.data.get("b2-capacity/operation/" + f.prior + "-b2").completedAtUTC =
        new Date(f.now).toISOString(),
    pendingAdmission: (f) => f.data.set("capacity/active-operation", "other"),
    priorAdmission: (f) =>
      f.data.set("capacity/operation/" + f.prior, { phase: "failed" }),
    legacyCount: (f) => f.data.set("capacity-validation/count/" + f.prior, 1),
    conflictingReview: (f) =>
      f.env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON = "{}",
    extraReviewField: (f) => {
      f.review.deleteBlock = true;
      f.env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON = JSON.stringify(
        f.review,
      );
    },
  })
) {
  test("automatic review rejects " + name + " without any write", async () => {
    const f = fixture();
    edit(f);
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
