import test from "node:test";
import assert from "node:assert/strict";
import {
  capacityOperationEnabled,
  readLegacyCapacityValidation,
  requireCapacityValidation,
  reviewFailedCapacityValidation,
} from "../capacity-validation-scope.mjs";
import { validationEnv } from "./capacity-validation-env.mjs";

function transportReviewFixture() {
  const f = reviewFixture();
  const failedAt = f.now - 20000;
  const completedAtUTC = new Date(failedAt - 5000).toISOString();
  f.data.set("automatic-renewal/operation/" + f.prior, {
    phase: "failed",
    code: "http_response_rejected",
    at: failedAt,
  });
  f.data.delete("capacity/operation/" + f.prior);
  f.data.set("capacity/blocked", {
    operationId: f.prior,
    code: "http_response_rejected",
    at: failedAt + 1,
  });
  f.data.set("b2-capacity/operation/" + f.prior + "-b2", {
    phase: "complete",
    completedAtUTC,
  });
  f.review = {
    version: 1,
    priorOperationId: f.prior,
    nextOperationId: f.next,
    code: "http_response_rejected",
    renewalFailedAt: failedAt,
    blockAt: failedAt + 1,
    b2CompletedAtUTC: completedAtUTC,
    evidenceCommit: "a".repeat(40),
  };
  f.env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON = JSON.stringify(
    f.review,
  );
  return f;
}

function kvReviewFixture() {
  const f = transportReviewFixture(),
    previous = "capacity-auto-" + (Number(f.prior.slice(14)) - 3600000);
  f.data.get("automatic-renewal/operation/" + f.prior).code =
    "capacity_kv_metric_missing";
  const admissionCompletedAtUTC = new Date(f.review.renewalFailedAt - 1)
    .toISOString();
  f.data.set("capacity/operation/" + f.prior, {
    phase: "failed",
    admit: true,
    code: "capacity_kv_metric_missing",
    completedAtUTC: admissionCompletedAtUTC,
  });
  f.data.get("capacity/blocked").code = "capacity_kv_metric_missing";
  f.data.set("capacity-validation/review/" + previous, {
    status: "failed_capacity_validation_reviewed",
    priorOperationId: previous,
    nextOperationId: f.prior,
    code: "http_response_rejected",
    transportFailureReviewed: true,
    admissionWasAbsent: true,
    priorFailureAndBlockPreserved: true,
    reservationsPreserved: true,
  });
  f.review.code = "capacity_kv_metric_missing";
  f.review.previousReviewOperationId = previous;
  f.review.admissionCompletedAtUTC = admissionCompletedAtUTC;
  f.previous = previous;
  delete f.env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON;
  f.env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON = JSON.stringify(f.review);
  return f;
}

test("KV review appends only its own audit and preserves the earlier HTTP audit, failure and funds", async () => {
  const f = kvReviewFixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  const r = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(r.kvFailureReviewed, true);
  assert.equal(r.previousReviewOperationId, f.previous);
  assert.equal(r.admissionWasAbsent, false);
  assert.equal(r.failedAdmissionPreserved, true);
  assert.equal(f.data.get("capacity/operation/" + f.prior).phase, "failed");
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});

for (
  const [name, edit] of Object.entries({
    missingApproval: (f) =>
      delete f.env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON,
    missingPreviousAudit: (f) =>
      f.data.delete("capacity-validation/review/" + f.previous),
    previousWrongTarget: (f) =>
      f.data.get("capacity-validation/review/" + f.previous).nextOperationId =
        f.next,
    previousNotPreserved: (f) =>
      f.data.get("capacity-validation/review/" + f.previous)
        .reservationsPreserved = false,
    sourcePhaseMismatch: (f) =>
      f.data.get("automatic-renewal/operation/" + f.prior).sourceDiagnostic = {
        source: "cloudflare",
      },
    missingFailedAdmission: (f) =>
      f.data.delete("capacity/operation/" + f.prior),
    successfulAdmission: (f) =>
      f.data.get("capacity/operation/" + f.prior).phase = "complete",
    wrongAdmissionCode: (f) =>
      f.data.get("capacity/operation/" + f.prior).code = "other",
    admissionTimestampDrift: (f) =>
      f.review.admissionCompletedAtUTC = new Date(f.now).toISOString(),
    laterSuccess: (f) =>
      f.data.set("capacity/last-admission", {
        operationId: f.next,
        admittedAtUTC: new Date(f.now).toISOString(),
      }),
    oldHTTPApproval: (f) =>
      f.env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON = JSON.stringify(
        f.review,
      ),
    unknownReason: (f) => f.review.code = "other",
    changedTimestamp: (f) => f.review.renewalFailedAt++,
    inventedHTTP: (f) => f.review.httpStatus = 200,
    wrongNext: (f) => f.review.nextOperationId = f.prior,
    previousBindingDrift: (f) => f.review.previousReviewOperationId = f.next,
    admissionNotAttempted: (f) =>
      f.data.get("capacity/operation/" + f.prior).admit = false,
    activeAdmission: (f) => f.data.set("capacity/active-operation", f.prior),
    wrongCount: (f) => f.data.set("capacity-validation/count/" + f.prior, 2),
    b2NotComplete: (f) =>
      f.data.get("b2-capacity/operation/" + f.prior + "-b2").phase = "failed",
  })
) {
  test("KV review rejects " + name + " without altering state", async () => {
    const f = kvReviewFixture();
    edit(f);
    if (name !== "missingApproval") {
      f.env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON = JSON.stringify(
        f.review,
      );
    }
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}

test("scoped legacy read recognizes the KV code without admitting or changing state", async () => {
  const f = kvReviewFixture();
  f.env.CAPACITY_LEGACY_READ_OPERATION_ID = f.prior;
  f.env.CAPACITY_LEGACY_READ_FROM_UTC = new Date(f.now - 1000).toISOString();
  f.env.CAPACITY_LEGACY_READ_UNTIL_UTC = new Date(f.now + 1000).toISOString();
  const before = structuredClone([...f.data]),
    storage = { transaction: (fn) => fn(f.tx) };
  const r = await readLegacyCapacityValidation(storage, f.env, {
    operationId: f.prior,
    includeLegacyValidation: true,
  }, f.now);
  assert.equal(r.renewal.code, "capacity_kv_metric_missing");
  assert.equal(r.admission.present, true);
  assert.equal(r.admission.code, "capacity_kv_metric_missing");
  assert.deepEqual([...f.data], before);
});

test("audited HTTP failure before admission preserves original records, funds and unknown HTTP", async () => {
  const f = transportReviewFixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  const audit = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(audit.transportFailureReviewed, true);
  assert.equal(audit.admissionWasAbsent, true);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(f.data.get("capacity/operation/" + f.prior), undefined);
  assert.equal(audit.reviewedFailure.httpStatus, undefined);
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const mode of [
    "missing_review",
    "invented_http",
    "timestamp",
    "admission",
    "pending_admission",
    "b2_failed",
    "count",
    "wrong_block",
  ]
) {
  test(
    "HTTP prior review rejects " + mode +
      " without admitting or clearing a failure",
    async () => {
      const f = transportReviewFixture();
      if (mode === "missing_review") {
        delete f.env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON;
      }
      if (mode === "invented_http") f.review.httpStatus = 403;
      if (mode === "timestamp") f.review.renewalFailedAt++;
      if (mode === "admission") {
        f.data.set("capacity/operation/" + f.prior, {
          phase: "failed",
        });
      }
      if (mode === "pending_admission") {
        f.data.set(
          "capacity/active-operation",
          "other",
        );
      }
      if (mode === "b2_failed") {
        f.data.get(
          "b2-capacity/operation/" + f.prior + "-b2",
        ).phase = "failed";
      }
      if (mode === "count") {
        f.data.set(
          "capacity-validation/count/" + f.prior,
          2,
        );
      }
      if (mode === "wrong_block") {
        f.data.get("capacity/blocked").operationId = "other";
      }
      if (mode !== "missing_review") {
        f.env
          .CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON = JSON.stringify(
            f.review,
          );
      }
      await assert.rejects(
        reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
      );
      assert.equal(f.data.has("capacity-validation/review/" + f.prior), false);
    },
  );
}

function reviewFixture() {
  const now = Date.parse("2026-12-04T00:30:00Z");
  const prior = "capacity-auto-" + (now - 30 * 60000);
  const next = "capacity-auto-" + now, env = {};
  validationEnv(env, now, next);
  env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID = prior;
  const data = new Map([
    ["automatic-renewal/active", prior],
    ["automatic-renewal/operation/" + prior, {
      phase: "failed",
      code: "capacity_metric_limit_required",
    }],
    ["capacity/operation/" + prior, {
      phase: "failed",
      code: "capacity_metric_limit_required",
      admit: true,
    }],
    ["capacity/blocked", {
      operationId: prior,
      code: "capacity_metric_limit_required",
    }],
    ["capacity-validation/count/" + prior, 1],
    ["monthly-backup-budget/2026-12", { reservedMicroUSD: 5000 }],
  ]);
  return {
    now,
    prior,
    next,
    env,
    data,
    tx: {
      get: (k) => data.get(k),
      put: (k, v) => data.set(k, v),
    },
  };
}

function retentionFailureFixture() {
  const f = reviewFixture(),
    code = "capacity_environment_retention_exceeds_guard";
  f.data.set("automatic-renewal/operation/" + f.prior, {
    phase: "failed",
    code,
    at: f.now - 60000,
  });
  f.data.set("capacity/operation/" + f.prior, {
    phase: "failed",
    code,
    admit: true,
    completedAtUTC: new Date(f.now - 61000).toISOString(),
  });
  f.data.set("capacity/blocked", {
    operationId: f.prior,
    code,
    at: f.now - 59000,
  });
  f.review = {
    version: 1,
    priorOperationId: f.prior,
    nextOperationId: f.next,
    code,
    renewalFailedAt: f.now - 60000,
    admissionCompletedAtUTC: new Date(f.now - 61000).toISOString(),
    blockAt: f.now - 59000,
    evidenceCommit: "a".repeat(40),
  };
  f.env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON = JSON.stringify(f.review);
  return f;
}
test("retention failure requires exact independently bound timestamps and records review without changing the failed state or budget", async () => {
  const f = retentionFailureFixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  const audit = f.data.get("capacity-validation/review/" + f.prior);
  assert.equal(audit.retentionFailureReviewed, true);
  assert.equal(audit.evidenceCommit, f.review.evidenceCommit);
  assert.deepEqual(audit.reviewedFailure, f.review);
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const [name, edit] of [
    [
      "no approval",
      (f) => delete f.env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON,
    ],
    [
      "other prior",
      (f) => f.review.priorOperationId = "capacity-auto-1234567890123",
    ],
    ["other next", (f) => f.review.nextOperationId = f.prior],
    ["other code", (f) => f.review.code = "any_error"],
    ["failure timestamp drift", (f) => f.review.renewalFailedAt++],
    ["block timestamp drift", (f) => f.review.blockAt++],
    [
      "admission timestamp drift",
      (f) => f.review.admissionCompletedAtUTC = new Date(f.now).toISOString(),
    ],
    ["missing evidence", (f) => delete f.review.evidenceCommit],
    ["extra scope", (f) => f.review.clearAllFailures = true],
    [
      "legacy unbound block",
      (f) => delete f.data.get("capacity/blocked").operationId,
    ],
    ["capture active", (f) => f.env.CAPTURE_ENABLED = "true"],
    [
      "expired window",
      (f) =>
        f.env.CAPACITY_VALIDATION_UNTIL_UTC = new Date(f.now).toISOString(),
    ],
  ]
) {
  test(`retention prior review rejects ${name} without mutating state`, async () => {
    const f = retentionFailureFixture();
    edit(f);
    if (name !== "no approval") {
      f.env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON = JSON.stringify(
        f.review,
      );
    }
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
test("explicit prior failure review appends evidence without deleting failures, blocks or funds", async () => {
  const f = reviewFixture(), before = structuredClone([...f.data]);
  await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
  for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
  assert.equal(
    f.data.get("capacity-validation/review/" + f.prior).nextOperationId,
    f.next,
  );
  await assert.rejects(
    reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
  );
});
for (
  const mode of [
    "no_binding",
    "live_admission",
    "running",
    "wrong_reason",
    "no_counter",
    "wrong_active",
    "unexpired",
    "ordinary_renewal",
  ]
) {
  test(`prior failure review rejects ${mode} without changing state`, async () => {
    const f = reviewFixture();
    if (mode === "no_binding") {
      delete f.env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID;
    }
    if (mode === "live_admission") {
      f.data.set("capacity/active-operation", f.prior);
    }
    if (mode === "running") {
      f.data.get("automatic-renewal/operation/" + f.prior).phase = "running";
    }
    if (mode === "wrong_reason") {
      f.data.get("capacity/blocked").code = "different";
    }
    if (mode === "no_counter") {
      f.data.delete("capacity-validation/count/" + f.prior);
    }
    if (mode === "wrong_active") {
      f.data.set("automatic-renewal/active", "other");
    }
    if (mode === "unexpired") f.now -= 15 * 60000;
    if (mode === "ordinary_renewal") {
      f.env.CAPACITY_VALIDATION_ENABLED = "false";
    }
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
const at = Date.parse("2026-12-03T22:00:00Z");
for (
  const code of [
    "capacity_metric_limit_required",
    "capacity_validation_prior_failure_not_reconciled",
  ]
) {
  test(`legacy review requires an exact separately observed block: ${code}`, async () => {
    const f = reviewFixture(), block = { code, at: f.now - 60000 };
    f.data.set("capacity/blocked", block);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    f.env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON = JSON.stringify({
      version: 1,
      priorOperationId: f.prior,
      block,
    });
    const before = structuredClone([...f.data]);
    await reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now);
    for (const [k, v] of before) assert.deepEqual(f.data.get(k), v);
    const review = f.data.get("capacity-validation/review/" + f.prior);
    assert.equal(review.legacyBlockReviewed, true);
    assert.deepEqual(review.priorBlock, block);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
  });
}
for (
  const mode of [
    "timestamp_changed",
    "code_changed",
    "different_prior",
    "extra_review_field",
    "block_has_identity",
    "unknown_code",
    "future",
    "malformed",
    "running",
    "active_admission",
    "wrong_count",
  ]
) {
  test(`legacy block review fails closed without state changes: ${mode}`, async () => {
    const f = reviewFixture(),
      block = { code: "capacity_metric_limit_required", at: f.now - 60000 };
    f.data.set("capacity/blocked", block);
    const review = {
      version: 1,
      priorOperationId: f.prior,
      block: structuredClone(block),
    };
    if (mode === "timestamp_changed") block.at++;
    if (mode === "code_changed") {
      block.code = "capacity_validation_prior_failure_not_reconciled";
    }
    if (mode === "different_prior") review.priorOperationId = f.next;
    if (mode === "extra_review_field") review.bypass = true;
    if (mode === "block_has_identity") {
      block.operationId = f.next;
      review.block.operationId = f.next;
    }
    if (mode === "unknown_code") {
      block.code = review.block.code = "different_reason";
    }
    if (mode === "future") block.at = review.block.at = f.now + 1;
    if (mode === "running") {
      f.data.get("automatic-renewal/operation/" + f.prior).phase = "running";
    }
    if (mode === "active_admission") {
      f.data.set("capacity/active-operation", f.prior);
    }
    if (mode === "wrong_count") {
      f.data.set("capacity-validation/count/" + f.prior, 2);
    }
    f.env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON = mode === "malformed"
      ? "{"
      : JSON.stringify(review);
    const before = structuredClone([...f.data]);
    await assert.rejects(
      reviewFailedCapacityValidation(f.tx, f.env, f.next, f.now),
    );
    assert.deepEqual([...f.data], before);
  });
}
test("capacity-only scope accepts only the reviewed operation and its three source stages", () => {
  const env = {}, id = validationEnv(env, at);
  assert.equal(requireCapacityValidation(env, { operationId: id }, at), id);
  for (
    const suffix of [
      "",
      "-b2",
      "-github",
      "-cloudflare",
      "-cloudflare-resources",
    ]
  ) {
    assert.equal(Boolean(capacityOperationEnabled(env, id + suffix, at)), true);
  }
  for (
    const candidate of [
      "capacity-auto-1",
      id + "-storage",
      id + "-cloudflare-evil",
    ]
  ) {
    assert.equal(Boolean(capacityOperationEnabled(env, candidate, at)), false);
  }
  assert.throws(() =>
    requireCapacityValidation(env, { operationId: id, dispatch: true }, at)
  );
});
for (
  const [label, edit] of [
    [
      "expired",
      (e) => e.CAPACITY_VALIDATION_UNTIL_UTC = new Date(at).toISOString(),
    ],
    [
      "future",
      (e) => e.CAPACITY_VALIDATION_FROM_UTC = new Date(at + 1).toISOString(),
    ],
    [
      "unbounded",
      (e) =>
        e.CAPACITY_VALIDATION_UNTIL_UTC = new Date(at + 20 * 60000 + 1)
          .toISOString(),
    ],
    ["capture", (e) => e.CAPTURE_ENABLED = "true"],
    ["dispatch", (e) => e.AUTOMATIC_DISPATCH_ENABLED = "true"],
    ["automatic", (e) => e.AUTOMATIC_CAPACITY_RENEWAL_ENABLED = "true"],
    ["finance", (e) => e.FINANCIAL_CONTROL_ENABLED = "false"],
    ["disabled", (e) => e.CAPACITY_VALIDATION_ENABLED = "false"],
  ]
) {
  test(`capacity-only scope rejects ${label}`, () => {
    const env = {}, id = validationEnv(env, at);
    edit(env);
    assert.throws(() =>
      requireCapacityValidation(env, { operationId: id }, at)
    );
  });
}
