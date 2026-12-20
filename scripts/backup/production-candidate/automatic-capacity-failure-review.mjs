import { requireSafe as check } from "./http.mjs";
import { financialPolicyForWorker } from "./financial-worker-policy.mjs";
import { validateFinancialCapacityAdmission } from "./financial-capacity-admission.mjs";
import {
  isRetentionIncident,
  requireRedistributedRetention,
  RETENTION_INCIDENT,
  reviewedRetentionAdmission,
  supportedRetentionIncident,
} from "./retention-incident-review.mjs";
import {
  monthlyBackupBudgetAt,
  readMonthlyBackupBudget,
} from "./monthly-budget.mjs";

function supportedIncident(prior, review) {
  if (prior === "capacity-auto-1997173") {
    const failedAt = Date.parse("2026-12-16T21:22:33.731Z");
    return review.source === "github" && review.httpStatus === null &&
      review.code === "github_capacity_workflow_review_required" &&
      review.renewalFailedAt === failedAt && review.blockAt === failedAt;
  }
  if (isRetentionIncident(prior)) {
    return supportedRetentionIncident(prior, review);
  }
  if (prior === "capacity-auto-1996323") {
    const failedAt = Date.parse("2026-12-08T00:52:35.572Z");
    return review.source === null && review.httpStatus === null &&
      review.code === "financial_capacity_remaining_month_exceeds_stop" &&
      review.renewalFailedAt === failedAt && review.blockAt === failedAt;
  }
  const analyticsAt = Date.parse("2026-12-07T00:07:38.509Z");
  if (prior === "capacity-auto-1996224") {
    return review.source === null && review.httpStatus === null &&
      review.code === "capacity_analytics_incomplete" &&
      review.renewalFailedAt === analyticsAt && review.blockAt === analyticsAt;
  }
  if (review.source === "github") {
    return review.code === "http_response_rejected" &&
      review.httpStatus === 403;
  }
  const failedAt = Date.parse("2026-12-06T19:53:01.928Z");
  return prior === "capacity-auto-1996207" &&
    review.source === "cloudflare" &&
    review.code === "r2_resource_metadata_collection_failed" &&
    review.httpStatus === null && review.renewalFailedAt === failedAt &&
    review.blockAt === failedAt;
}

function diagnosticMatches(record, review) {
  const diagnostic = record?.sourceDiagnostic;
  if (
    [
      "capacity-auto-1996224",
      "capacity-auto-1996323",
      RETENTION_INCIDENT,
      "capacity-auto-1997475",
    ]
      .includes(
        review.priorOperationId,
      )
  ) {
    return diagnostic === undefined || diagnostic === null ||
      diagnostic.source === null && diagnostic.httpStatus === null;
  }
  return diagnostic?.source === review.source &&
    diagnostic.httpStatus === review.httpStatus;
}

export function reviewedAnalyticsAdmissionChecks(admission, review) {
  return {
    reviewedIdentity: review?.priorOperationId === "capacity-auto-1996224" &&
      supportedIncident(review.priorOperationId, review),
    exactShape: admission !== null && typeof admission === "object" &&
      !Array.isArray(admission) && Object.keys(admission).sort().join() ===
        "admit,code,completedAtUTC,phase",
    failed: admission?.phase === "failed",
    matchingCode: admission?.code === "capacity_analytics_incomplete",
    admissionAttempt: admission?.admit === true,
    matchingCompletedAt: admission?.completedAtUTC ===
      "2026-12-07T00:07:38.509Z",
  };
}

export function matchesReviewedAnalyticsAdmission(admission, review) {
  return Object.values(reviewedAnalyticsAdmissionChecks(admission, review))
    .every((passed) => passed === true);
}

// Invoked only inside the next paused validation's claim transaction. This is
// an audit of a normal cron-slot failure, not of a timestamp-named validation.
export async function reviewAutomaticCapacityFailure(tx, env, nextId, at) {
  let review;
  try {
    review = JSON.parse(env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON);
  } catch {
    review = null;
  }
  const prior = env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID;
  const slot = /^capacity-auto-([0-9]{1,10})$/.exec(prior ?? "");
  const renewal = await tx.get("automatic-renewal/operation/" + prior);
  const block = await tx.get("capacity/blocked");
  const b2 = await tx.get("b2-capacity/operation/" + prior + "-b2");
  const admission = await tx.get("capacity/operation/" + prior);
  const completed = Date.parse(b2?.completedAtUTC);
  const key = "capacity-validation/review/" + prior;
  check(
    review?.version === 1 &&
      Object.keys(review).sort().join() === [
          "version",
          "priorOperationId",
          "nextOperationId",
          "code",
          "source",
          "httpStatus",
          "renewalFailedAt",
          "blockAt",
          "evidenceCommit",
        ].sort().join() &&
      slot && prior !== nextId && review.priorOperationId === prior &&
      review.nextOperationId === nextId &&
      /^[a-f0-9]{40}$/.test(review.evidenceCommit ?? "") &&
      env.GITHUB_CAPACITY_AUTH_MODE === "existing-dispatch-token-v1" &&
      supportedIncident(prior, review) &&
      renewal?.phase === "failed" && renewal.code === review.code &&
      renewal.capacityOnlyValidation !== true &&
      Number.isSafeInteger(renewal.at) &&
      Math.floor(renewal.at / 900000) === Number(slot[1]) &&
      at - renewal.at >= 20 * 60000 &&
      review.renewalFailedAt === renewal.at &&
      diagnosticMatches(renewal, review) &&
      block?.operationId === prior && block.code === review.code &&
      diagnosticMatches(block, review) &&
      Number.isSafeInteger(block.at) && block.at >= renewal.at &&
      block.at <= at && review.blockAt === block.at &&
      b2?.phase === "complete" && Number.isFinite(completed) &&
      completed >= Number(slot[1]) * 900000 && completed <= renewal.at &&
      (prior !== "capacity-auto-1996224" ||
        b2.completedAtUTC === "2026-12-07T00:07:33.285Z") &&
      await tx.get("automatic-renewal/active") === prior &&
      !await tx.get("capacity/active-operation") &&
      (prior === "capacity-auto-1996224"
        ? matchesReviewedAnalyticsAdmission(admission, review)
        : isRetentionIncident(prior)
        ? reviewedRetentionAdmission(admission, review)
        : !admission) &&
      await tx.get("capacity-validation/count/" + prior) === undefined &&
      !await tx.get(key) &&
      !env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON,
    "automatic_capacity_failure_review_required",
  );
  if (isRetentionIncident(prior)) {
    requireRedistributedRetention(env, admission, review);
  }
  if (prior === "capacity-auto-1996323") {
    // The exact financial incident may only be reviewed under the newly funded
    // December policy, with current ledger/protection, before writing any audit.
    check(
      monthlyBackupBudgetAt(at).authorizedMicroUSD === 8000000 &&
        env.REQUIRE_MONTHLY_ADMISSION === "true" &&
        env.CAPACITY_ADMISSION_MODE === "financial-inventory-v1",
      "financial_failure_review_funded_policy_required",
    );
    const policy = financialPolicyForWorker(env, { now: () => at });
    check(
      policy?.options?.mode === "spend-cap-protected",
      "financial_failure_review_protection_required",
    );
    let capacityPolicy;
    try {
      capacityPolicy = JSON.parse(env.CAPACITY_POLICY_JSON);
    } catch {
      capacityPolicy = null;
    }
    validateFinancialCapacityAdmission(policy, {
      profile: capacityPolicy?.profile,
      planned: capacityPolicy?.planned,
      ledger: await readMonthlyBackupBudget(tx, at),
    }, at);
  }
  // Never delete the refusal, counters, funds, capture intent or health. The
  // caller atomically replaces the active pointer while claiming its one new
  // operation; only a successful admission may clear capacity/blocked later.
  await tx.put(key, {
    status: "failed_automatic_capacity_reviewed",
    priorOperationId: prior,
    nextOperationId: nextId,
    code: review.code,
    reviewedAtUTC: new Date(at).toISOString(),
    automaticCronFailureReviewed: true,
    priorFailureAndBlockPreserved: true,
    reservationsPreserved: true,
    ...(prior === "capacity-auto-1996323"
      ? {
        fundedDecemberPolicyRechecked: true,
        financialAdmissionRechecked: true,
      }
      : {}),
    admissionWasAbsent: !admission,
    ...((prior === "capacity-auto-1996224" || isRetentionIncident(prior))
      ? {
        failedAdmissionPreserved: true,
        reviewedAdmission: structuredClone(admission),
      }
      : {}),
    reviewedFailure: structuredClone(review),
  });
}
