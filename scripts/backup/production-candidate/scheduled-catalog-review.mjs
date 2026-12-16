import { automaticFailureReviewScope } from "./automatic-failure-review.mjs";
import { CATALOG_FAILURE } from "./catalog-failure-review.mjs";

// Explicit operator scope only. No dispatch/capture port; reconciliation is
// idempotent and retains failed operations, health, counters and all funds.
export async function runScheduledCatalogReview(env, stub, {now = Date.now, log = () => {}} = {}) {
  if (env.AUTOMATIC_CATALOG_REVIEW_SCHEDULED_ENABLED !== "true") return undefined;
  let scope;
  try { scope = automaticFailureReviewScope(env, now()); } catch { return undefined; }
  if (scope.reason !== CATALOG_FAILURE) return undefined;
  let result;
  try { result = await stub.reviewAutomaticFailure({reviewId: scope.reviewId, action: "reconcile"}); }
  catch (error) { result = {status: "scheduled_catalog_review_failed", code: error.safeCode}; }
  const ready = ["automatic_failure_reviewed_retry_not_dispatched", "automatic_failure_already_reviewed"].includes(result?.status) &&
    result.reviewId === scope.reviewId && result.operationId === scope.operationId &&
    result.catalogDiagnosticRetryReviewed === true && result.captureTriggered === false &&
    result.budgetReservationsPreserved === true && result.monthlyCounterUnchanged === true &&
    result.successHealthUnchanged === true;
  const safe = {event: "production_catalog_review", status: ready ? result.status : "scheduled_catalog_review_unconfirmed", ready,
    reviewId: scope.reviewId, operationId: scope.operationId, captureTriggered: false, dispatchEnabled: false,
    ...(/^[a-z_]{1,100}$/.test(result?.code ?? "") ? {code:result.code} : {})};
  log(safe); return safe;
}
