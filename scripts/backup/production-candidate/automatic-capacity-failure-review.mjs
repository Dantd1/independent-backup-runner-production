import { requireSafe as check } from "./http.mjs";

function supportedIncident(prior, review) {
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
  if (review.priorOperationId === "capacity-auto-1996224") {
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
        : !admission) &&
      await tx.get("capacity-validation/count/" + prior) === undefined &&
      !await tx.get(key) &&
      !env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON,
    "automatic_capacity_failure_review_required",
  );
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
    admissionWasAbsent: !admission,
    ...(prior === "capacity-auto-1996224"
      ? {
        failedAdmissionPreserved: true,
        reviewedAdmission: structuredClone(admission),
      }
      : {}),
    reviewedFailure: structuredClone(review),
  });
}
