// Fixed criteria and numeric bounds only. Never include record IDs, names,
// digests, SQL, provider bodies, credentials or source values.
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const reasons = new Set([
  "batch_daily_class_budget",
  "batch_download_window_required",
  "batch_storage_budget",
]);
export function incrementalBudgetDiagnostic(
  forecast,
  limits,
  { provisional = false } = {},
) {
  const out = {
    format: "xfinder-incremental-budget-diagnostic-v1",
    provisional,
    reasons: forecast.reasons?.filter((x) => reasons.has(x)),
    packs: forecast.newPacks + forecast.reusedPacks,
    newPacks: forecast.newPacks,
    reusedPacks: forecast.reusedPacks,
    classB: forecast.classB,
    classBLimit: limits.remainingClassB,
    classC: forecast.classC,
    classCLimit: limits.remainingClassC,
    downloadUpperBytes: forecast.downloadUpper,
    downloadLimitBytes: limits.downloadRemainingBytes,
    uploadUpperBytes: forecast.newCipherUpper,
    uploadLimitBytes: limits.uploadRemainingBytes,
    storedBytes: limits.storedBytes,
    retentionGrowthBytes: limits.retentionGrowthBytes,
    storageLimitBytes: 9000000000,
    restoreReservedBytes: forecast.restoreBytes,
  };
  return sanitizeIncrementalBudgetDiagnostic(out);
}
export function sanitizeIncrementalBudgetDiagnostic(v) {
  if (
    !v || v.format !== "xfinder-incremental-budget-diagnostic-v1" ||
    typeof v.provisional !== "boolean" || !Array.isArray(v.reasons) ||
    v.reasons.length > 3 || v.reasons.some((x) => !reasons.has(x)) ||
    new Set(v.reasons).size !== v.reasons.length
  ) return undefined;
  const keys = [
    "packs",
    "newPacks",
    "reusedPacks",
    "classB",
    "classBLimit",
    "classC",
    "classCLimit",
    "downloadUpperBytes",
    "downloadLimitBytes",
    "uploadUpperBytes",
    "uploadLimitBytes",
    "storedBytes",
    "retentionGrowthBytes",
    "storageLimitBytes",
    "restoreReservedBytes",
  ];
  if (
    !keys.every((k) => count(v[k])) || v.packs !== v.newPacks + v.reusedPacks ||
    v.storageLimitBytes !== 9000000000
  ) return undefined;
  return {
    format: v.format,
    provisional: v.provisional,
    reasons: [...v.reasons],
    ...Object.fromEntries(keys.map((k) => [k, v[k]])),
    criteria: {
      classB: v.classB <= v.classBLimit,
      classC: v.classC <= v.classCLimit,
      download: v.downloadUpperBytes <= v.downloadLimitBytes,
      upload: v.uploadUpperBytes <= v.uploadLimitBytes,
      retention: v.storedBytes + v.retentionGrowthBytes + v.uploadUpperBytes <=
        v.storageLimitBytes,
    },
  };
}
export function incrementalBudgetError(forecast, limits, options) {
  return Object.assign(Error("incremental_execution_budget_rejected"), {
    safeCode: "incremental_execution_budget_rejected",
    incrementalBudgetDiagnostic: incrementalBudgetDiagnostic(
      forecast,
      limits,
      options,
    ),
  });
}
