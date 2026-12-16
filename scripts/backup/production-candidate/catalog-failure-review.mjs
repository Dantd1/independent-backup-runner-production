import { requireSafe as check } from "./http.mjs";

export const CATALOG_FAILURE = "source_catalog_changed";
export function validateCatalogReview(scope) {
  const p = scope.catalogReview;
  check(p && Object.keys(p).length === 5 &&
    p.format === "source-catalog-diagnostic-retry-v1" &&
    p.observedKey === "monitor:xfinder-health" && p.maxAutomaticRetries === 1 &&
    Number.isFinite(Date.parse(p.sourceChangeUTC)) &&
    Date.parse(p.sourceChangeUTC) < Date.parse(p.observedAtUTC) &&
    Date.parse(p.observedAtUTC) <= Date.parse(scope.fromUTC),
  "catalog_review_evidence_rejected");
}
export function catalogLeaseConfirmed(active, operation, scope) {
  return JSON.stringify(active) === JSON.stringify(operation) &&
    Number.isSafeInteger(operation?.sourceRequests) &&
    operation.sourceRequests > 0 &&
    Number.isSafeInteger(operation.maxSourceRequests) &&
    operation.sourceRequests <= operation.maxSourceRequests &&
    operation.maxSourceRequests <= 100000 &&
    Number.isSafeInteger(operation.startedAt) &&
    operation.startedAt <= Date.parse(scope.catalogReview.sourceChangeUTC);
}
