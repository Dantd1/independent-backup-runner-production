import { requireSafe as check } from "./http.mjs";
import { reviewAutomaticCapacityFailure } from "./automatic-capacity-failure-review.mjs";

// A short-lived deployment scope, never a request-selected capture bypass.
export function capacityValidationActive(env, at = Date.now()) {
  const from = Date.parse(env.CAPACITY_VALIDATION_FROM_UTC);
  const until = Date.parse(env.CAPACITY_VALIDATION_UNTIL_UTC);
  return env.CAPACITY_VALIDATION_ENABLED === "true" &&
    env.CAPTURE_ENABLED === "false" &&
    env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
    env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "false" &&
    env.CAPACITY_ADMISSION_MODE === "financial-inventory-v1" &&
    env.FINANCIAL_CONTROL_ENABLED === "true" &&
    /^capacity-auto-[0-9]{1,16}$/.test(env.CAPACITY_VALIDATION_ID ?? "") &&
    Number.isFinite(from) && from <= at && until > at &&
    until - from > 0 && until - from <= 20 * 60000;
}

export function capacityExecutionEnabled(env, at = Date.now()) {
  return env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "true" &&
      env.CAPTURE_ENABLED === "true" &&
      env.AUTOMATIC_DISPATCH_ENABLED === "true" ||
    capacityValidationActive(env, at);
}

export function capacityOperationEnabled(env, id, at = Date.now()) {
  if (!capacityExecutionEnabled(env, at)) return false;
  if (!capacityValidationActive(env, at)) return true;
  const root =
    /^capacity-auto-([0-9]{1,16})(?:-b2|-github|-cloudflare(?:-resources)?)?$/
      .exec(id ?? "");
  return root && "capacity-auto-" + root[1] === env.CAPACITY_VALIDATION_ID;
}

export function requireCapacityValidation(env, input, at = Date.now()) {
  check(
    input && Object.keys(input).length === 1 &&
      input.operationId === env.CAPACITY_VALIDATION_ID &&
      capacityValidationActive(env, at),
    "capacity_validation_scope_closed",
  );
  return input.operationId;
}

export async function readLegacyCapacityValidation(
  storage,
  env,
  input,
  at = Date.now(),
) {
  const prior = input?.operationId;
  const from = Date.parse(env.CAPACITY_LEGACY_READ_FROM_UTC);
  const until = Date.parse(env.CAPACITY_LEGACY_READ_UNTIL_UTC);
  check(
    input?.includeLegacyValidation === true &&
      Object.keys(input).sort().join() ===
        "includeLegacyValidation,operationId" &&
      /^capacity-auto-[0-9]{13}$/.test(prior ?? "") &&
      prior === env.CAPACITY_LEGACY_READ_OPERATION_ID &&
      env.CAPTURE_ENABLED === "false" &&
      env.AUTOMATIC_DISPATCH_ENABLED === "false" &&
      env.AUTOMATIC_CAPACITY_RENEWAL_ENABLED === "false" &&
      Number.isFinite(from) && from <= at && until > at &&
      until - from <= 20 * 60000 && at - Number(prior.slice(14)) >= 20 * 60000,
    "capacity_legacy_read_scope_closed",
  );
  const knownCodes = new Set([
    "capacity_metric_limit_required",
    "capacity_validation_prior_failure_not_reconciled",
    "capacity_validation_prior_review_required",
    "capacity_environment_retention_exceeds_guard",
    "http_response_rejected",
    "capacity_kv_metric_missing",
  ]);
  const phase = (v) =>
    ["failed", "running", "complete"].includes(v) ? v : "unrecognized";
  const code = (v) => knownCodes.has(v) ? v : "unrecognized";
  return await storage.transaction(async (tx) => {
    const active = await tx.get("automatic-renewal/active");
    const renewal = await tx.get("automatic-renewal/operation/" + prior);
    const admission = await tx.get("capacity/operation/" + prior);
    const block = await tx.get("capacity/blocked");
    const count = await tx.get("capacity-validation/count/" + prior);
    const pending = await tx.get("capacity/active-operation");
    const review = await tx.get("capacity-validation/review/" + prior);
    const legacyShape = block &&
      Object.keys(block).sort().join() === "at,code" &&
      Number.isSafeInteger(block.at) && block.at <= at &&
      block.at >= Number(prior.slice(14)) && knownCodes.has(block.code);
    return {
      version: 1,
      priorOperationId: prior,
      observedAtUTC: new Date(at).toISOString(),
      activeMatchesPrior: active === prior,
      renewal: {
        present: Boolean(renewal),
        phase: phase(renewal?.phase),
        code: code(renewal?.code),
        ...(Number.isSafeInteger(renewal?.at) ? { failedAt: renewal.at } : {}),
      },
      admission: {
        present: Boolean(admission),
        phase: phase(admission?.phase),
        code: code(admission?.code),
        admit: admission?.admit === true,
        ...(typeof admission?.completedAtUTC === "string" &&
            Number.isFinite(Date.parse(admission.completedAtUTC))
          ? { completedAtUTC: admission.completedAtUTC }
          : {}),
      },
      block: {
        present: Boolean(block),
        hasOperationId: block?.operationId !== undefined,
        operationMatchesPrior: block?.operationId === prior,
        code: code(block?.code),
        exactLegacyShape: Boolean(legacyShape),
        ...(Number.isSafeInteger(block?.at) ? { at: block.at } : {}),
      },
      ...(legacyShape
        ? { observedLegacyBlock: { code: block.code, at: block.at } }
        : {}),
      validationCount: Number.isSafeInteger(count) && count >= 0 ? count : null,
      activeAdmissionPresent: Boolean(pending),
      priorReviewPresent: Boolean(review),
      stateChanged: false,
      reviewApproved: false,
    };
  });
}

function reviewedLegacyBlock(env, priorId, block, at) {
  if (!env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON) return false;
  let review;
  try {
    review = JSON.parse(env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON);
  } catch {
    return false;
  }
  // Deployment configuration pins a separately observed legacy record; never
  // accept a caller-selected bypass, an invented timestamp or another failure.
  return review?.version === 1 && review.priorOperationId === priorId &&
    Object.keys(review).sort().join() === "block,priorOperationId,version" &&
    block && Object.keys(block).sort().join() === "at,code" &&
    review.block && Object.keys(review.block).sort().join() === "at,code" &&
    Number.isSafeInteger(block.at) && block.at <= at &&
    block.at >= Number(priorId.slice("capacity-auto-".length)) &&
    [
      "capacity_metric_limit_required",
      "capacity_validation_prior_failure_not_reconciled",
    ].includes(block.code) &&
    review.block.at === block.at && review.block.code === block.code;
}

// Called inside the next validation's claim transaction, before provider IO.
// Preserve the failed operation, its block and all reservations; record review
// before the caller replaces only the active pointer with the new operation.
export async function reviewFailedCapacityValidation(tx, env, nextId, at) {
  const priorId = env.CAPACITY_VALIDATION_RECONCILE_FAILED_ID;
  if (env.CAPACITY_VALIDATION_AUTOMATIC_FAILURE_REVIEW_JSON) {
    check(
      capacityValidationActive(env, at) &&
        nextId === env.CAPACITY_VALIDATION_ID,
      "capacity_validation_prior_review_required",
    );
    await reviewAutomaticCapacityFailure(tx, env, nextId, at);
    return;
  }
  const match = /^capacity-auto-([0-9]{13})$/.exec(priorId ?? "");
  check(
    capacityValidationActive(env, at) &&
      nextId === env.CAPACITY_VALIDATION_ID &&
      priorId !== nextId && match &&
      at - Number(match[1]) >= 20 * 60000 &&
      await tx.get("automatic-renewal/active") === priorId,
    "capacity_validation_prior_review_required",
  );
  const renewal = await tx.get("automatic-renewal/operation/" + priorId);
  const admission = await tx.get("capacity/operation/" + priorId);
  const block = await tx.get("capacity/blocked");
  const reviewKey = "capacity-validation/review/" + priorId;
  const kvFailure = renewal?.code === "capacity_kv_metric_missing";
  if (renewal?.code === "http_response_rejected" || kvFailure) {
    let reviewed;
    try {
      reviewed = JSON.parse(
        (kvFailure
          ? env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON
          : env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON) ?? "null",
      );
    } catch {
      reviewed = null;
    }
    const b2 = await tx.get("b2-capacity/operation/" + priorId + "-b2");
    const completed = Date.parse(b2?.completedAtUTC);
    const failedAdmissionAt = Date.parse(admission?.completedAtUTC);
    const lastAdmission = kvFailure
      ? await tx.get("capacity/last-admission")
      : undefined;
    const previousId = reviewed?.previousReviewOperationId;
    const previousReview =
      kvFailure && /^capacity-auto-[0-9]{13}$/.test(previousId ?? "")
        ? await tx.get("capacity-validation/review/" + previousId)
        : undefined;
    check(
      reviewed?.version === 1 &&
        Object.keys(reviewed).sort().join() ===
          [
            "version",
            "priorOperationId",
            "nextOperationId",
            "code",
            "renewalFailedAt",
            "blockAt",
            "b2CompletedAtUTC",
            "evidenceCommit",
            ...(kvFailure
              ? ["previousReviewOperationId", "admissionCompletedAtUTC"]
              : []),
          ].sort().join() &&
        reviewed.priorOperationId === priorId &&
        reviewed.nextOperationId === nextId &&
        reviewed.code === renewal.code &&
        /^[a-f0-9]{40}$/.test(reviewed.evidenceCommit ?? "") &&
        renewal.phase === "failed" && Number.isSafeInteger(renewal.at) &&
        renewal.at >= Number(match[1]) && renewal.at <= at &&
        reviewed.renewalFailedAt === renewal.at &&
        (kvFailure
          ? admission?.phase === "failed" && admission.admit === true &&
            admission.code === renewal.code &&
            Number.isFinite(failedAdmissionAt) &&
            failedAdmissionAt >= completed && failedAdmissionAt <= renewal.at &&
            reviewed.admissionCompletedAtUTC === admission.completedAtUTC &&
            (!lastAdmission ||
              Number.isFinite(Date.parse(lastAdmission.admittedAtUTC)) &&
                Date.parse(lastAdmission.admittedAtUTC) < Number(match[1]))
          : admission === undefined) &&
        !await tx.get("capacity/active-operation") &&
        block?.operationId === priorId && block.code === renewal.code &&
        Number.isSafeInteger(block.at) && block.at >= renewal.at &&
        block.at <= at &&
        reviewed.blockAt === block.at && b2?.phase === "complete" &&
        Number.isFinite(completed) && completed >= Number(match[1]) &&
        completed <= renewal.at &&
        reviewed.b2CompletedAtUTC === b2.completedAtUTC &&
        await tx.get("capacity-validation/count/" + priorId) === 1 &&
        !await tx.get(reviewKey) &&
        (kvFailure
          ? !env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON &&
            typeof previousId === "string" &&
            /^capacity-auto-[0-9]{13}$/.test(previousId) &&
            Number(previousId.slice(14)) < Number(match[1]) &&
            previousReview?.status === "failed_capacity_validation_reviewed" &&
            previousReview.priorOperationId === previousId &&
            previousReview.nextOperationId === priorId &&
            previousReview.code === "http_response_rejected" &&
            previousReview.transportFailureReviewed === true &&
            previousReview.admissionWasAbsent === true &&
            previousReview.priorFailureAndBlockPreserved === true &&
            previousReview.reservationsPreserved === true &&
            renewal.sourceDiagnostic === undefined
          : !env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON) &&
        !env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON &&
        !env.CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON,
      kvFailure
        ? "capacity_kv_prior_review_required"
        : "capacity_transport_prior_review_required",
    );
    await tx.put(reviewKey, {
      status: "failed_capacity_validation_reviewed",
      priorOperationId: priorId,
      nextOperationId: nextId,
      code: renewal.code,
      reviewedAtUTC: new Date(at).toISOString(),
      priorFailureAndBlockPreserved: true,
      reservationsPreserved: true,
      ...(kvFailure
        ? { kvFailureReviewed: true, previousReviewOperationId: previousId }
        : { transportFailureReviewed: true }),
      admissionWasAbsent: !kvFailure,
      ...(kvFailure
        ? { failedAdmissionPreserved: true, failedInCapacityAdmission: true }
        : {}),
      reviewedFailure: structuredClone(reviewed),
    });
    return;
  }
  check(
    !env.CAPACITY_VALIDATION_TRANSPORT_FAILURE_REVIEW_JSON &&
      !env.CAPACITY_VALIDATION_KV_FAILURE_REVIEW_JSON,
    "capacity_transport_review_wrong_failure",
  );
  const legacy = reviewedLegacyBlock(env, priorId, block, at);
  let retentionReview;
  if (renewal?.code === "capacity_environment_retention_exceeds_guard") {
    try {
      retentionReview = JSON.parse(
        env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON ?? "null",
      );
    } catch {
      retentionReview = null;
    }
    const completed = Date.parse(admission?.completedAtUTC);
    check(
      retentionReview?.version === 1 &&
        Object.keys(retentionReview).sort().join() ===
          [
            "version",
            "priorOperationId",
            "nextOperationId",
            "code",
            "renewalFailedAt",
            "admissionCompletedAtUTC",
            "blockAt",
            "evidenceCommit",
          ].sort().join() &&
        retentionReview.priorOperationId === priorId &&
        retentionReview.nextOperationId === nextId &&
        retentionReview.code === renewal.code &&
        /^[a-f0-9]{40}$/.test(retentionReview.evidenceCommit ?? "") &&
        Number.isSafeInteger(renewal.at) && renewal.at >= Number(match[1]) &&
        renewal.at <= at &&
        Number.isFinite(completed) && completed >= Number(match[1]) &&
        completed <= at &&
        Number.isSafeInteger(block?.at) && block.at >= Number(match[1]) &&
        block.at <= at &&
        retentionReview.renewalFailedAt === renewal.at &&
        retentionReview.admissionCompletedAtUTC === admission.completedAtUTC &&
        retentionReview.blockAt === block.at && block.operationId === priorId &&
        block.code === renewal.code,
      "capacity_retention_prior_review_required",
    );
  }
  check(
    renewal?.phase === "failed" &&
      (renewal.code === "capacity_metric_limit_required" &&
          !env.CAPACITY_VALIDATION_RETENTION_REVIEW_JSON ||
        Boolean(retentionReview)) &&
      admission?.phase === "failed" && admission.admit === true &&
      admission.code === renewal.code &&
      (block?.operationId === priorId && block.code === renewal.code ||
        legacy) &&
      await tx.get("capacity-validation/count/" + priorId) === 1 &&
      !await tx.get("capacity/active-operation") && !await tx.get(reviewKey),
    "capacity_validation_prior_failure_not_reconciled",
  );
  await tx.put(reviewKey, {
    status: "failed_capacity_validation_reviewed",
    priorOperationId: priorId,
    nextOperationId: nextId,
    code: renewal.code,
    reviewedAtUTC: new Date(at).toISOString(),
    priorFailureAndBlockPreserved: true,
    reservationsPreserved: true,
    ...(retentionReview
      ? {
        retentionFailureReviewed: true,
        evidenceCommit: retentionReview.evidenceCommit,
        reviewedFailure: structuredClone(retentionReview),
        priorBlock: {
          operationId: block.operationId,
          code: block.code,
          at: block.at,
        },
      }
      : {}),
    ...(legacy ? { legacyBlockReviewed: true, priorBlock: block } : {}),
  });
}
